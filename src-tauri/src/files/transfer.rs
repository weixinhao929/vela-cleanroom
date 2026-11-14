//! 文件搬运与写原语：重命名、复制/剪切进目录、新建条目。
//!
//! 与回收站/删源原语的分工：本模块只负责「取唯一落点 → rename/copy → 失败
//! 清理」，删源策略在 `recycle` 与 `file_history`。

use std::fs;

use crate::command_result::{blocking_msg, CommandResult};
use serde::Serialize;

use super::common::{
    destructive_path_denied_with, reject_unc_path, write_landing_denied, write_landing_denied_with,
};
use super::recycle::remove_path;

/// 重命名目标冲突判定（纯函数，可单测）：目标已存在时，仅 Windows 上
/// 「与源仅大小写不同」（NTFS 大小写不敏感，`Foo.txt` 与 `foo.txt` 是同一
/// 文件）不算冲突——此前直接 `new.exists()` 恒真，仅改大小写的重命名
/// 100% 被误拦。非 Windows 文件系统大小写敏感，存在即冲突。
fn rename_conflict(old_path: &str, new_path: &str, new_exists: bool) -> bool {
    if !new_exists {
        return false;
    }
    #[cfg(windows)]
    {
        let norm = |p: &str| p.replace('/', "\\").to_lowercase();
        norm(old_path) != norm(new_path)
    }
    #[cfg(not(windows))]
    {
        let _ = (old_path, new_path);
        true
    }
}

/// W-077 重命名（仅同目录，拒绝借道移动到任意位置）。
/// C-7：高危命令加窗口闸门（settings + widget-*）。
/// P2-10：任意可写路径的改名属**写原语**，与 `open_path` / 删除同档
/// （`Cap::Ui`）——零交互的 `taskbar-net` 与注入面最大的 `snip` 不得调用。
#[tauri::command]
pub async fn rename_path(
    window: tauri::Window,
    old_path: String,
    new_path: String,
) -> CommandResult<()> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    // P2-09：`exists()` / `rename` 一个 UNC 路径就会发起 SMB 认证（外泄
    // NetNTLMv2），两端都在触盘前拒绝。
    reject_unc_path(&old_path)?;
    reject_unc_path(&new_path)?;
    blocking_msg(move || -> Result<(), String> {
        let old = std::path::Path::new(&old_path);
        let new = std::path::Path::new(&new_path);
        // R3-12：改名是**写原语**——把 `backups/undo-*.json` 改个名就能断掉
        // 撤销栈的引用（数据还在但再也恢复不了，等于毁掉唯一恢复路径）。此前
        // 本命令一道围栏都没有。两端都按写侧围栏判：源是「写走/改名」，
        // 目标是「写入」。
        for p in [old, new] {
            if let Some(reason) = write_landing_denied(p) {
                log::warn!("audit: rename DENIED path={p:?} reason={reason}");
                return Err(format!("路径受保护，拒绝重命名：{reason}"));
            }
        }
        if !old.exists() {
            return Err(format!("路径不存在: {old_path}"));
        }
        if rename_conflict(&old_path, &new_path, new.exists()) {
            return Err("目标名称已存在".into());
        }
        if old.parent() != new.parent() {
            return Err("仅支持同目录重命名".into());
        }
        fs::rename(old, new).map_err(|e| format!("重命名失败: {e}"))
    })
    .await
}

/// 传输（复制 / 移动）进目标目录的单条结果：dest 有值 = 成功落点。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferOutcome {
    pub source: String,
    pub dest: Option<String>,
    pub error: Option<String>,
}

/// 传输进度事件载荷（files:transfer-progress，emit_filter 受信窗口 +
/// 调用窗口 label 匹配 + instanceId 前端过滤：多实例/多窗口并发传输互不串台）。
///
/// R3-13：新增 `cancelled`——取消是协作式的，前端据此区分「跑完了」与
/// 「被用户中止」（中止后返回的结果数组只含已处理条目）。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TransferProgress<'a> {
    done: usize,
    total: usize,
    current: &'a str,
    cancelled: bool,
    instance_id: &'a str,
}

/// 取消进行中的搬运（按 instanceId 精确匹配；已落位的条目保留，剩余不再发起）。
///
/// R3-13：取消的**粒度 = 条目边界**：`copy_tree` 内部没有分块回调（它只吃
/// 一个字节预算），因此取消要等「当前这一条」拷完才生效——20GB 单文件不会
/// 被中途截断，但后续条目不再发起，也不会留下半截落点（失败清理只碰本次
/// 自己创建的）。想做到「单文件内可中断」需要 `copy_tree` 支持分块回调，
/// 属跨文件改动。
#[tauri::command]
pub async fn cancel_transfer(window: tauri::Window, instance_id: String) -> Result<(), String> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    crate::job_registry::cancel(&instance_id);
    Ok(())
}

