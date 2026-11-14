//! P2-6（审计修复）：DLL 端「管道服务端白名单」的单一来源。
//!
//! `server_image_allowed`（DLL 侧 D-3 防冒充链路）原先把宿主进程名硬编码在
//! pipe_client.rs——与产物名单手工同步：发布产物改名 / dev 用别的 bin 名联调
//! 时 DLL 永远拒绝服务端、无限重连，症状只有「等待重连」，极难排障。名单收
//! 编到本 crate 后，两侧改版本/改产物名只需要动这一处（改动 PROTOCOL_VERSION
//! 语义时同理，见 protocol.rs）。
//!
//! 名单成员：
//! - `taskbar-host.exe`：M5.4 之后**实际**的管道服务端（注入、TAP 管道、钩子、
//!   心跳都在 `vela-hosts` 的 taskbar-host 里，名见 `crates/vela-hosts/Cargo.toml`
//!   与 `tauri.conf.json` 的 resources）；
//! - `focus-desk.exe`：宿主 crate 的 cargo bin（M5.4 之前的旧服务端，dev 期
//!   仍有直接跑的路径）；
//! - `vela.exe`：正式发布产物名（tauri bundle 重命名后的宿主）。
//!
//! **M5.4 迁移时漏了第一项**：`taskbar-host.exe` 每次握手都被 DLL 判成
//! 「不是 Vela 宿主」→ 立即断连 → 宿主侧每 2s 重连一次（Ready / Degraded
//! 闪烁，外观永远下发不进去）。症状只有「管道断开」，DLL 侧的
//! `%TEMP%\vela\velatap.log` 才有 `server image is not Vela host (...)`。
//! 换服务端进程 / 改产物名时，先改这里再加一条测试。
//!
//! R6-09：本名单只是**第一道**（只比末段文件名、大小写不敏感）。同用户把任意
//! 可执行文件改名成上述名字之一即可命中，故 DLL 侧（taskbar_tap 的
//! `pipe_client.rs`）在名单之上再钉住首次接纳的**完整映像路径**，且查询映像
//! 失败时 fail-closed；host 侧另有客户端 PID 校验（`vela-hosts/src/tap_pipe.rs`
//! 的 `wait_client` 按 explorer pid 认连接方）。改名单时不要以为光改这里就够。

/// 允许充当管道服务端的宿主进程映像名（小写比较）。
pub const ALLOWED_SERVERS: &[&str] = &["taskbar-host.exe", "focus-desk.exe", "vela.exe"];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_is_never_empty() {
        assert!(!ALLOWED_SERVERS.is_empty());
        assert!(ALLOWED_SERVERS.iter().all(|s| {
            let ok = s.ends_with(".exe") && !s.contains('\\') && !s.contains('/');
            assert!(ok, "名单必须是纯文件名且带 .exe 后缀: {s}");
            ok
        }));
    }
}
