//! 回收站相关：删除到回收站、卷回收站判据、删源原语与回收站计数。

use std::fs;

use crate::command_result::{blocking_msg, CommandResult};

use super::common::destructive_path_denied;

//
#[tauri::command]
pub async fn delete_to_recycle_bin(window: tauri::Window, path: String) -> CommandResult<()> {
    // P2-14：永久删除原语只给全功能 UI 档。
    crate::require_cap(&window, crate::Cap::Ui)?;
    if let Some(reason) = destructive_path_denied(std::path::Path::new(&path)) {
        log::warn!(
            "audit: delete DENIED window={} path={path:?} reason={reason}",
            window.label()
        );
        return Err(reason.to_string().into());
    }
    let label = window.label().to_string();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]。闭包本身已返回
    // `Result<(), String>`，`?` 之后的错误面与旧 `map_err` 串完全相同
    // （JoinError 文案由 command_result 统一给）。
    let result = blocking_msg(move || move_to_recycle_bin(&path)).await;
    match &result {
        Ok(()) => log::info!("audit: delete OK window={label}"),
        // 业务失败与 JoinError（panic / 取消）在审计里合并为 FAIL：
        // 后者的 Display 仍带 `background task failed` 线索。
        Err(e) => log::warn!("audit: delete FAIL window={label} error={e}"),
    }
    // 审计不改变结果：路径已在闭包内消费，日志只记窗口与结论，不回显完整
    // 路径（日志保留 7 天，文件名也属敏感信息；拒绝分支才记路径）。
    result
}

/// 该卷是否有回收站（判据的**纯函数**部分，可单测、不依赖真实卷）。
///
/// 回收站是**卷本地**结构：NTFS / ReFS 有；FAT / exFAT 没有——即便盘符类型是
/// `DRIVE_FIXED`（第二块内置 SSD、VHD、挂载到文件夹的卷都可能如此），那里
/// `FOF_ALLOWUNDO` 会被 shell 忽略。
///
/// `recycle_dir_present`（卷根下 `$Recycle.Bin` 是否存在）只在**查不到文件
/// 系统名**时才作为兜底依据：能拿到名字时必须按名字判，否则在 FAT 卷上手工
/// 建一个同名目录就会把「静默永久删除」的路径放回来。
fn volume_supports_recycle_bin(fs_name: Option<&str>, recycle_dir_present: bool) -> bool {
    match fs_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => name.eq_ignore_ascii_case("NTFS") || name.eq_ignore_ascii_case("REFS"),
        None => recycle_dir_present,
    }
}