/// 调用方窗口是否已经不在了（被关闭/重建）：搬运进度事件已无消费者，
/// 继续拷几十 GB 没有意义——这是不需要任何 IPC 就能生效的停止路径。
fn caller_window_gone(app: &tauri::AppHandle, caller: &str) -> bool {
    use tauri::Manager;
    // 应用内所有窗口都是 webview 窗口（settings / widget-* / launcher / snip…）。
    app.get_webview_window(caller).is_none()
}

fn emit_transfer_progress(app: &tauri::AppHandle, caller: &str, p: TransferProgress<'_>) {
    let _ = tauri::Emitter::emit_filter(app, "files:transfer-progress", p, |win| match win {
        tauri::EventTarget::WebviewWindow { label }
        | tauri::EventTarget::Webview { label }
        | tauri::EventTarget::Window { label }
        | tauri::EventTarget::AnyLabel { label } => crate::trusted_window(label) && label == caller,
        _ => false,
    });
}

/// cut（剪切 / 移动）的删源围栏：**源与落点**都在动手前按删除围栏校验。
///
/// RD-03：移动必然让源路径消失——同卷走 rename，跨卷走「复制 + 删源」，两条
/// 路径的语义都是删除。此前整个 cut 分支一道围栏都没有，删源还是裸
/// `remove_dir_all` / `remove_file`：受信窗把 `C:\Windows\System32\...` 或
/// `%APPDATA%\...\backups` 剪到另一个卷就是永久删除，既不进回收站也不进
/// 撤销栈，正是 P0-3 围栏声明要保护的「用户唯一恢复路径」。
///
/// 落点也要判：剪切到 `C:\Windows` 本体的下一步就是把源按同名铺进去，与
/// 「往数据目录里塞东西」同属意外路径，一并拒绝。普通用户目录不受影响。
///
/// R3-07：落点侧必须走**写模式**围栏（[`write_landing_denied_with`]）而不是
/// 删除模式——生产调用传的是 `dest\name`（tail 恒为 2 段），删除模式的系统
/// 目录「等长匹配」永不命中，整个落点围栏在生产入参下等于不存在。旧单测
/// 传的是 `C:\Windows`、`C:\Windows\System32` 这类**目录本体**，恰好等长所以
/// 一直绿。
///
/// 纯函数 + 注入受保护目录，单测不依赖运行环境的 `%APPDATA%`。
fn cut_path_denied_with(
    src: &std::path::Path,
    target: &std::path::Path,
    protected: &[std::path::PathBuf],
) -> Option<String> {
    if let Some(reason) = destructive_path_denied_with(src, protected) {
        return Some(format!("源路径受保护，拒绝剪切：{reason}"));
    }
    if let Some(reason) = write_landing_denied_with(target, protected) {
        return Some(format!("落点受保护，拒绝剪切：{reason}"));
    }
    None
}

fn cut_path_denied(src: &std::path::Path, target: &std::path::Path) -> Option<String> {
    cut_path_denied_with(src, target, crate::path_policy::protected_roots())
}

/// P1-2 自包含判定：`dest` 是否等于 `src` 或位于其内部（递归炸弹守卫）。
///
/// 纯 `Path::starts_with` 是**字面**前缀比较：`C:\Data` 与 `c:\data\sub`、
/// `C:\Data\.\sub`、以及经 junction 指向源内部的路径都能绕过。绕过后的实际
/// 行为是 `rename` 失败 → 回退 `copy_tree(src, dest/name)` → 源目录里刚多出
/// 的目标目录又被复制 → 递归到 `MAX_COPY_DEPTH` 才报错，留下半棵树。
///
/// 两侧尽量 canonicalize（`dest` 已由调用方断言是目录、`src` 通常存在），
/// 失败时回退词法路径；比较前统一小写与分隔符（Windows 路径大小写不敏感）。
fn dest_inside_source(src: &std::path::Path, dest: &std::path::Path) -> bool {
    use std::path::Component;
    let norm = |p: &std::path::Path| -> Vec<String> {
        let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        canon
            .components()
            .filter_map(|c| match c {
                // 前缀（盘符/UNC）单独保留，避免 `C:\a` 与 `D:\a` 混为一谈。
                Component::Prefix(pre) => {
                    Some(pre.as_os_str().to_string_lossy().to_ascii_lowercase())
                }
                Component::Normal(s) => Some(s.to_string_lossy().to_ascii_lowercase()),
                _ => None,
            })
            .collect()
    };
    let s = norm(src);
    let d = norm(dest);
    !s.is_empty() && d.len() >= s.len() && d[..s.len()] == s[..]
}

