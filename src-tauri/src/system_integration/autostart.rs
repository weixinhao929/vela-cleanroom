//! 开机自启：HKCU `Run` 键的写入 / 删除 / 读取，以及旧名（"Focus Desk"）
//! 陈旧项的清理。写注册表属高危副作用，读写两侧都挂了窗口闸门。

const AUTOSTART_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const AUTOSTART_NAME: &str = "Vela";
/// Prior to the "Vela" rename the Run entry was registered as "Focus Desk";
/// those stale entries point at an uninstalled exe and must be cleaned up.
const LEGACY_AUTOSTART_NAMES: [&str; 1] = ["Focus Desk"];
/// Controls whether the app auto-starts at Windows login by writing / removing
/// an entry under the HKCU `Run` registry key.
#[tauri::command]
pub fn set_autostart(window: tauri::Window, enabled: bool) -> Result<(), String> {
    // 写注册表 Run 键属高危副作用：与全库其它高危命令一致挂窗口闸门（quick-note
    // 等非受信窗口不得触达）。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    #[cfg(windows)]
    {
        let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
        let run = hkcu
            .open_subkey_with_flags(
                AUTOSTART_KEY,
                winreg::enums::KEY_SET_VALUE | winreg::enums::KEY_READ,
            )
            .map_err(|e| e.to_string())?;
        // Stale "Focus Desk" entries (pointing at the uninstalled old exe)
        // are removed regardless of the requested state so the Run key stays clean.
        for legacy in LEGACY_AUTOSTART_NAMES {
            let _ = run.delete_value(legacy);
        }
        if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            run.set_value(AUTOSTART_NAME, &format!("\"{}\"", exe.display()))
                .map_err(|e| e.to_string())?;
        } else {
            let _ = run.delete_value(AUTOSTART_NAME);
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("Auto-start is only supported on Windows".to_string())
    }
}

/// Reports whether auto-start is currently enabled.
#[tauri::command]
pub fn get_autostart(window: tauri::Window) -> Result<bool, String> {
    // E-6：读 HKCU Run 并与 current_exe 比对——泄露安装路径，收 settings-only。
    crate::require_settings_window(&window)?;
    #[cfg(windows)]
    {
        let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
        if let Ok(run) = hkcu.open_subkey(AUTOSTART_KEY) {
            if let Ok(val) = run.get_value::<String, _>(AUTOSTART_NAME) {
                // 键值存在但指向别的 exe（应用搬过目录 / 更新器换了安装位置）
                // 时自启实际已失效：如实报 false（设置页显示关），用户重新打开
                // 时 set_autostart 会以当前 exe 覆写完成自愈——不能只看键是否
                // 存在，否则「显示为开、开机不自启」无从察觉。
                return match std::env::current_exe() {
                    // 拿不到当前路径时不误判，维持「键存在即开」的旧口径。
                    Err(_) => Ok(true),
                    Ok(cur) => Ok(run_value_matches_exe(&val, &cur)),
                };
            }
        }
        Ok(false)
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

/// Run 值与当前 exe 是否指向同一文件：容忍 set_autostart 写入的成对引号与
/// 正/反斜杠差异（Windows 路径大小写不敏感，比较前统一小写）。
#[cfg(windows)]
fn run_value_matches_exe(val: &str, cur: &std::path::Path) -> bool {
    let stripped = val.trim().trim_matches('"');
    let norm = |p: &str| p.replace('/', "\\").to_lowercase();
    norm(stripped) == norm(&cur.to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_value_matches_exe_tolerates_quotes_case_and_slashes() {
        let cur = std::path::Path::new(r"C:\Program Files\Vela\vela.exe");
        // set_autostart 的写入形态（成对引号）。
        assert!(run_value_matches_exe(
            r#""C:\Program Files\Vela\vela.exe""#,
            cur
        ));
        // 大小写与正反斜杠差异不算指向别的文件。
        assert!(run_value_matches_exe(
            r"c:\program files\vela\VELA.EXE",
            cur
        ));
        assert!(run_value_matches_exe(
            r"C:/Program Files/Vela/vela.exe",
            cur
        ));
        // 指向别的路径（应用搬目录后的陈旧项）必须判失配。
        assert!(!run_value_matches_exe(r#""D:\Old\Vela\vela.exe""#, cur));
        assert!(!run_value_matches_exe(
            r"C:\Program Files\Vela\other.exe",
            cur
        ));
    }
}