/// P1-04：该路径所在的卷是否有回收站。
///
/// 判据是「**该卷确有回收站**」，不是「盘符是 `DRIVE_FIXED`」——只查盘符类型
/// 时，exFAT/FAT32 固定卷上的「移入回收站」实为静默永久删除（`FOF_ALLOWUNDO`
/// 被忽略，叠加 `FOF_NOCONFIRMATION | FOF_SILENT` 即无提示），前端却仍提示
/// 「已移入回收站」，用户直到要恢复才发现没有。
#[cfg(windows)]
fn volume_has_recycle_bin(path: &std::path::Path) -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        GetDriveTypeW, GetVolumeInformationW, GetVolumePathNameW,
    };
    /// `DRIVE_REMOTE` / `DRIVE_NO_ROOT_DIR`（Win32 `GetDriveTypeW` 返回值）。
    /// 常量在 windows crate 的不同版本里归属模块不一，这里直接用值（MSDN 定义）。
    const DRIVE_REMOTE: u32 = 4;
    const DRIVE_NO_ROOT_DIR: u32 = 1;

    // 先折成真正的卷根（目录挂载点 / 文件路径都能折）：否则查的是宿主卷。
    let mut buf = [0u16; 261];
    let wide_path: Vec<u16> = path
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    if unsafe { GetVolumePathNameW(PCWSTR(wide_path.as_ptr()), &mut buf) }.is_err() {
        return false;
    }
    let end = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
    let root = String::from_utf16_lossy(&buf[..end]);
    // 只接受盘符根（`X:\`）：UNC 共享 / 卷 GUID / 无盘符的挂载点一律按「无
    // 回收站」处理——保守方向是多弹一次确认，不会静默永久删除。
    if root.len() != 3 || !root.ends_with(":\\") {
        return false;
    }
    let wide_root: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
    let root_pcwstr = PCWSTR(wide_root.as_ptr());
    let drive_type = unsafe { GetDriveTypeW(root_pcwstr) };
    // 网络驱动器（映射的 Z: 之类）即便报 NTFS 也没有回收站。
    if drive_type == DRIVE_REMOTE || drive_type == DRIVE_NO_ROOT_DIR {
        return false;
    }
    let mut fs_buf = [0u16; 64];
    let fs_name =
        unsafe { GetVolumeInformationW(root_pcwstr, None, None, None, None, Some(&mut fs_buf)) }
            .ok()
            .map(|()| {
                let end = fs_buf.iter().position(|c| *c == 0).unwrap_or(fs_buf.len());
                String::from_utf16_lossy(&fs_buf[..end])
            });
    let recycle_dir_present = std::path::Path::new(&root).join("$Recycle.Bin").is_dir();
    volume_supports_recycle_bin(fs_name.as_deref(), recycle_dir_present)
}