/// P1-04：搬运（cut / copy 落盘）的**进程级串行闸门**。
///
/// `unique_destination` 的语义是「探测目标不存在 → 返回这个名字」，真正的
/// 创建（rename / `copy_tree`）发生在之后：两个近同时的 transfer 会在探测与
/// 创建之间交错而**取到同一个落点**——A 的 rename 成功，B 的 rename/copy
/// 失败后按「失败清理」把 A 的落点删掉，源与落点双失（`remove_path` 既不进
/// 回收站也不进撤销栈）。前端拦不住这条竞态：分组件的文件剪贴板是模块级、
/// 跨 webview 不共享，两个 widget 窗各自 cut 同一文件再粘贴就会并发进来。
///
/// 因此「取唯一名 → 创建落点 → 失败清理」整段必须持同一把进程级锁。
static TRANSFER_SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 取串行闸门。中毒按「上一持锁者 panic」处理并继续使用——poison 只说明
/// 上一次搬运可能留了半成品，继续串行仍比放行并发安全。
fn transfer_serial_guard() -> std::sync::MutexGuard<'static, ()> {
    TRANSFER_SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 单条搬运（P1-04）：在**已持 [`TRANSFER_SERIAL`]** 的前提下取唯一落点，
/// cut 同卷 rename、其余走 `copy_tree`（含 cut 的跨卷兜底），失败时**只清
/// 自己创建的那部分**；例外是「copy 已成功、删源失败」——此时落点副本是
/// 唯一完整数据，必须保留（P2 跨卷 cut 回滚修复）。
///
/// `delete_source` 仅在「cut 的跨卷兜底复制成功」后调用（返回 Ok(undoable)）。
fn transfer_one(
    caller: &str,
    src: &str,
    s: &std::path::Path,
    target_base: &std::path::Path,
    cut: bool,
    delete_source: impl FnOnce() -> Result<bool, String>,
) -> Result<std::path::PathBuf, String> {
    let target = crate::file_history::unique_destination(target_base);
    // RD-03：cut = 删源，动手前先过围栏（源 + 落点）。拒绝则整条不动，
    // 与 delete 命令的审计口径一致（拒绝分支记完整路径，供排查）。
    // R3-12：copy 同样是「往落点写东西」——写侧围栏对两种模式一视同仁
    // （cut 分支的落点判定已在 `cut_path_denied` 内做过一次，这里统一前置）。
    if let Some(reason) = write_landing_denied(&target) {
        log::warn!(
            "audit: transfer-write DENIED window={caller} target={target:?} reason={reason}"
        );
        return Err(format!("落点受保护，拒绝写入：{reason}"));
    }
    if cut {
        if let Some(reason) = cut_path_denied(s, &target) {
            log::warn!("audit: transfer-cut DENIED window={caller} src={src:?} reason={reason}");
            return Err(reason);
        }
    }
    // 本次调用是否**真的尝试创建**过 target（= 走了 copy 路径）。
    // P1-04：cut 的 rename 成功搬的是用户原始数据，失败清理绝不能碰它；
    // 只有「从零建的副本」才允许在失败时删掉。此前无条件
    // `if target.exists() { remove_path(&target) }` 会删掉并发方刚落位的文件。
    let mut created_by_this_call = false;
    // P2 跨卷 cut 回滚修复：copy_tree 本身是否已成功落盘。成功后的删源失败
    // 与 copy 失败是两种完全不同的残局——删源走 `delete_cut_source`，无回收站
    // 的卷是 `remove_path` 直接删（目录可能已删了一半），此时再把完整副本
    // 清掉就是「源残缺 + 落点也没了」的双失。删源失败必须保留落点副本。
    let mut copy_landed = false;
    let mut budget = u64::MAX;
    let result = if cut {
        if std::fs::rename(s, &target).is_ok() {
            Ok(())
        } else {
            /* 跨卷：先复制再删源。删源走 `delete_cut_source`（围栏 →
            有回收站则回收、无回收站直接删，不弹模态——见其头注）。
            P2-05：删源失败必须反映到 outcome——此前只 log 一行、外层
            仍 Ok(())，前端显示「已剪切」，而源文件还在（复制品也在），
            用户得到一份重复副本且完全不知情。
            P2 回滚修复：删源失败**不再清理 target**——复制品是用户数据
            此刻唯一的完整副本（源可能已被部分删除），保留它并如实告知。 */
            created_by_this_call = true;
            match crate::file_history::copy_tree(s, &target, &mut budget, 0) {
                Ok(()) => {
                    copy_landed = true;
                    match delete_source() {
                        Ok(undoable) => {
                            log::info!(
                                "audit: transfer-cut source removed window={caller} undoable={undoable}"
                            );
                            Ok(())
                        }
                        Err(e) => {
                            log::warn!(
                                "audit: transfer-cut source PARTIALLY removed, copy KEPT window={caller} target={target:?} error={e}"
                            );
                            Err(format!(
                                "源未能完全删除，已保留复制副本，请检查源与落点：{e}"
                            ))
                        }
                    }
                }
                Err(e) => Err(e),
            }
        }
    } else {
        created_by_this_call = true;
        match crate::file_history::copy_tree(s, &target, &mut budget, 0) {
            Ok(()) => {
                copy_landed = true;
                Ok(())
            }
            Err(e) => Err(e),
        }
    };
    match result {
        Ok(()) => Ok(target),
        Err(e) => {
            // P1-2：`copy_tree` 是「先建目标、再逐个文件复制」，中途失败（磁盘
            // 满 / 权限 / 路径过长 / 符号链接）会留下一棵看起来像完整副本的
            // 残骸，用户重试又会生成「目录 (2)」「目录 (3)」。清理范围只到
            // `created_by_this_call`——本次自己建的那一份。
            // P2 跨卷 cut 回滚修复：只在 **copy 本身失败**时清理；
            // `copy_landed` 后（删源失败）落点副本是唯一完整数据，绝不能删。
            if created_by_this_call && !copy_landed && target.exists() {
                if let Err(cleanup) = remove_path(&target) {
                    log::warn!("transfer: 失败后清理残留失败: {cleanup}");
                }
            }
            Err(e)
        }
    }
}

