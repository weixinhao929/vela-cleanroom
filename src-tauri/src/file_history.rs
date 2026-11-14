//

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use serde::Serialize;

use crate::command_result::{blocking_msg, CommandResult};
use crate::files::{destructive_path_denied, move_to_recycle_bin};

//
const MAX_UNDO_ENTRIES: usize = 100;
/// 孤儿备份（崩溃残留）的保留期。
const ORPHAN_TTL: Duration = Duration::from_secs(7 * 24 * 3600);
/// 单目标备份体积上限：超过则放弃备份（undoable=false），仍执行删除。
const MAX_BACKUP_BYTES: u64 = 256 * 1024 * 1024;
/// P2-9：撤销栈的**总字节预算**。只按条数封顶（100 条）时最坏是
/// 100 × 256MB = 25.6GB 常驻；这些备份在崩溃后还会作为孤儿保留 7 天。
/// 超出预算时按「最旧优先」立即释放物理备份（与条数挤出同语义）。
const MAX_UNDO_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// P3-05：前端不可见（剪切删源）票据的独立配额。它们与可见栈分开记账，否则
/// 一批 100 个大文件跨卷剪切就能把用户刚删的条目的撤销票号全部挤出栈外。
const MAX_INVISIBLE_UNDO_ENTRIES: usize = 20;
const MAX_INVISIBLE_UNDO_BYTES: u64 = 512 * 1024 * 1024;
/// 复制递归深度保险（防符号链接环；Windows junction 极少见但防御性保留）。
const MAX_COPY_DEPTH: usize = 32;

/** 删除命令返回：ticket = None 表示未做备份（超大或复制失败），不可撤销。 */
#[derive(Serialize)]
pub struct DeleteWithUndoResult {
    pub ticket: Option<String>,
    pub undoable: bool,
}

#[derive(Clone)]
struct UndoEntry {
    ticket: String,
    original_path: String,
    backup_path: PathBuf,
    /// P2-9：本条目备份占用的字节数（登记时实测，避免逐次 tree_size 重扫）。
    bytes: u64,
    /// P3-05：票号是否回传前端（用户能点到「撤销」）。剪切删源的票据不可见，
    /// 只进独立配额池，不挤占可见栈的 100 条 / 2GB。
    visible: bool,
}

/** 本会话撤销栈（Mutex<Option<…>> 与 auto_organize 的 WATCHERS 同款 poisoned 恢复）。 */
static UNDO_STACK: Mutex<Option<Vec<UndoEntry>>> = Mutex::new(None);
/**/
static TICKET_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn with_stack<T>(f: impl FnOnce(&mut Vec<UndoEntry>) -> T) -> T {
    let mut guard = UNDO_STACK.lock().unwrap_or_else(|p| p.into_inner());
    f(guard.get_or_insert_with(Vec::new))
}

fn operations_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = crate::vela_data_dir(app)
        .map_err(|e| format!("无法获取数据目录: {e}"))?
        .join("operations");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建撤销目录: {e}"))?;
    Ok(dir)
}

/// 目录体积（尽力而为：读不到的条目按 0 计）。深度保险对齐 copy_tree 的
/// MAX_COPY_DEPTH——病态深树（环/junction 链虽被 symlink 判定挡住，极端
/// 嵌套仍可栈溢出），超深子树按 0 计。
fn tree_size(p: &Path) -> u64 {
    tree_size_depth(p, 0)
}

fn tree_size_depth(p: &Path, depth: usize) -> u64 {
    if depth > MAX_COPY_DEPTH {
        return 0;
    }
    let md = match std::fs::symlink_metadata(p) {
        Ok(m) => m,
        Err(_) => return 0,
    };
    if md.is_file() {
        return md.len();
    }
    if !md.is_dir() {
        return 0;
    }
    let mut total = 0;
    if let Ok(rd) = std::fs::read_dir(p) {
        for e in rd.flatten() {
            total += tree_size_depth(&e.path(), depth + 1);
        }
    }
    total
}

/// 递归复制的统计（P3-04）：符号链接不是错误——能复制的复制链接本身，
/// 复制不了（无 SeCreateSymbolicLinkPrivilege / 目标损坏）就跳过并计数，
/// 不让一个链接毁掉整棵树的复制（git 仓库 / node_modules / WSL 产物）。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CopyTreeStats {
    /// 已按链接本身重建的符号链接数。
    pub links_copied: usize,
    /// 无法重建而被跳过的符号链接数（内容未复制、目标缺失，仅记日志）。
    pub links_skipped: usize,
    /// R2-12：实际写入目标的字节数（复制时顺带累计，省掉事后再遍历一次
    /// 整树取体积——删除可撤销此前对同一棵树做了两次全量 stat）。
    pub bytes_copied: u64,
}