#[cfg(windows)]
pub(crate) fn move_to_recycle_bin(path: &str) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
        FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW,
    };
    let p = std::path::Path::new(path);
    if !p.exists() {
        return Err(format!("路径不存在: {path}"));
    }
    // SHFileOperationW 要求 pFrom 以双 NUL 结尾。
    let mut wide: Vec<u16> = path
        .encode_utf16()
        .chain(std::iter::repeat_n(0, 2))
        .collect();
    let mut op: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
    op.wFunc = FO_DELETE;
    op.pFrom = PCWSTR(wide.as_mut_ptr());
    op.fFlags = if volume_has_recycle_bin(p) {
        // 有回收站（NTFS / ReFS 本地卷）：可撤销，静默执行（前端提示「已移入
        // 回收站」成立）。
        (FOF_ALLOWUNDO.0 | FOF_NOCONFIRMATION.0 | FOF_SILENT.0 | FOF_NOERRORUI.0) as u16
    } else {
        // 无回收站（网络共享 / FAT / exFAT —— 含**固定盘**上的非 NTFS 卷）：
        // 不允许静默永久删除。去掉 NOCONFIRMATION 与 SILENT，改带
        // WANTNUKEWARNING——shell 自己弹「将永久删除」确认，用户可以选择取消
        // （那时 fAnyOperationsAborted 为真，本函数返回「操作已取消」），
        // 不会被默默清掉。
        (FOF_ALLOWUNDO.0 | FOF_WANTNUKEWARNING.0 | FOF_NOERRORUI.0) as u16
    };
    let ret = unsafe { SHFileOperationW(&mut op) };
    if ret != 0 {
        return Err(format!("无法删除到回收站（错误码 {ret}）"));
    }
    if op.fAnyOperationsAborted.as_bool() {
        return Err("操作已取消".into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_to_recycle_bin(_path: &str) -> Result<(), String> {
    Err("仅支持 Windows".into())
}

/// 删除文件或目录（不分类型；传输命令的删源步骤专用，失败要上报）。
pub(crate) fn remove_path(p: &std::path::Path) -> Result<(), String> {
    let md = std::fs::symlink_metadata(p).map_err(|e| e.to_string())?;
    if md.is_dir() {
        std::fs::remove_dir_all(p).map_err(|e| e.to_string())
    } else {
        std::fs::remove_file(p).map_err(|e| e.to_string())
    }
}

/// 该路径所在卷是否有回收站（P2-05：剪切删源要据此选「回收」还是「直接删」）。
///
/// 非 Windows 平台恒 false（那里没有回收站概念，删源即直接删）。
pub(crate) fn path_has_recycle_bin(p: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        volume_has_recycle_bin(p)
    }
    #[cfg(not(windows))]
    {
        let _ = p;
        false
    }
}

/// W-082 系统回收站真实角标：统计各盘 `$Recycle.Bin` 下可读 SID 目录中的
/// `$R*` 条目（即回收的项目数；其它用户的 SID 目录无权限读取会被跳过，
/// 恰好只统计到自己的）。
/// 回收站计数缓存：每次调用都要顺序扫 C:→Z: 全部盘符下 $Recycle.Bin 的
/// 各 SID 目录，秒级轮询下等于每拍全盘 IO。30 秒 TTL 缓存把稳态成本降为
/// 一次目录枚举；清理回收站后用户手动刷新最多等 30 秒。
fn cached_recycle_bin_count() -> u64 {
    use std::sync::Mutex;
    static CACHE: std::sync::OnceLock<Mutex<(std::time::Instant, u64)>> =
        std::sync::OnceLock::new();
    const TTL: std::time::Duration = std::time::Duration::from_secs(30);
    let lock = CACHE.get_or_init(|| Mutex::new((std::time::Instant::now() - TTL, 0)));
    let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
    if guard.0.elapsed() < TTL {
        return guard.1;
    }
    let mut count: u64 = 0;
    for d in b'C'..=b'Z' {
        let root = format!("{}:\\$Recycle.Bin", d as char);
        let Ok(sids) = fs::read_dir(&root) else {
            continue;
        };
        for sid in sids.flatten() {
            if let Ok(items) = fs::read_dir(sid.path()) {
                for item in items.flatten() {
                    if item.file_name().to_string_lossy().starts_with("$R") {
                        count += 1;
                    }
                }
            }
        }
    }
    *guard = (std::time::Instant::now(), count);
    count
}

#[tauri::command]
pub async fn recycle_bin_count(window: tauri::Window) -> CommandResult<u64> {
    // R3：布尔档 → `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || Ok::<_, String>(cached_recycle_bin_count())).await
}

/// P3-07 / P1-04 / P2-06 / P2-07 / P2-09：围栏与回收站判据的**真实 IO**
/// 与形态用例。此前的用例全是「输入字符串形态」，junction / 目标尚不存在 /
/// `\\?\` / UNC 这些真实链路因此不会被任何门禁发现。
#[cfg(test)]
mod recycle_judgement_tests {
    use super::*;

    /// P1-04：判据看文件系统名，不看盘符类型。
    #[test]
    fn recycle_bin_judgement_follows_filesystem_name() {
        // NTFS / ReFS（大小写、首尾空白都要容忍）→ 有回收站；此时
        // `$Recycle.Bin` 尚未创建（空卷）也不影响。
        for ok in ["NTFS", "ntfs", " ReFS ", "refs"] {
            assert!(
                volume_supports_recycle_bin(Some(ok), false),
                "{ok} 应视为有回收站"
            );
        }
        // FAT / exFAT 固定卷：即便根下手工有这个目录，也按「无回收站」判——
        // 否则「静默永久删除」的路径又回来了。
        for bad in ["FAT32", "FAT", "exFAT"] {
            assert!(
                !volume_supports_recycle_bin(Some(bad), true),
                "{bad} 应视为无回收站"
            );
        }
        // 查不到文件系统名（None / 空串）才用 `$Recycle.Bin` 兜底。
        assert!(volume_supports_recycle_bin(None, true));
        assert!(!volume_supports_recycle_bin(None, false));
        assert!(volume_supports_recycle_bin(Some("  "), true));
        assert!(!volume_supports_recycle_bin(Some(""), false));
    }
}