/// 把一批文件/目录复制或移动进目标目录（文件组件 OS 拖放与 Ctrl+V 粘贴
/// 共用）。重名自动 (n) 后缀（资源管理器语义，unique_destination 同款）；
/// cut 模式同卷 rename（瞬时），跨卷回退复制+删源；把目录移进自己内部
/// 会被自包含守卫拒绝（递归炸弹）。逐条返回结果，进度经事件广播。
#[tauri::command]
pub async fn transfer_into_dir(
    window: tauri::Window,
    app: tauri::AppHandle,
    sources: Vec<String>,
    dest_dir: String,
    cut: bool,
    instance_id: String,
) -> CommandResult<Vec<TransferOutcome>> {
    // P2-14：任意写原语（剪切/复制落盘）只给全功能 UI 档。
    crate::require_cap(&window, crate::Cap::Ui)?;
    let caller = window.label().to_string();
    blocking_msg(move || -> Result<Vec<TransferOutcome>, String> {
        // P1-04：整个搬运过程串行（取唯一名 → rename/copy → 失败清理）。
        // 只在失败时清理「本次自己创建的落点」，见 `TRANSFER_SERIAL` /
        // `transfer_one` 的头注。
        let _serial = transfer_serial_guard();
        // R3-13：本实例的取消标志（Drop 时注销；晚到的 `cancel_transfer` 是 no-op）。
        let cancel = crate::job_registry::register(&instance_id);
        let dest = std::path::PathBuf::from(&dest_dir);
        if !dest.is_dir() {
            return Err(format!("目录不存在: {dest_dir}"));
        }
        let total = sources.len();
        let mut out = Vec::with_capacity(total);
        let mut done = 0usize;
        let mut cancelled = false;
        for src in sources {
            // R3-13 取消检查点（条目边界）：显式取消，或调用方窗口已销毁。
            if cancel.is_cancelled() || caller_window_gone(&app, &caller) {
                cancelled = true;
                log::info!(
                    "transfer: cancelled at {done}/{total} (instance={instance_id}, caller={caller})"
                );
                break;
            }
            let current = src.rsplit(['\\', '/']).next().unwrap_or("").to_string();
            emit_transfer_progress(
                &app,
                &caller,
                TransferProgress {
                    done,
                    total,
                    current: &current,
                    cancelled: false,
                    instance_id: &instance_id,
                },
            );
            let s = std::path::PathBuf::from(&src);
            let Some(name) = s.file_name().map(|n| n.to_os_string()) else {
                out.push(TransferOutcome {
                    source: src,
                    dest: None,
                    error: Some("无效源路径".into()),
                });
                continue;
            };
            // 自包含守卫：把目录复制/移动进自己或自己的子目录 = 递归炸弹。
            // 用 canonicalize + 归一比较，不靠字面前缀（见 dest_inside_source）。
            if dest_inside_source(&s, &dest) {
                out.push(TransferOutcome {
                    source: src,
                    dest: None,
                    error: Some("不能传输到自身内部".into()),
                });
                continue;
            }
            // 落点名与 cut 围栏都在 `transfer_one` 里（同一处 `unique_destination`
            // 结果，串行锁内取），这里只负责搬运与结果收集。
            match transfer_one(&caller, &src, &s, &dest.join(&name), cut, || {
                crate::file_history::delete_cut_source(&app, &src)
            }) {
                Ok(target) => {
                    done += 1;
                    out.push(TransferOutcome {
                        source: src,
                        dest: Some(target.to_string_lossy().into_owned()),
                        error: None,
                    });
                }
                Err(e) => out.push(TransferOutcome {
                    source: src,
                    dest: None,
                    error: Some(e),
                }),
            }
        }
        emit_transfer_progress(
            &app,
            &caller,
            TransferProgress {
                done,
                total,
                current: "",
                cancelled,
                instance_id: &instance_id,
            },
        );
        Ok(out)
    })
    .await
}

