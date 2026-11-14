//! OS 通知点击回调基建：tauri-plugin-notification 的桌面实现走 notify-rust
//! 的 fire-and-forget `show()`，toast 激活（点击）没有进程内回调——JS 侧的
//! `onAction` 监听在 Windows 上永远等不到事件。这里直连同一底层 crate
//! `tauri-winrt-notification`（notify-rust 4.18 本就依赖它，不引入新依赖树），
//! 用它的 `on_activated` TypedEventHandler 拿到进程内点击回调：
//!
//! - 展示行为与现状完全一致：同一 `Toast::POWERSHELL_APP_ID`（未安装应用无
//!   自有 AUMID 快捷键时的既定回落），标题/正文/默认提示音；
//! - 点击 toast（或其按钮）→ WinRT 线程里把激活载荷 `os-notify:activated`
//!   广播到全部窗口，同时把小组件层窗口 show 出来（用户可能用托盘「隐藏
//!   小组件」藏了层——回调里前端可能不存在/不可见，由 Rust 兜底亮层）；
//! - 前端（App.tsx 的 OsNotifyActivationHandler）按 source/instance_id 落地
//!   定位到来源组件。
//!
//! 失败语义：命令返回 Err，前端回落旧的插件路径——Windows 7 等无 WinRT
//! toast 的环境行为不劣化。

use serde::Serialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_winrt_notification::Toast;

/* ------------------------------------------------------------------ */
/*  自发 toast 指纹（R4-19）                                            */
/* ------------------------------------------------------------------ */

/// 近期本进程发出的 toast 指纹（标题 + 正文，规范化后）与其发出时刻。
///
/// 为什么需要：本模块所有 toast 都挂在 `Toast::POWERSHELL_APP_ID` 下（未安装
/// 应用没有自有 AUMID 时的既定回落），而 `sysnotify` 的通知镜像按 AUMID 一刀切
/// 过滤「PowerShell 通知」——于是用户/脚本自己用 PowerShell 发的通知也被一并
/// 丢弃（R4-19）。改为「按内容指纹认自己」：只有标题+正文与刚发出的那几条
/// 一致时才过滤，其余 PowerShell 通知照常进通知中心。
static SELF_TOASTS: Mutex<Vec<(u64, Instant)>> = Mutex::new(Vec::new());

/// 指纹保留时长：轮询侧（`sysnotify`）最迟一个轮询周期后才会读到该通知。
const SELF_TOAST_TTL: Duration = Duration::from_secs(180);
/// 指纹环上限（长期运行不无界增长；同时保留足够多条待轮询命中）。
const SELF_TOAST_CAP: usize = 32;

/// 标题+正文 → 64 位指纹（FNV-1a；规避换行/空白的排版差异，见
/// [`crate::sysnotify::normalize_single_line`] 的同一口径）。
fn toast_fingerprint(title: &str, body: &str) -> u64 {
    let norm_title = crate::sysnotify::normalize_single_line(title);
    let norm_body = crate::sysnotify::normalize_single_line(body);
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for b in bytes {
            h ^= u64::from(*b);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    feed(norm_title.as_bytes());
    feed(&[0x1f]); // 字段分隔符，避免「AB|C」与「A|BC」撞车
    feed(norm_body.as_bytes());
    h
}

/// 记下一条刚成功展示的自发 toast（`show()` 成功后才调用）。顺带清过期项。
fn remember_self_toast(title: &str, body: &str) {
    let now = Instant::now();
    let mut ring = SELF_TOASTS.lock().unwrap_or_else(|p| p.into_inner());
    ring.retain(|(_, at)| now.duration_since(*at) <= SELF_TOAST_TTL);
    ring.push((toast_fingerprint(title, body), now));
    if ring.len() > SELF_TOAST_CAP {
        let drop_n = ring.len() - SELF_TOAST_CAP;
        ring.drain(..drop_n);
    }
}

/// 该 (标题, 正文) 是否刚由本进程发出（`sysnotify` 过滤回环用）。
pub fn is_self_toast(title: &str, body: &str) -> bool {
    let now = Instant::now();
    let fp = toast_fingerprint(title, body);
    let mut ring = SELF_TOASTS.lock().unwrap_or_else(|p| p.into_inner());
    ring.retain(|(_, at)| now.duration_since(*at) <= SELF_TOAST_TTL);
    ring.iter().any(|(f, _)| *f == fp)
}

/// `os-notify:activated` 事件载荷：source 与发通知时的来源一致，
/// instance_id 为可选的精确实例定位，action 为按钮参数（无按钮/纯正文
/// 点击时为 None）。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OsNotifyActivation {
    pub source: String,
    pub instance_id: Option<String>,
    pub action: Option<String>,
}