/// 递归复制（文件或目录树）。体积上限在调用方预先判定，这里按总量双保险。
/// pub(crate)：files.rs 的 transfer_into_dir（拖放复制 / Ctrl+V 粘贴）复用。
///
/// P3-04：遇符号链接不再整条失败——重建链接本身（失败则跳过并计数），
/// 计数写进日志；真实错误（权限 / 磁盘满）带上出错子项的绝对路径。
pub(crate) fn copy_tree(
    src: &Path,
    dst: &Path,
    budget: &mut u64,
    depth: usize,
) -> Result<(), String> {
    copy_tree_counted(src, dst, budget, depth).map(|_| ())
}

/// 与 [`copy_tree`] 相同，但回传**实际复制字节数**（R2-12）。
///
/// 删除可撤销需要在登记撤销条目时知道备份体积（用于条数/字节双配额）。
/// 此前是「复制完再 `tree_size(backup)` 走一遍全树」，即每删一棵树做
/// 两次全量遍历（批量删除 N 个目录 = 2N 次递归 stat）。复制过程本来就
/// 知道每个文件写了多少字节，顺带累计即可。
pub(crate) fn copy_tree_counted(
    src: &Path,
    dst: &Path,
    budget: &mut u64,
    depth: usize,
) -> Result<u64, String> {
    let mut stats = CopyTreeStats::default();
    let outcome = copy_tree_inner(src, dst, budget, depth, &mut stats);
    if stats.links_skipped > 0 {
        log::warn!(
            "copy_tree: skipped {} symlink(s) under {} (copied {} link(s))",
            stats.links_skipped,
            src.display(),
            stats.links_copied
        );
    }
    outcome?;
    Ok(stats.bytes_copied)
}

fn copy_tree_inner(
    src: &Path,
    dst: &Path,
    budget: &mut u64,
    depth: usize,
    stats: &mut CopyTreeStats,
) -> Result<(), String> {
    if depth > MAX_COPY_DEPTH {
        return Err("目录层级过深".into());
    }
    let md = std::fs::symlink_metadata(src)
        .map_err(|e| format!("读取源失败（{}）: {e}", src.display()))?;
    // 符号链接：不跟随（跟随会把链接目标整棵复制进来，还可能踩到目录环），
    // 直接重建链接本身；没有创建链接的权限时跳过并计数。
    if md.file_type().is_symlink() {
        if recreate_symlink(src, dst).is_ok() {
            stats.links_copied += 1;
        } else {
            stats.links_skipped += 1;
            log::debug!("copy_tree: symlink skipped ({} )", src.display());
        }
        return Ok(());
    }
    if md.is_file() {
        if md.len() > *budget {
            return Err(format!("超出备份体积上限（{}）", src.display()));
        }
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建目录失败（{}）: {e}", parent.display()))?;
        }
        std::fs::copy(src, dst).map_err(|e| format!("复制文件失败（{}）: {e}", src.display()))?;
        *budget -= md.len();
        stats.bytes_copied = stats.bytes_copied.saturating_add(md.len());
        return Ok(());
    }
    if md.is_dir() {
        std::fs::create_dir_all(dst)
            .map_err(|e| format!("创建目录失败（{}）: {e}", dst.display()))?;
        let rd = std::fs::read_dir(src)
            .map_err(|e| format!("读取目录失败（{}）: {e}", src.display()))?;
        for e in rd {
            // 单个子项读不到（权限 / 删除竞争）也要报出是哪一项。
            let e = e.map_err(|e| format!("读取目录项失败（{}）: {e}", src.display()))?;
            let child_src = e.path();
            let child_dst = dst.join(e.file_name());
            copy_tree_inner(&child_src, &child_dst, budget, depth + 1, stats)?;
        }
        return Ok(());
    }
    Err(format!(
        "不支持的文件类型（{}，符号链接/设备文件等）",
        src.display()
    ))
}

/// 在原位置重建符号链接（Windows 需要开发者模式或管理员权限，失败由调用方
/// 跳过并计数）。目录链接用 `symlink_dir`，其余按 `symlink_file`——用跟随后的
/// 元数据判断，`symlink_metadata` 对链接本身恒 `is_dir() == false`。
fn recreate_symlink(src: &Path, dst: &Path) -> Result<(), String> {
    let target = std::fs::read_link(src).map_err(|e| format!("读取链接目标失败: {e}"))?;
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let is_dir_link = std::fs::metadata(src).map(|m| m.is_dir()).unwrap_or(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs as win;
        if is_dir_link {
            win::symlink_dir(&target, dst).map_err(|e| format!("创建目录链接失败: {e}"))?;
        } else {
            win::symlink_file(&target, dst).map_err(|e| format!("创建文件链接失败: {e}"))?;
        }
    }
    #[cfg(not(windows))]
    {
        let _ = is_dir_link;
        std::os::unix::fs::symlink(&target, dst).map_err(|e| format!("创建链接失败: {e}"))?;
    }
    Ok(())
}