//
#[tauri::command]
pub async fn create_entry(
    window: tauri::Window,
    dir: String,
    name: String,
    is_dir: bool,
) -> CommandResult<String> {
    // P2-14：文件系统写原语只给全功能 UI 档。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // P2-09：`is_dir()` / `create_dir_all` 一个 UNC 目录会发起 SMB 认证。
    reject_unc_path(&dir)?;
    blocking_msg(move || -> Result<String, String> {
        let name = name.trim();
        if name.is_empty() || name == "." || name == ".." {
            return Err("名称无效".into());
        }
        use std::path::Component;
        let mut comps = std::path::Path::new(name).components();
        if !matches!(
            (comps.next(), comps.next()),
            (Some(Component::Normal(_)), None)
        ) {
            return Err("名称不能包含路径分隔符".into());
        }
        // P3：Windows 保留设备名（CON/NUL/COM1…，含带扩展名的 CON.txt）与
        // 结尾点/空格能通过上面的组件校验，但落盘行为反直觉——File::create
        // 打开的是设备而非普通文件；`foo.` 实际落盘为 `foo`，返回串与真实
        // 名称不符，后续 exists/去重判断全部失配产生“幽灵条目”。
        #[cfg(windows)]
        {
            const RESERVED: [&str; 22] = [
                "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7",
                "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8",
                "lpt9",
            ];
            let stem = name.split('.').next().unwrap_or("").to_lowercase();
            if RESERVED.contains(&stem.as_str()) || name.ends_with('.') || name.ends_with(' ') {
                return Err("名称无效（Windows 保留名或结尾点/空格）".into());
            }
        }
        let dir_path = std::path::Path::new(&dir);
        if !dir_path.is_dir() {
            return Err(format!("目录不存在: {dir}"));
        }
        // P3（重名自动后缀）：资源管理器语义——「新建文件夹」已存在时自动落
        // 「新建文件夹 (2)」，此前直接报「同名项已存在」让用户手动改输入。
        let dest = crate::file_history::unique_destination(&dir_path.join(name));
        // R3-12：写侧围栏。此前只判 `dir.is_dir()`——把应用数据目录
        // （`operations/` 撤销栈、`backups/`）或系统目录当普通目录即可往里新建。
        if let Some(reason) = write_landing_denied(&dest) {
            log::warn!("audit: create_entry DENIED dest={dest:?} reason={reason}");
            return Err(format!("落点受保护，拒绝写入：{reason}"));
        }
        if is_dir {
            fs::create_dir_all(&dest).map_err(|e| format!("创建文件夹失败: {e}"))?;
        } else {
            fs::File::create(&dest).map_err(|e| format!("创建文件失败: {e}"))?;
        }
        Ok(dest.to_string_lossy().to_string())
    })
    .await
}

/// P1-04：搬运竞态（串行化 + 只清自己创建的部分）的真实 IO 用例。
#[cfg(test)]
mod transfer_tests {
    use super::{
        cut_path_denied_with, destructive_path_denied_with, transfer_one, transfer_serial_guard,
        write_landing_denied_with,
    };
    use crate::job_registry;
    use std::fs;

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("vela-transfer-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).expect("创建临时目录");
        d
    }

    /// 落点重名时按 (n) 递增，且 copy 模式不动源文件。
    #[test]
    fn copy_mode_lands_file_and_keeps_source() {
        let base = tmp_dir("copy");
        let src = base.join("a.txt");
        fs::write(&src, b"payload").unwrap();
        let dest = base.join("dest");
        fs::create_dir_all(&dest).unwrap();
        // 预置同名文件：本次必须落到 `a (2).txt`。
        fs::write(dest.join("a.txt"), b"old").unwrap();

        let _serial = transfer_serial_guard();
        let out = transfer_one("test", "a.txt", &src, &dest.join("a.txt"), false, || {
            panic!("copy 模式不删源")
        })
        .expect("复制应成功");

        assert_eq!(out, dest.join("a (2).txt"));
        assert_eq!(fs::read(&out).unwrap(), b"payload");
        assert!(src.is_file(), "copy 不得动源");
        assert_eq!(
            fs::read(dest.join("a.txt")).unwrap(),
            b"old",
            "既有文件不受影响"
        );
        let _ = fs::remove_dir_all(&base);
    }

