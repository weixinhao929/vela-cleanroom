//! 原生文件夹/文件选择框。

use crate::command_result::blocking_msg;

/// Opens a native folder picker and returns the chosen path (or `None` if the
/// user cancels). Used by the file-browser widget to let the user choose which
/// folder it browses instead of always defaulting to the Desktop.
///
/// The rfd dialog is a blocking modal: running it bare in an async command
/// E-17：原生对话框统一锚定调用方窗口——无父窗口的 rfd 对话框不模态于
/// 任何窗口，可能被自身置顶层覆盖或失焦后沉底；所有调用点经此构造。
pub(crate) fn parented_file_dialog(window: &tauri::Window) -> rfd::FileDialog {
    rfd::FileDialog::new().set_parent(window)
}

/// would park an async-runtime worker for the whole dialog lifetime (it can
/// stay open for minutes), starving the runtime. spawn_blocking is the
/// documented pattern (tauri-plugin-dialog does the same) — it keeps the
/// modal off both the main thread and the async workers.
#[tauri::command]
pub async fn pick_folder(window: tauri::Window) -> Option<String> {
    // L1：低信任窗不应能随时弹出原生目录选择框（UI 诱导钓鱼）。
    // R3：改 `Cap::Ui`——`snip` / `taskbar-net` 不弹原生对话框。
    crate::require_cap(&window, crate::Cap::Ui).ok()?;
    // P3（可观测性）：`.ok().flatten()` 把阻塞任务 panic 与「用户取消」混为
    // 一谈——对话框故障会被当成取消静默吞掉。panic 记日志后再按取消返回
    //（前端契约不变），排障有迹可循。
    //
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]；`map_err` 保留原来的 warn
    // （JoinError 的文案由 command_result 统一给），`.ok().flatten()` 之后
    // 仍是「None = 取消 / 异常」的同一条前端契约。
    blocking_msg(move || -> Result<Option<String>, String> {
        Ok(crate::files::parented_file_dialog(&window)
            .set_title("选择文件夹")
            .pick_folder()
            .map(|p| p.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| {
        log::warn!("pick_folder 后台任务异常（按用户取消返回）: {e}");
        e
    })
    .ok()
    .flatten()
}

/// Opens a native file picker and returns the chosen path (or `None` if the
/// user cancels). Used by the shortcuts widget and the timetable importer.
/// Same spawn_blocking rationale as `pick_folder`.
#[tauri::command]
pub async fn pick_file(window: tauri::Window) -> Option<String> {
    // L1：同 pick_folder。R3：同款收口到 `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui).ok()?;
    // P3：同 pick_folder——panic 与取消区分记录。
    blocking_msg(move || -> Result<Option<String>, String> {
        Ok(crate::files::parented_file_dialog(&window)
            .set_title("选择文件")
            .add_filter("Excel 工作簿", &["xlsx", "xlsm", "xls", "ods"])
            .add_filter("CSV / TSV", &["csv", "tsv"])
            .add_filter("所有文件", &["*"])
            .pick_file()
            .map(|p| p.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| {
        log::warn!("pick_file 后台任务异常（按用户取消返回）: {e}");
        e
    })
    .ok()
    .flatten()
}