//
pub(crate) fn unique_destination(target: &Path) -> PathBuf {
    if !target.exists() {
        return target.to_path_buf();
    }
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_string();
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let (stem, ext) = match name.rfind('.') {
        // 与前端 stripExt 同口径：点开头的文件名（.gitignore）不拆扩展名。
        Some(i) if i > 0 => (name[..i].to_string(), Some(name[i..].to_string())),
        _ => (name.clone(), None),
    };
    for n in 2..100u32 {
        let candidate = match &ext {
            Some(e) => format!("{stem} ({n}){e}"),
            None => format!("{stem} ({n})"),
        };
        let p = parent.join(&candidate);
        if !p.exists() {
            return p;
        }
    }
    // 99 个同名文件：不再枚举，直接时间戳后缀保证唯一。
    let ts = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    parent.join(format!("{stem}-{ts}{}", ext.unwrap_or_default()))
}

/// 删除文件或目录（备份两者皆可）：remove_dir_all 对普通文件返回 Err——
/// 单文件删除的备份就是 operations/ 下的一个**文件**，此前孤儿清理/撤销
/// 收尾对它永远失败且 `let _ =` 吞错，崩溃残留的文件型备份随时间累积占盘。
fn remove_any(p: &Path) {
    let ok = match std::fs::symlink_metadata(p) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(p).is_ok(),
        Ok(_) => std::fs::remove_file(p).is_ok(),
        Err(_) => false, // 已不存在：视为清理完成
    };
    if !ok {
        log::debug!("备份清理失败: {}", p.display());
    }
}

/// 孤儿备份清理：operations/ 下不在本会话注册表里、且目录修改时间超过 TTL
/// 的子目录整树删除（崩溃残留的备份不该永远占盘）。TTL 可注入便于单测。
fn purge_orphans(ops: &Path, ttl: Duration) {
    let keep: Vec<PathBuf> = with_stack(|s| s.iter().map(|e| e.backup_path.clone()).collect());
    let Ok(rd) = std::fs::read_dir(ops) else {
        return;
    };
    let cutoff = SystemTime::now().checked_sub(ttl);
    for e in rd.flatten() {
        let p = e.path();
        if keep.iter().any(|k| k == &p) {
            continue;
        }
        let expired = cutoff.is_none_or(|c| {
            e.metadata()
                .and_then(|m| m.modified())
                .map(|t| t < c)
                .unwrap_or(true)
        });
        if expired {
            remove_any(&p);
        }
    }
}