    /// P1-04 核心：cut 的 rename 成功搬的是用户原始数据——成功后落点必须
    /// 保留，也不能误走跨卷删源分支。
    #[test]
    fn cut_rename_success_target_is_never_cleaned() {
        let base = tmp_dir("cut");
        let src = base.join("a.txt");
        fs::write(&src, b"payload").unwrap();
        let dest = base.join("dest");
        fs::create_dir_all(&dest).unwrap();

        let _serial = transfer_serial_guard();
        let out = transfer_one("test", "a.txt", &src, &dest.join("a.txt"), true, || {
            panic!("同卷 rename 成功时不得走跨卷删源")
        })
        .expect("剪切应成功");

        assert_eq!(out, dest.join("a.txt"));
        assert_eq!(fs::read(&out).unwrap(), b"payload");
        assert!(!src.exists(), "剪切后源应消失");
        let _ = fs::remove_dir_all(&base);
    }

    /// 失败清理只碰本次自己的落点：目标目录里既有的文件必须原样保留，
    /// 且不留半成品残骸。
    #[test]
    fn failure_cleanup_spares_foreign_files() {
        let base = tmp_dir("cleanup");
        let dest = base.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let sentinel = dest.join("keep.txt");
        fs::write(&sentinel, b"keep").unwrap();

        let _serial = transfer_serial_guard();
        let ghost = base.join("ghost.txt"); // 源不存在 → copy 立刻失败
        let out = transfer_one(
            "test",
            "ghost.txt",
            &ghost,
            &dest.join("ghost.txt"),
            false,
            || Ok(false),
        );
        assert!(out.is_err(), "源不存在必须失败");
        assert_eq!(fs::read(&sentinel).unwrap(), b"keep");
        assert!(!dest.join("ghost.txt").exists(), "不得留残骸");
        let _ = fs::remove_dir_all(&base);
    }

    /// P1-04 并发用例：N 个线程各搬同名文件进同一目录。串行闸门保证
    /// 「探测唯一名 → 创建落点」不被交错，因此拿到 N 个互不相同的落点，
    /// 没有谁覆盖或删掉谁。
    #[test]
    fn concurrent_transfers_never_share_a_target() {
        const N: usize = 6;
        let base = tmp_dir("serial");
        let src = base.join("a.txt");
        fs::write(&src, b"payload").unwrap();
        let dest = base.join("dest");
        fs::create_dir_all(&dest).unwrap();

        let handles: Vec<_> = (0..N)
            .map(|_| {
                let src = src.clone();
                let dest = dest.clone();
                std::thread::spawn(move || {
                    // 生产路径（transfer_into_dir 的 blocking 闭包）同样在此处持锁。
                    let _serial = transfer_serial_guard();
                    transfer_one("test", "a.txt", &src, &dest.join("a.txt"), false, || {
                        Ok(false)
                    })
                })
            })
            .collect();
        let mut landed: Vec<std::path::PathBuf> = handles
            .into_iter()
            .map(|h| h.join().expect("线程不应 panic").expect("并发复制应成功"))
            .collect();
        landed.sort();
        landed.dedup();
        assert_eq!(landed.len(), N, "每个并发搬运都必须拿到自己的唯一落点");
        for p in &landed {
            assert_eq!(fs::read(p).unwrap(), b"payload", "落点内容不得被覆盖");
        }
        assert_eq!(
            fs::read_dir(&dest).unwrap().flatten().count(),
            N,
            "目标目录应恰好有 N 份副本"
        );
        let _ = fs::remove_dir_all(&base);
    }

    /// P2 跨卷 cut 回滚修复：copy_tree 成功、`delete_source` 失败（无回收站
    /// 卷的直接删可能已删掉源的一部分）时，**落点副本必须保留**——它是用户
    /// 数据此刻唯一的完整副本；错误文案如实说明「已保留复制副本」，不再谎称
    /// 「已撤销本次复制（源文件保留）」。
    ///
    /// 同卷 rename 成功时不会走删源分支，因此用一个不共享 DELETE 的句柄
    /// 锁住源文件，让 rename 以共享冲突失败、可靠进入「复制 + 删源」兜底
    /// （CopyFile 只需读共享，复制不受影响）——等价于跨卷场景的失败时序。
    #[test]
    #[cfg(windows)]
    fn cut_source_delete_failure_keeps_landed_copy() {
        use std::os::windows::fs::OpenOptionsExt;
        let base = tmp_dir("cutfail");
        let src = base.join("a.txt");
        fs::write(&src, b"payload").unwrap();
        let dest = base.join("dest");
        fs::create_dir_all(&dest).unwrap();

        const FILE_SHARE_READ: u32 = 0x1;
        let _lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ) // 不共享 DELETE → rename 必然失败
            .open(&src)
            .expect("锁定源文件");

