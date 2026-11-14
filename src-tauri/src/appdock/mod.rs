//! 应用 Dock 栏（appdock）原生支撑 —— M1。
//!
//! 只做四件事：图标（高清）、启动、在资源管理器中定位、进程名快照。
//! 玻璃的档 B（区域快照 + 折射）在 M2 单独加 `snapshot.rs`，本文件已预留能力协商。
//!
//! 安全口径与 `files.rs::get_app_icon` 一致：所有命令 `require_trusted`，
//! 启动只接受「一个路径」，不做命令行字符串拼接，拒绝 UNC 与 `shell:` 前缀。
//!
//! 窗口生命周期：本模块**不参与建窗**。Dock 与桌面小组件同层（bottom），
//! 挂在主屏 bottom 层窗口内由前端自管显隐；此前那条「启用就建 primary 置顶层」
//! 的路径会把启动栏盖在普通应用窗口之上，已删除（见 monitor_plan.rs::layer_wanted）。

pub mod icon;
pub mod launch;

/// P3-16：统一的「网络 / 设备命名空间路径」判据。
///
/// Windows 同时接受 `/` 与 `\` 作为路径分隔符，`//server/share`（正斜杠 UNC）
/// 与 `\\?\C:\...`、`\\.\PhysicalDrive0` 都会触发 SMB/设备解析。此前只认
/// `starts_with("\\\\")`，正斜杠形态可直接绕过，一次拖入就能让图标/启动路径
/// 卡在 SMB 超时上。这里先把正斜杠归一化再判断，只有「首段为空」的形态命中。
pub fn is_network_or_device_path(path: &str) -> bool {
    let normalized = path.replace('/', "\\");
    // 两个及以上前导反斜杠 = UNC（`\\server\share`、`\\?\`、`\\.\`）。
    normalized.len() >= 2 && normalized.as_bytes()[0] == b'\\' && normalized.as_bytes()[1] == b'\\'
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppDockCapabilities {
    /// M1 恒 false：快照折射尚未实现（档 A 仍可正常显示）。
    pub snapshot: bool,
    pub reason: Option<String>,
}

/// 能力协商：前端据此决定 `material=liquid` 要不要回落磨砂。
/// **只提示、不改用户已存的值**（同字体可用性口径）。
#[tauri::command]
pub fn appdock_capabilities(window: tauri::Window) -> Result<AppDockCapabilities, String> {
    crate::require_trusted(&window)?;
    Ok(AppDockCapabilities {
        snapshot: false,
        reason: Some("M1: 折射快照未启用，已按磨砂玻璃渲染".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::is_network_or_device_path;

    /// P3-16：正/反斜杠两种 UNC 与设备命名空间都要挡住，本地路径不得误伤。
    #[test]
    fn network_and_device_paths_are_rejected() {
        for p in [
            r"\\server\share\a.exe",
            "//server/share/a.exe",
            r"\\?\C:\Windows\a.exe",
            "//?/C:/Windows/a.exe",
            r"\\.\PhysicalDrive0",
        ] {
            assert!(is_network_or_device_path(p), "应拒绝: {p}");
        }
        for p in [
            r"C:\Windows\notepad.exe",
            "C:/Windows/notepad.exe",
            "/tmp/a",
        ] {
            assert!(!is_network_or_device_path(p), "不该误伤: {p}");
        }
    }
}