/// E15 删除到回收站（可撤销）单条核心（单删 / 批量共用）：
/// 备份 → 回收 → 登记（含栈超限挤出）。返回 Some(ticket) = 可撤销。
///
/// `visible` = 票号是否回传前端（P3-05）：删除命令 / 批量删除为 true；跨卷
/// 剪切的删源为 false，其条目不参与可见栈的条数与字节预算。
fn delete_one_with_undo(ops: &Path, path: &str, visible: bool) -> Result<Option<String>, String> {
    if let Some(reason) = destructive_path_denied(Path::new(path)) {
        return Err(reason.to_string());
    }
    let src = PathBuf::from(path);

    // 阶段 1：私有备份（超大/复制失败 → 降级为普通删除，仍可回收站找回）。
    let mut ticket: Option<String> = None;
    // R2-12：备份体积由复制过程回传（`copy_tree_counted`），不再复制完再
    // 走一遍 `tree_size(backup)`——同一棵树此前被全量遍历两次。
    let mut backup_bytes: u64 = 0;
    if tree_size(&src) <= MAX_BACKUP_BYTES {
        let t = format!(
            "undo-{}-{}",
            std::process::id(),
            TICKET_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let backup = ops.join(&t);
        let mut budget = MAX_BACKUP_BYTES;
        match copy_tree_counted(&src, &backup, &mut budget, 0) {
            Ok(bytes) => {
                ticket = Some(t);
                backup_bytes = bytes;
            }
            Err(e) => {
                // 备份失败不阻断删除（回收站仍是兜底），清掉半成品。
                log::warn!("audit: delete-with-undo backup SKIPPED error={e}");
                remove_any(&backup);
            }
        }
    } else {
        log::info!("audit: delete-with-undo backup SKIPPED (oversize)");
    }

    //
    if let Err(e) = move_to_recycle_bin(path) {
        if let Some(t) = &ticket {
            remove_any(&ops.join(t));
        }
        return Err(e);
    }

    // 阶段 3：登记撤销条目；本条所属配额池超限时挤出最旧的**同类**条目并释放
    // 其物理备份（P3-05：可见 / 不可见两池分开记账）。
    let registered = ticket.clone();
    if let Some(t) = registered {
        let backup = ops.join(&t);
        // R2-12：体积来自复制过程（见阶段 1），不再重扫备份树。
        let entry_bytes = backup_bytes;
        let evicted = with_stack(|s| {
            s.push(UndoEntry {
                ticket: t.clone(),
                original_path: path.to_string(),
                backup_path: backup.clone(),
                bytes: entry_bytes,
                visible,
            });
            evict_overflow(s, visible)
        });
        for old in evicted {
            remove_any(&old.backup_path);
        }
    }
    Ok(ticket)
}

/// 按配额挤出最旧的**同类**条目（P3-05）：返回被挤出、需释放物理备份的条目。
///
/// 可见（删除命令 / 批量删除，票号回传前端）与不可见（剪切删源，票号无 UI
/// 入口）分别走各自的条数 / 总字节预算——此前共用一个 100 条 / 2GB 池，
/// 一次大批量跨卷剪切就能把用户刚删条目的票号全部挤出（「撤销」变成
/// 「记录不存在」）。
fn evict_overflow(stack: &mut Vec<UndoEntry>, visible: bool) -> Vec<UndoEntry> {
    let (max_entries, max_bytes) = if visible {
        (MAX_UNDO_ENTRIES, MAX_UNDO_TOTAL_BYTES)
    } else {
        (MAX_INVISIBLE_UNDO_ENTRIES, MAX_INVISIBLE_UNDO_BYTES)
    };
    let mut evicted: Vec<UndoEntry> = Vec::new();
    // 条数上限：从最旧的同类条目开始挤（Vec 是 push 顺序）。
    loop {
        if stack.iter().filter(|e| e.visible == visible).count() <= max_entries {
            break;
        }
        let Some(idx) = stack.iter().position(|e| e.visible == visible) else {
            break;
        };
        evicted.push(stack.remove(idx));
    }
    // 字节预算：同类池至少保留最近一条（否则新条目自己就被挤掉）。
    loop {
        let count = stack.iter().filter(|e| e.visible == visible).count();
        let total: u64 = stack
            .iter()
            .filter(|e| e.visible == visible)
            .map(|e| e.bytes)
            .sum();
        if total <= max_bytes || count <= 1 {
            break;
        }
        let Some(idx) = stack.iter().position(|e| e.visible == visible) else {
            break;
        };
        evicted.push(stack.remove(idx));
    }
    evicted
}

/// 传输（跨卷 cut）删源专用入口：与删除命令共用同一套「围栏 → 备份 →
/// 回收站 → 撤销栈」，即 [`delete_one_with_undo`]（RD-03）。
///
/// 为什么 cut 不能直接 `remove_file` / `remove_dir_all`：跨卷移动的删源**就是
/// 一次删除**。绕过回收站与撤销栈等于把源路径变成不可恢复——把
/// `%APPDATA%\<ident>\backups` 或者别的受保护目录剪到另一个卷，用户的唯一
/// 恢复副本就永久没了（P0-3 围栏要保的正是这条）。
///
/// 代价与边界：源 ≤ [`MAX_BACKUP_BYTES`] 时多一次私有备份复制（跨卷 cut 本来
/// 就已有一次全量复制），超过则跳过备份、仍然进回收站（`undoable=false`），
/// 与删除命令同口径。票号不回传前端——剪切没有「撤销一次剪切」的 UI 入口，
/// 主恢复路径是回收站；私有备份额外留一份在 `operations/`。
///
/// P3-05：这些不可见票据走**独立配额池**（[`MAX_INVISIBLE_UNDO_ENTRIES`] /
/// [`MAX_INVISIBLE_UNDO_BYTES`]），不再挤占可见撤销栈的 100 条 / 2GB——此前
/// 共用一池，一批跨卷剪切就能把用户刚删条目的票号挤出（「撤销」变成「记录
/// 不存在」）。
pub(crate) fn delete_cut_source(app: &tauri::AppHandle, path: &str) -> Result<bool, String> {
    if let Some(reason) = destructive_path_denied(Path::new(path)) {
        return Err(reason.to_string());
    }
    /* P2-05（RD-03 的删源语义回归）：剪切的删源是**必然消失**的语义，不能每源
    弹一次「永久删除」模态。此前一律走 delete_one_with_undo → move_to_recycle_bin：
    无回收站的卷（U 盘 / 网络共享）走 FOF_WANTNUKEWARNING，100 个文件 =
    100 个对话框，用户取消后源还在、前端却报成功（重复副本）。
    现在按卷分流：有回收站 → 备份 + 回收 + 撤销栈（固定盘上静默，无弹框）；
    无回收站 → 直接删（剪切语义本身已经承担「源会消失」，且此时复制已完成）。 */
    if crate::files::path_has_recycle_bin(Path::new(path)) {
        let ops = operations_dir(app)?;
        purge_orphans(&ops, ORPHAN_TTL);
        // P3-05：票号不回传前端 → 不可见条目，独立记账。
        return Ok(delete_one_with_undo(&ops, path, false)?.is_some());
    }
    crate::files::remove_path(Path::new(path))?;
    Ok(false)
}

/// E15 删除到回收站（可撤销）：备份 → 回收 → 登记。
/// E16 围栏与 E17 审计沿用 files.rs 的 delete 语义（围栏拒绝/审计成败）。
#[tauri::command]
pub async fn delete_with_undo(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
) -> CommandResult<DeleteWithUndoResult> {
    // P1-5：破坏性写操作只给全功能 UI 档（settings + widget-*）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    let label = window.label().to_string();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("删除任务失败: {e}"))`）。
    blocking_msg(move || -> Result<DeleteWithUndoResult, String> {
        let ops = operations_dir(&app)?;
        purge_orphans(&ops, ORPHAN_TTL);
        match delete_one_with_undo(&ops, &path, true) {
            Ok(ticket) => {
                let undoable = ticket.is_some();
                log::info!("audit: delete-with-undo OK window={label} undoable={undoable}");
                Ok(DeleteWithUndoResult { ticket, undoable })
            }
            Err(e) => {
                log::warn!("audit: delete-with-undo FAIL window={label} error={e}");
                Err(e)
            }
        }
    })
    .await
}

/// 批量删除进度事件载荷（files:delete-batch-progress，emit_filter 受信窗口
/// + 调用窗口 label 匹配 + instanceId 前端过滤）。
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct BatchProgress<'a> {
    done: usize,
    total: usize,
    current: &'a str,
    cancelled: bool,
    instance_id: &'a str,
}