        let _serial = transfer_serial_guard();
        let err = transfer_one("test", "a.txt", &src, &dest.join("a.txt"), true, || {
            // 模拟 delete_cut_source 在无回收站卷上删到一半失败。
            Err("模拟：源目录已部分删除".to_string())
        })
        .expect_err("删源失败必须上报错误");
        assert!(
            err.contains("源未能完全删除，已保留复制副本，请检查源与落点"),
            "err={err}"
        );
        assert!(
            !err.contains("已撤销本次复制"),
            "不得再使用误导性的旧文案: {err}"
        );
        let target = dest.join("a.txt");
        assert!(target.exists(), "落点副本必须保留（不得回滚删除）");
        assert_eq!(fs::read(&target).unwrap(), b"payload", "副本内容必须完整");
        assert!(src.exists(), "删源失败时源（或其残部）不应被额外清理");

        drop(_lock);
        let _ = fs::remove_dir_all(&base);
    }

    /// R3-13：取消标志按实例键控——注册后默认未取消，取消置位可被批内检查
    /// 点看到，批结束（Drop）即注销，晚到的取消是 no-op。
    #[test]
    fn transfer_cancel_flag_is_per_instance_and_cleaned_up() {
        let handle = job_registry::register("inst-a");
        assert!(!handle.is_cancelled(), "刚注册时不应处于取消态");
        assert_eq!(
            job_registry::cancel("inst-a"),
            1,
            "取消命令必须能找到本实例的登记"
        );
        assert!(handle.is_cancelled(), "取消置位后批内检查点必须看到");
        drop(handle);
        assert_eq!(
            job_registry::cancel("inst-a"),
            0,
            "批结束必须注销条目（避免跨批误取消）"
        );
    }

    /// R3-12/R3-07：搬运落点的写侧围栏（copy 也要判；此前只判 cut 且系统目录
    /// 走等长匹配恒放行）。
    #[test]
    fn landing_fence_denies_writes_inside_protected_dirs() {
        let base = tmp_dir("landing");
        let protected = vec![base.join("appdata")];
        fs::create_dir_all(&protected[0]).unwrap();
        // 数据目录内（含子目录）的落点必须拒绝。
        assert!(
            write_landing_denied_with(&protected[0].join("a.txt"), &protected).is_some(),
            "数据目录内的落点必须拒绝"
        );
        assert!(write_landing_denied_with(
            &protected[0].join("backups").join("a.json"),
            &protected
        )
        .is_some());
        // 同名前缀的兄弟目录、临时目录本体不受影响。
        assert!(
            write_landing_denied_with(&base.join("appdata-backup").join("a.txt"), &protected)
                .is_none()
        );
        assert!(write_landing_denied_with(&base.join("ok").join("a.txt"), &protected).is_none());
        let _ = fs::remove_dir_all(&base);
    }

    /// RD-03：跨卷 cut 会删源，源与落点都必须先过删除围栏——此前 cut 分支
    /// 一道围栏都没有，受信窗把系统目录 / 数据目录剪走就是永久删除。
    #[test]
    fn cut_fence_denies_protected_source_and_destination() {
        let protected = vec![std::path::PathBuf::from(
            r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk",
        )];
        let p = |s: &str| std::path::PathBuf::from(s);
        let deny = |src: &str, target: &str| {
            cut_path_denied_with(&p(src), &p(target), &protected)
                .unwrap_or_else(|| panic!("应拒绝 cut: {src} -> {target}"))
        };

        // 受保护的源：系统关键目录本体、应用数据目录（含 backups/operations）。
        assert!(deny(r"C:\Windows", r"D:\目标").contains("源路径受保护"));
        assert!(deny(r"C:\Windows\System32", r"D:\目标").contains("源路径受保护"));
        assert!(
            deny(
                r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk\backups",
                r"D:\目标"
            )
            .contains("源路径受保护"),
            "数据目录的 backups 是唯一恢复路径"
        );
        // 受保护的落点：往系统目录 / 数据目录里剪。
        assert!(deny(r"D:\资料\a.txt", r"C:\Windows").contains("落点受保护"));
        assert!(deny(
            r"D:\资料\a.txt",
            r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk\operations"
        )
        .contains("落点受保护"));

        // 反向确认：普通路径的 cut 不受影响（行为不变）。
        for (src, target) in [
            (r"D:\资料\a.txt", r"C:\Users\me\Desktop\a.txt"),
            (r"C:\Users\me\Desktop\报告目录", r"E:\备份\报告目录"),
            (r"C:\Windows\System32\drivers\etc\hosts", r"D:\资料\hosts"),
            (r"\\nas\share\资料\a.txt", r"D:\资料\a.txt"),
        ] {
            assert!(
                cut_path_denied_with(&p(src), &p(target), &protected).is_none(),
                "普通路径的 cut 不应被围栏拦下: {src} -> {target}"
            );
        }
    }

    /// R3-07：生产入参的落点形态是 `dest\name`（tail 恒为 2 段）。删除模式
    /// 对系统目录做「等长匹配」，长度 2 与 `["windows"]` / `["windows","system32"]`
    /// 都不等长——此前整条落点围栏在生产入参下恒放行，旧单测传目录本体
    /// （恰好等长）才一直是绿的。写侧围栏必须按**祖先**命中。
    #[test]
    fn cut_fence_denies_destination_inside_system_dir() {
        let protected = vec![std::path::PathBuf::from(
            r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk",
        )];
        let p = |s: &str| std::path::PathBuf::from(s);
        // 生产形态：unique_destination 的结果 = `dest\<文件名>`。
        for target in [
            r"C:\Windows\a.txt",
            r"C:\Windows\System32\drivers\etc\hosts",
            r"C:\Windows\SysWOW64\x.dll",
            r"C:\Program Files\evil.exe",
            r"C:\Program Files (x86)\evil.exe",
            r"C:\ProgramData\stage\evil.exe",
            r"C:\Users\All Users\x.txt",
        ] {
            let denied = cut_path_denied_with(&p(r"D:\资料\a.txt"), &p(target), &protected);
            assert!(
                denied.as_deref().is_some_and(|d| d.contains("落点受保护")),
                "系统目录内的落点必须拒绝: {target} -> {denied:?}"
            );
        }
        // 数据目录同样按前缀命中（落点形态）。
        let denied = cut_path_denied_with(
            &p(r"D:\资料\a.txt"),
            &p(r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk\backups\a.json"),
            &protected,
        );
        assert!(
            denied.as_deref().is_some_and(|d| d.contains("落点受保护")),
            "数据目录内的落点必须拒绝: {denied:?}"
        );
        // 反向确认：只是名字里含 windows 的普通目录、同名前缀的兄弟目录、
        // 以及普通用户目录都不受影响（祖先匹配不是子串匹配）。
        for target in [
            r"D:\资料\Windows\a.txt",
            r"C:\Users\me\Desktop\a.txt",
            r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk-backup\a.txt",
            r"C:\Users\me\Documents\Program Files 笔记\a.txt",
        ] {
            assert!(
                cut_path_denied_with(&p(r"D:\资料\a.txt"), &p(target), &protected).is_none(),
                "普通落点不应被围栏拦下: {target}"
            );
        }
        // 删除侧口径不变：系统目录里的具体文件仍是可删的普通条目。
        assert!(
            destructive_path_denied_with(&p(r"C:\Windows\System32\drivers\etc\hosts"), &protected)
                .is_none(),
            "删除围栏保持「只拦目录本体」的既有口径"
        );
        assert!(
            write_landing_denied_with(&p(r"C:\Windows\System32\drivers\etc\hosts"), &protected)
                .is_some(),
            "写侧围栏对同一路径必须命中"
        );
    }
}