/// 发送带点击回调的 Windows toast。窗口闸门（P3）：系统 toast 是钓鱼面
/// （注入的 web-preview 页可伪造任意标题正文），与 sourceNotify 的来源
/// 门控双保险——此处按窗口再拦一道。
///
/// R4-04：闸门从布尔 `trusted_window` 收口到 `Cap::Ui`——布尔谓词把
/// `snip` / `taskbar-net` 也算「受信」，而这两个窗口只需要截图画布 / 网速
/// 广播，没有任何发系统通知的正当用途。消费者（`lib/notifications.ts` →
/// 各 widget、设置页通知中心）全部落在 `Cap::Ui` 档内。
#[tauri::command]
pub fn send_os_notification(
    app: AppHandle,
    window: tauri::Window,
    title: String,
    body: String,
    source: Option<String>,
    instance_id: Option<String>,
) -> Result<(), String> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    let activation = OsNotifyActivation {
        source: source.unwrap_or_else(|| "app".to_string()),
        instance_id,
        action: None,
    };
    let handle = app.clone();
    let toast = Toast::new(Toast::POWERSHELL_APP_ID)
        .title(&title)
        .text2(&body)
        .on_activated(move |action| {
            let mut payload = activation.clone();
            payload.action = action;
            // 用户点通知意味着想看应用：先把小组件层亮出来（托盘「隐藏小组件」
            // 时前端可能整个不可见，不能只指望前端自己处理）。
            for (label, w) in handle.webview_windows() {
                if label.starts_with("widget-") {
                    let _ = w.show();
                }
            }
            let _ = handle.emit_filter(
                "os-notify:activated",
                &payload,
                // R4-22：只投本地 UI 窗（widget-* / settings）——此前全局
                // `emit` 会把 source/instanceId/action 一并投给远程预览页
                // （WebviewUrl::External）与 quick-note/taskbar-net，与全仓
                // `emit_filter` 口径不一致。消费者是 App.tsx 里的
                // OsNotifyActivationHandler（桌面层与设置窗都会挂）。
                |win| match win {
                    tauri::EventTarget::WebviewWindow { label }
                    | tauri::EventTarget::Webview { label }
                    | tauri::EventTarget::Window { label }
                    | tauri::EventTarget::AnyLabel { label } => {
                        label == "settings" || label.starts_with("widget-")
                    }
                    _ => false,
                },
            );
            Ok(())
        });
    let shown = toast.show();
    if shown.is_ok() {
        // R4-19：成功展示后登记指纹，供 sysnotify 只过滤「自己刚发的那条」。
        remember_self_toast(&title, &body);
    }
    shown.map_err(|e| e.to_string())
}

/// Rust 侧直发系统 Toast（无点击回调；快捷动作的结果反馈用，如系统代理
/// 切换；启动期的「上次异常退出」提示同走这里）。
///
/// P2-18：返回真实结果。此前内部 `let _ = Toast...show()` 把失败吞掉且不写
/// 日志——WinRT 未就绪 / toast 被系统策略拦截时，用户没收到提示、日志里也
/// 没有任何线索。反馈性通知仍不应让动作本身报错，故由调用方决定「只 warn」。
pub fn notify_internal(title: &str, body: &str) -> Result<(), String> {
    let shown = Toast::new(Toast::POWERSHELL_APP_ID)
        .title(title)
        .text2(body)
        .show();
    if shown.is_ok() {
        // R4-19：同 send_os_notification——Rust 侧直发的 toast 也登记指纹，
        // 否则通知中心会把这条「自己的提示」再镜像一遍。
        remember_self_toast(title, body);
    }
    shown.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// R4-19：回环过滤只认「自己刚发出的那条」（标题+正文指纹，空白排版差异
    /// 不计），不再按 PowerShell AUMID 一刀切——用户自己发的通知能进通知中心。
    #[test]
    fn self_toast_fingerprint_matches_only_own_text() {
        remember_self_toast("同步完成", "3 条任务已更新");
        assert!(is_self_toast("同步完成", "3 条任务已更新"));
        // 换行/多空白归一后仍是同一条。
        assert!(is_self_toast("同步完成 ", "3  条任务已更新\n"));
        // 标题或正文任一不同 → 不是自己那条（用户/PowerShell 的通知）。
        assert!(!is_self_toast("同步完成", "别的内容"));
        assert!(!is_self_toast("别的标题", "3 条任务已更新"));
        // 字段拼接不串味：分隔符阻止「AB|C」与「A|BC」相撞。
        remember_self_toast("AB", "C");
        assert!(!is_self_toast("A", "BC"));
    }
}