fn emit_batch_progress(app: &tauri::AppHandle, caller: &str, p: BatchProgress<'_>) {
    // P3（与 live-folder/clipboard 事件同口径）：进度含被删文件名，全局 emit
    // 会投给任意 WebView（含 web-preview 远程页）——emit_filter 限定受信窗口，
    // 并叠加调用窗口 label 匹配（多窗口并发批量删除互不串台）。
    let _ = tauri::Emitter::emit_filter(app, "files:delete-batch-progress", p, |win| match win {
        tauri::EventTarget::WebviewWindow { label }
        | tauri::EventTarget::Webview { label }
        | tauri::EventTarget::Window { label }
        | tauri::EventTarget::AnyLabel { label } => crate::trusted_window(label) && label == caller,
        _ => false,
    });
}

/// 批量删除的单条结果：ticket = 可撤销；cancelled = 用户中止后跳过；两者
/// 皆空且 error 有值 = 该条失败。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteBatchOutcome {
    pub path: String,
    pub ticket: Option<String>,
    pub error: Option<String>,
    pub cancelled: bool,
}

/// 单条批量结果 → (条目结果, 进度增量)。
///
/// P3-06：进度按「条目实际删除成功」计数——`Ok`（无论有没有拿到可撤销票据）
/// 才算删成功；>256MB 或备份失败而降级为普通回收的条目同样推进进度，此前
/// 只在 `ticket.is_some()` 时 +1，大批量不可撤销文件会停在 90%。
fn classify_batch_result(
    path: String,
    result: Result<Option<String>, String>,
) -> (DeleteBatchOutcome, usize) {
    match result {
        Ok(ticket) => (
            DeleteBatchOutcome {
                path,
                ticket,
                error: None,
                cancelled: false,
            },
            1,
        ),
        Err(error) => (
            DeleteBatchOutcome {
                path,
                ticket: None,
                error: Some(error),
                cancelled: false,
            },
            0,
        ),
    }
}

/// 取消进行中的批量删除（按 instanceId 精确匹配；停止发起后续删除，
/// 已完成的保留）。每批的 flag 由 `job_registry` 按键登记，批结束 Drop 摘除。
#[tauri::command]
pub async fn cancel_delete_batch(window: tauri::Window, instance_id: String) -> Result<(), String> {
    // P2-14 同款收口：批量删除的配套原语属于全功能 UI 档。布尔
    // trusted_window 把零交互的 taskbar-net 与注入面最大的 snip 也算进来，
    // 而它们都不调用本命令。
    crate::require_cap(&window, crate::Cap::Ui)?;
    crate::job_registry::cancel(&instance_id);
    Ok(())
}