#[cfg(test)]
mod rename_tests {
    use super::rename_conflict;

    #[test]
    fn no_conflict_when_target_missing() {
        assert!(!rename_conflict("C:\\d\\a.txt", "C:\\d\\b.txt", false));
    }

    /// P1-2：自包含判定必须经 canonicalize 归一，字面前缀绕不过去。
    #[test]
    fn dest_inside_source_uses_normalized_paths() {
        let base = std::env::temp_dir().join(format!("vela-selfcontain-{}", std::process::id()));
        let src = base.join("data");
        let child = src.join("sub");
        std::fs::create_dir_all(&child).expect("mkdir");
        assert!(
            super::dest_inside_source(&src, &child),
            "子目录必须判定为自包含"
        );
        assert!(
            super::dest_inside_source(&src, &src),
            "自身必须判定为自包含"
        );
        assert!(!super::dest_inside_source(&src, &base), "父目录不是自包含");
        assert!(
            !super::dest_inside_source(&src, &base.join("data2")),
            "同名前缀的兄弟目录不是自包含"
        );
        // 词法绕过：`.` 分量（canonicalize 后与真实子目录相同）。
        let dotted_str = format!("{}\\sub\\.", src.display());
        let dotted = std::path::Path::new(&dotted_str);
        assert!(
            super::dest_inside_source(&src, dotted),
            "`.` 分量不得绕过自包含判定"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn distinct_existing_target_is_conflict() {
        assert!(rename_conflict("C:\\d\\a.txt", "C:\\d\\b.txt", true));
    }

    #[test]
    #[cfg(windows)]
    fn case_only_rename_is_not_conflict() {
        // NTFS 大小写不敏感：Foo.txt → foo.txt 是同一文件（new.exists() 恒真），
        // 必须放行，否则仅改大小写的重命名永远失败。
        assert!(!rename_conflict("C:\\d\\Foo.txt", "C:\\d\\foo.txt", true));
        // 斜杠/大小写归一后相同才算同一文件。
        assert!(!rename_conflict("C:/d/Foo.txt", "c:\\D\\foo.TXT", true));
    }
}
