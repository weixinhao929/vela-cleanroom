//! System-level integration commands: startup autostart, update checks, and
//! desktop-icon visibility. Windows-only behavior is guarded behind `#[cfg]`.
//!
//! 四领域分装（此前 2230 行混在一个文件里，注册表 / shell 窗口树 / 出网 /
//! 更新四条链路互不相干却共处一室，改动任何一条都要在别人的上下文中定位）：
//!
//!  - [`autostart`]：开机自启（HKCU `Run` 键的写入 / 读取 / 陈旧项清理）；
//!  - [`desktop_icons`]：桌面图标（`SHELLDLL_DefView` 查找 + `WM_COMMAND`
//!    切换 + Explorer 镜像的注册表口径）；
//!  - [`network`]：出网原语（`fetch_guarded` 逐跳重定向、私网 / rebinding
//!    守卫、响应体限额、文本 / 歌词 / 测速 / 画廊代理）与更新主机口径
//!    （`host_of` / `host_allowed` / `is_github_official_host`）；
//!  - [`update`]：更新生命周期（latest tag 探测、下载、流式校验、票据安装）。
//!
//! **对外路径不变**：`crate::system_integration::<原公开项>` 仍然成立——
//! 四个子模块用 `pub use <module>::*;` 把全部 `pub` 项（命令函数与返回结构）
//! 重新导出到这里，`pub(crate)` 面（`host_of` / `reject_private_target` /
//! `resolve_public_socket_addrs` 等被 `update_admission.rs`、`email.rs`、
//! `windows.rs` 反向引用）用同名 `pub(crate) use` 再导出，所以 `lib.rs` 的
//! `mod system_integration;` 与 `generate_handler!` 里的 `system_integration::X`
//! 一处都不用改。
//!
//! 两处跨领域私有 helper 留在本文件（网络侧与更新侧同时在用）：
//! [`configured_update_host`]（读设置里的 `extra.updateEndpoint`）与
//! [`digest_hex`]（摘要格式化）。

mod autostart;
mod desktop_icons;
mod network;
mod update;

pub use autostart::*;
pub use desktop_icons::*;
pub use network::*;
pub use update::*;

// 供 crate 内其它模块引用的 `pub(crate)` 面：路径必须仍是
// `crate::system_integration::X`（`update_admission.rs` / `email.rs` /
// `windows.rs` 按该路径引用）。glob 重导出只带 `pub` 项，故这里逐个点名。
pub(crate) use network::host_allowed;
pub(crate) use network::host_of;
pub(crate) use network::is_github_official_host;
pub(crate) use network::reject_private_target;
pub(crate) use network::reject_private_target_pub;
pub(crate) use network::resolve_public_socket_addrs;

use tauri::Manager;

/// C-3：返回用户配置的更新源（`extra.updateEndpoint`）的 host 小写形式。
/// 下载地址必须与该 host 同域（或为其子域），否则拒绝 —— 把一个"任意 URL
/// 下载 + 静默执行"的原语收口为"只能从用户已信任的更新源取包"。
///
/// 留在模块根部：文本代理（`network::fetch_url_text` 的 `"update"` 用途分域）
/// 与更新下载（`update::download_update` 的同域守卫）共用同一份口径。
pub(crate) fn configured_update_host(app: &tauri::AppHandle) -> Option<String> {
    let state = app.try_state::<crate::AppState>()?;
    let conn = crate::db::lock_db(&state.db).ok()?;
    let json: String = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'app:settings:v1'",
            [],
            |row| row.get(0),
        )
        .ok()?;
    let value: serde_json::Value = serde_json::from_str(&json).ok()?;
    let endpoint = value.get("extra")?.get("updateEndpoint")?.as_str()?;
    host_of(endpoint)
}

/// 十六进制摘要格式化（供流式 hasher 复用）。
///
/// 留在模块根部：画廊下载（`network::download_gallery_file`）与更新下载 /
/// 安装复核（`update::download_update` / `install_update`）三处流式 hasher
/// 共用同一套小写十六进制口径。
pub(crate) fn digest_hex(digest: &[u8]) -> String {
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}