/// 批量删除（单 IPC）：此前前端逐条 invoke——N 次 IPC 往返 + 每条重复
/// operations_dir/purge_orphans 开销。顺序执行（批量传输语义不变），逐条
/// 广播进度；取消由 cancel_delete_batch 协作式生效。
#[tauri::command]
pub async fn delete_batch_with_undo(
    window: tauri::Window,
    app: tauri::AppHandle,
    paths: Vec<String>,
    instance_id: String,
) -> CommandResult<Vec<DeleteBatchOutcome>> {
    // P2-14：永久删除原语只给全功能 UI 档（snip / taskbar-net 不得批量删盘）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    let label = window.label().to_string();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("批量删除任务失败: {e}"))`）。
    blocking_msg(move || -> Result<Vec<DeleteBatchOutcome>, String> {
        // 每批自己的取消标志（进程级单 flag 已被多实例并发场景证伪）。
        let cancel = crate::job_registry::register(&instance_id);
        let result = (|| -> Result<Vec<DeleteBatchOutcome>, String> {
            let ops = operations_dir(&app)?;
            purge_orphans(&ops, ORPHAN_TTL);
            let total = paths.len();
            let mut out = Vec::with_capacity(total);
            let mut done = 0usize;
            for p in paths {
                let current = p.rsplit(['\\', '/']).next().unwrap_or("").to_string();
                let cancelled = cancel.is_cancelled();
                emit_batch_progress(
                    &app,
                    &label,
                    BatchProgress {
                        done,
                        total,
                        current: &current,
                        cancelled,
                        instance_id: &instance_id,
                    },
                );
                if cancelled {
                    out.push(DeleteBatchOutcome {
                        path: p,
                        ticket: None,
                        error: None,
                        cancelled: true,
                    });
                    continue;
                }
                let result = delete_one_with_undo(&ops, &p, true);
                let (outcome, step) = classify_batch_result(p, result);
                done += step;
                out.push(outcome);
            }
            emit_batch_progress(
                &app,
                &label,
                BatchProgress {
                    done,
                    total,
                    current: "",
                    cancelled: cancel.is_cancelled(),
                    instance_id: &instance_id,
                },
            );
            log::info!("audit: delete-batch window={label} instance={instance_id} total={total} done={done}");
            Ok(out)
        })();
        // 批结束由 JobHandle 的 Drop 摘除登记（晚到取消随后 no-op）。
        result
    })
    .await
}

/// E15 撤销删除：私有备份 → 原路径（被占用则唯一化新名）。
/// 跨卷恢复（备份在 C: 的 APPDATA、原文件在 D:）rename 会失败，回退
/// 复制后删备份。恢复后父目录不存在（连目录一起删过）则重建。
#[tauri::command]
pub async fn undo_delete(window: tauri::Window, ticket: String) -> CommandResult<String> {
    // P2-14 同款收口：撤销删除会把备份写回任意原路径（任意写盘），与
    // delete_with_undo / delete_batch_with_undo 同档——此前只挂布尔
    // trusted_window，snip / taskbar-net 也被放行。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("恢复任务失败: {e}"))`）。
    blocking_msg(move || -> Result<String, String> {
        // P3（并发认领）：票据先从栈里原子移除再恢复——此前「克隆→成功后才
        // 弹出」在双击撤销/批量回放与手动撤销并发时，两路都能拿到同一票据，
        // 交错对同一目标 rename/copy 会写坏恢复结果。认领后失败则原样放回，
        // 重试仍有据可依；崩溃丢失的票据由孤儿备份 TTL（7 天）兜底。
        let entry = with_stack(|s| {
            s.iter()
                .position(|e| e.ticket == ticket)
                .map(|i| s.remove(i))
        });
        let Some(entry) = entry else {
            return Err("撤销记录不存在或已在恢复中".into());
        };
        if !entry.backup_path.exists() {
            // 备份已丢失：票据无意义（认领即弃），报错。
            return Err("备份已丢失（可能被清理）".into());
        }
        let target = unique_destination(Path::new(&entry.original_path));
        if let Some(parent) = target.parent() {
            if let Err(e) = std::fs::create_dir_all(parent) {
                with_stack(|s| s.push(entry));
                return Err(format!("重建目标目录失败: {e}"));
            }
        }
        // 同卷：直接 rename（瞬时、原子）；失败（跨卷/权限）→ 复制 + 删备份。
        let outcome = (|| -> Result<(), String> {
            if std::fs::rename(&entry.backup_path, &target).is_ok() {
                return Ok(());
            }
            let mut budget = u64::MAX;
            if let Err(e) = copy_tree(&entry.backup_path, &target, &mut budget, 0) {
                // 半恢复残留清理：复制中断会在目标留半棵树——回到「删除后」
                // 的干净状态，而不是留一个看似恢复完成的残缺文件。
                remove_any(&target);
                return Err(format!("恢复失败: {e}"));
            }
            remove_any(&entry.backup_path);
            Ok(())
        })();
        match outcome {
            Ok(()) => {
                log::info!("audit: undo-delete OK ticket={ticket}");
                Ok(target.to_string_lossy().into_owned())
            }
            Err(e) => {
                // 恢复失败回滚票据：备份未动，用户重试仍可撤销。
                with_stack(|s| s.push(entry));
                Err(e)
            }
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("vela-fh-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn unique_destination_appends_counter() {
        let d = tmp("uniq");
        let a = d.join("a.txt");
        std::fs::write(&a, b"x").unwrap();
        assert_eq!(unique_destination(&d.join("new.txt")), d.join("new.txt"));
        assert_eq!(unique_destination(&a), d.join("a (2).txt"));
        std::fs::write(d.join("a (2).txt"), b"x").unwrap();
        assert_eq!(unique_destination(&a), d.join("a (3).txt"));
        // 点开头文件名不拆"扩展名"。
        let dot = d.join(".env");
        std::fs::write(&dot, b"x").unwrap();
        assert_eq!(unique_destination(&dot), d.join(".env (2)"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn copy_tree_roundtrip_and_budget() {
        let d = tmp("copy");
        let src = d.join("src");
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("f1.txt"), b"hello").unwrap();
        std::fs::write(src.join("sub/f2.bin"), vec![0u8; 64]).unwrap();
        let dst = d.join("backup");
        let mut budget = u64::MAX;
        copy_tree(&src, &dst, &mut budget, 0).unwrap();
        assert!(dst.join("f1.txt").is_file());
        assert!(dst.join("sub/f2.bin").is_file());
        // 预算不足：单文件超出预算即失败。
        let small = d.join("tiny");
        std::fs::write(&small, vec![1u8; 32]).unwrap();
        let mut tight = 16u64;
        assert!(copy_tree(&small, &d.join("tiny-copy"), &mut tight, 0).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// P3-04：含符号链接的目录不再整条复制失败——链接本身被重建，复制不到的
    /// 链接只跳过并计数（无 SeCreateSymbolicLinkPrivilege 的机器上仍必须成功）。
    #[test]
    fn copy_tree_survives_symlinks_and_counts_them() {
        let d = tmp("symlink");
        let src = d.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("real.txt"), b"hello").unwrap();
        // 创建链接本身需要开发者模式/管理员权限；没有权限时退化为「跳过并计数」，
        // 这正是 P3-04 要保证的行为（不失败）。
        #[cfg(windows)]
        let linked =
            std::os::windows::fs::symlink_file(src.join("real.txt"), src.join("link.txt")).is_ok();
        #[cfg(not(windows))]
        let linked = std::os::unix::fs::symlink(src.join("real.txt"), src.join("link.txt")).is_ok();

        let dst = d.join("backup");
        let mut budget = u64::MAX;
        // 无论链接建没建成，整树复制都必须成功（此前遇 symlink 直接 Err）。
        copy_tree(&src, &dst, &mut budget, 0).expect("含符号链接的目录必须能复制");
        assert!(dst.join("real.txt").is_file());
        if linked {
            // 链接被重建（指向原目标，而非复制目标内容）。
            let md = std::fs::symlink_metadata(dst.join("link.txt")).unwrap();
            assert!(md.file_type().is_symlink());
        }
        // 计数口径：跳过 + 复制 = 全树的链接数（此处至多 1）。
        let mut stats = CopyTreeStats::default();
        let dst2 = d.join("backup2");
        let mut budget2 = u64::MAX;
        copy_tree_inner(&src, &dst2, &mut budget2, 0, &mut stats).unwrap();
        assert_eq!(
            stats.links_copied + stats.links_skipped,
            usize::from(linked)
        );

        // 真实错误必须带出错子项路径（P3-04 后半）。
        let err = copy_tree(
            &src.join("missing.txt"),
            &d.join("nope.txt"),
            &mut budget,
            0,
        )
        .unwrap_err();
        assert!(err.contains("missing.txt"), "err={err}");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// P3-05：不可见（剪切删源）票据单独记账——一批不可见条目不能把可见撤销
    /// 栈的条目挤出（否则既有条目的票号变成「记录不存在」）。
    #[test]
    fn invisible_tickets_do_not_evict_visible_undo_entries() {
        fn entry(id: usize, visible: bool, bytes: u64) -> UndoEntry {
            UndoEntry {
                ticket: format!("t{id}"),
                original_path: format!("C:/f{id}"),
                backup_path: PathBuf::from(format!("C:/ops/t{id}")),
                bytes,
                visible,
            }
        }
        let mut stack: Vec<UndoEntry> = Vec::new();
        for i in 0..MAX_UNDO_ENTRIES {
            stack.push(entry(i, true, 1));
        }
        // 远超不可见配额的一批剪切删源：可见条目一条都不能被挤出。
        let mut evicted_all: Vec<UndoEntry> = Vec::new();
        for i in 0..(MAX_INVISIBLE_UNDO_ENTRIES * 3) {
            stack.push(entry(1000 + i, false, 1));
            evicted_all.extend(evict_overflow(&mut stack, false));
        }
        assert_eq!(
            stack.iter().filter(|e| e.visible).count(),
            MAX_UNDO_ENTRIES,
            "可见撤销栈必须保持满额"
        );
        assert_eq!(
            stack.iter().filter(|e| !e.visible).count(),
            MAX_INVISIBLE_UNDO_ENTRIES,
            "不可见池按自己的配额挤出"
        );
        assert!(
            evicted_all.iter().all(|e| !e.visible),
            "挤出只发生在不可见池内部"
        );
        // 可见池自身的条数上限仍生效（回归 P2-9 的旧语义）。
        stack.push(entry(9999, true, 1));
        let evicted = evict_overflow(&mut stack, true);
        assert_eq!(evicted.len(), 1);
        assert!(
            evicted[0].visible && evicted[0].ticket == "t0",
            "挤出最旧的可见条目"
        );
        // 字节预算同样分池：可见池只统计可见条目。
        let mut bytes_stack = vec![
            entry(1, true, MAX_UNDO_TOTAL_BYTES),
            entry(2, false, MAX_INVISIBLE_UNDO_BYTES),
        ];
        assert!(evict_overflow(&mut bytes_stack, true).is_empty());
        assert!(evict_overflow(&mut bytes_stack, false).is_empty());
    }

    /// P3-06：批量删除进度在条目**实际删除成功**时递增——与是否拿到可撤销
    /// 票据无关（>256MB / 备份失败的条目已删成功，也必须计数）。
    #[test]
    fn batch_progress_counts_deleted_items_without_ticket() {
        let (ok_with_ticket, step) =
            classify_batch_result("C:/dl/a.bin".into(), Ok(Some("undo-1-1".into())));
        assert_eq!(step, 1);
        assert!(ok_with_ticket.ticket.is_some() && ok_with_ticket.error.is_none());
        // 备份被跳过（超大 / 复制失败）：已删成功，仍计 1。
        let (ok_no_ticket, step) = classify_batch_result("C:/dl/big.bin".into(), Ok(None));
        assert_eq!(step, 1, "无票据但删除成功必须计数");
        assert!(ok_no_ticket.ticket.is_none() && !ok_no_ticket.cancelled);
        // 删除失败（围栏拒绝 / 未能回收）：不计数。
        let (failed, step) =
            classify_batch_result("C:/Windows/x.dll".into(), Err("受保护路径".to_string()));
        assert_eq!(step, 0);
        assert_eq!(failed.error.as_deref(), Some("受保护路径"));
    }

    #[test]
    fn tree_size_sums_files() {
        let d = tmp("size");
        std::fs::create_dir_all(d.join("a/b")).unwrap();
        std::fs::write(d.join("a/x"), vec![0u8; 10]).unwrap();
        std::fs::write(d.join("a/b/y"), vec![0u8; 5]).unwrap();
        assert_eq!(tree_size(&d), 15);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 孤儿清理：TTL=0 时清掉不在注册表里的目录**与文件**（单文件删除的
    /// 备份是文件，remove_dir_all 对它无效），注册表内的保留。
    #[test]
    fn purge_orphans_respects_registry_and_ttl() {
        let d = tmp("orphan");
        // 清空注册表状态（测试互斥地持锁）。
        let survivor = d.join("undo-keep");
        let ghost_dir = d.join("undo-ghost-dir");
        let ghost_file = d.join("undo-ghost-file");
        std::fs::create_dir_all(&survivor).unwrap();
        std::fs::create_dir_all(&ghost_dir).unwrap();
        std::fs::write(&ghost_file, b"x").unwrap();
        with_stack(|s| {
            s.clear();
            s.push(UndoEntry {
                ticket: "keep".into(),
                original_path: String::new(),
                backup_path: survivor.clone(),
                bytes: 0,
                visible: true,
            });
        });
        purge_orphans(&d, Duration::ZERO);
        assert!(survivor.exists());
        assert!(!ghost_dir.exists());
        assert!(!ghost_file.exists());
        with_stack(|s| s.clear());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// remove_any：文件与目录都能删；不存在的路径不报错。
    #[test]
    fn remove_any_handles_file_dir_and_missing() {
        let d = tmp("rmany");
        let f = d.join("file-backup");
        let dir = d.join("dir-backup");
        std::fs::write(&f, b"x").unwrap();
        std::fs::create_dir_all(dir.join("inner")).unwrap();
        std::fs::write(dir.join("inner/x"), b"x").unwrap();
        remove_any(&f);
        remove_any(&dir);
        remove_any(&d.join("never-existed"));
        assert!(!f.exists());
        assert!(!dir.exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// F-05：批量删除取消标志按实例隔离——一个实例的取消不影响另一个
    /// （此前是进程级单 flag，双实例/双窗口并发会互删批次）；批结束移除
    /// 后晚到的取消为 no-op（不 panic、不误伤）。用独占 id 避免与并行
    /// 用例共享全局表时互相干扰。
    #[test]
    fn batch_cancel_flags_are_isolated_per_instance() {
        let a = crate::job_registry::register("test-isolation-a");
        let b = crate::job_registry::register("test-isolation-b");
        // 模拟 cancel_delete_batch 的命中路径：只置位目标实例。
        assert_eq!(crate::job_registry::cancel("test-isolation-a"), 1);
        assert!(a.is_cancelled());
        assert!(!b.is_cancelled(), "另一个实例不得被误取消");
        // 批结束（Drop）后：同 id 的晚到取消 no-op（不 panic、不误伤）。
        drop(a);
        assert_eq!(crate::job_registry::cancel("test-isolation-a"), 0);
        drop(b);
    }
}
