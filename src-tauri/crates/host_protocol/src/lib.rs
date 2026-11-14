//! Vela 主进程 ↔ 卫星进程的线协议（M5 / ADR-0013）。
//!
//! 设计约束：
//! - **版本化**：`PROTOCOL_VERSION` 不一致即拒绝握手，避免主程序与旧 host
//!   静默互发未知消息。
//! - **单帧有上限**：读端在 `MAX_FRAME_BYTES` 处截断，超限视为协议破坏，
//!   主进程拆除会话而不是无限分配内存。
//! - **无共享状态**：host 只执行能力请求；配置、权威与持久化都在主进程。
//! - **可心跳**：Ping/Pong 是监督器的判死依据。
//! - **一问一答**：能力调用走 [`HostMessage::Call`] / [`HostMessage::Reply`]，
//!   由 `id` 配对；主进程按 op 给独立超时（DDC/CI 与注入的耗时差三个数量级）。
//! - **少数主动事件**：host 只在「注入就绪 / 管道断开 / 注入失败」这类无法用
//!   应答表达的时点发 [`HostMessage::Event`]，主进程在独立线程处理（读线程不
//!   可重入，事件处理器若回叫同一 host 必须换线程，否则死锁）。
//!
//! 版本 2（M5.2–M5.4）在版本 1 之上加了 Call/Reply/Event 与能力枚举；信封
//! 变更为不兼容改动，故主版本递增。

use serde::{Deserialize, Serialize};

/// 当前线协议版本。任何不兼容字段变更都必须递增。
pub const PROTOCOL_VERSION: u32 = 2;

/// 单帧上限（JSON 一行）。host 与主进程共享同一上限，避免单边放大。
pub const MAX_FRAME_BYTES: usize = 64 * 1024;

/// taskbar-host 抖动终态的稳定文案：主进程按它推导 `taskbar_flapping` code，
/// 前端据此显示「重启资源管理器」。文案与 code 的对应关系必须单源。
pub const TASKBAR_FLAPPING_REASON: &str =
    "任务栏会话反复建立后立即断开，自动重连已停止；请重启资源管理器后再试";

/// DLL 内容指纹（§3.12）：SHA-256 前 8 字节。
///
/// 主进程算哈希、host 加载前复核——这是**跨进程不变量**，两份实现一旦漂移
/// 会出现「host 永远拒绝加载」或「接受被替换的 DLL」的静默安全风险。算法
/// 落在这里（而不是 `taskbar_common`）：后者被注入 explorer 的 velatap.dll
/// 依赖，不能把 RustCrypto 带进 DLL 进程。
pub fn dll_hash64(bytes: &[u8]) -> u64 {
    use sha2::{Digest, Sha256};
    let d = Sha256::digest(bytes);
    // SHA-256 摘要恒为 32 字节，切片不可能越界；仍走安全转换彻底消 panic 面。
    let eight: Option<[u8; 8]> = d.get(..8).and_then(|b| b.try_into().ok());
    u64::from_be_bytes(eight.unwrap_or([0u8; 8]))
}

/// 三类卫星进程。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostKind {
    Taskbar,
    Display,
    Capture,
}

impl HostKind {
    pub fn slug(self) -> &'static str {
        match self {
            Self::Taskbar => "taskbar",
            Self::Display => "display",
            Self::Capture => "capture",
        }
    }

    pub fn exe_name(self) -> &'static str {
        match self {
            Self::Taskbar => "taskbar-host.exe",
            Self::Display => "display-host.exe",
            Self::Capture => "capture-host.exe",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Taskbar => "taskbar-host",
            Self::Display => "display-host",
            Self::Capture => "capture-host",
        }
    }
}

/// 双向消息。`type` 是唯一分派键；新增业务字段时保持向后兼容或递增版本。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostMessage {
    /// host → 主进程：连接后的第一条消息。
    Hello {
        protocol_version: u32,
        kind: HostKind,
        pid: u32,
        /// 一次性握手令牌：主进程命令行传入、host 原样回显。PID 可被同用户
        /// 进程枚举，token 不能——没有它，抢注管道的一方只需知道 host 子进程
        /// PID 就能伪造 Hello。
        #[serde(default)]
        token: String,
    },
    /// 主进程 → host：版本与身份校验通过。
    HelloAck {
        protocol_version: u32,
        #[serde(default)]
        token: String,
    },
    /// 主进程 → host：心跳。
    Ping { seq: u64 },
    /// host → 主进程：心跳应答。
    Pong { seq: u64 },
    /// 主进程 → host：优雅退出。
    Shutdown,
    /// host → 主进程：已收到 Shutdown，即将退出。
    ShuttingDown { reason: String },
    /// host → 主进程：诊断日志（主进程统一落盘）。
    Log { level: String, message: String },
    /// 双向：错误。握手期 host 发 Error 后退出；稳态由监督器降级。
    Error { message: String },
    /// 主进程 → host：能力调用。`id` 由主进程单调分配，同一 host 内唯一。
    Call { id: u64, op: HostOp },
    /// host → 主进程：能力调用结果（与 `id` 一一对应，必回一条）。
    Reply { id: u64, outcome: HostOutcome },
    /// host → 主进程：无法用应答表达的时点事件。
    Event { event: HostEvent },
}

/* ============================ 能力调用 ============================ */

/// 主进程要求 host 执行的无状态动作。
///
/// 每个变体只属于一个 host（见各段注释）；发错 host 由 host 侧回
/// [`HostOutcome::Err`]，主进程不做前置校验——那会变成第二份归属表。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum HostOp {
    /* ---------- capture-host ---------- */
    /// 抓取虚拟桌面物理坐标区域并**由 host 自己**编码成 PNG 落到 `out_path`。
    /// 帧不走线协议：4K 一帧 RGBA 24 MB，远超单帧上限，也远超管道吞吐的合理值。
    Capture {
        x: i32,
        y: i32,
        width: u32,
        height: u32,
        out_path: String,
    },

    /* ---------- display-host ---------- */
    /// 枚举显示器亮度通道（DDC/CI 外接屏 + WMI 内置屏）。含几何与 GDI 设备名，
    /// 供主进程做槽位映射（槽位是 `monitor.rs` 的持久化概念，属主进程）。
    ListDisplays,
    /// 按 `key`（`wmi:<InstanceName>` / `ddc:<\\.\DISPLAYn>#<序号>`）写一次亮度。
    SetBrightness { key: String, value: u32 },

    /* ---------- taskbar-host ---------- */
    /// 确保注入已启动（幂等）。`dll_path` 由主进程解析（资源目录/解包都是主进程
    /// 的文件面），host 只负责注入与管道。
    ///
    /// `dll_hash` 是主进程解包时算出的 SHA-256 前缀，host **加载前必须复核**：
    /// 解包目录在用户可写的 `%TEMP%`，从「主进程解包」到「host LoadLibrary」
    /// 之间有一个可替换窗口（D-6）。
    TaskbarEnsure { dll_path: String, dll_hash: u64 },
    /// 把主进程算好的外观消息按序写入 TAP 管道（每屏一组，monitor 已在消息里）。
    TaskbarSend {
        messages: Vec<taskbar_common::protocol::TapMessage>,
    },
    /// 停注入：管道 RestoreAll → 卸钩 → 关标记事件 → 卸库引用（幂等）。
    TaskbarTeardown,
    /// 重启资源管理器（DLL 升级残留闭环；explorer 交互归 host）。
    TaskbarRestartExplorer,
    /// 当前是否仍有本次注入的管道会话（主进程重启前的自检/诊断用）。
    TaskbarSession,
}

/// host 对一次 [`HostOp`] 的应答。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum HostOutcome {
    /// 动作完成，无载荷。
    Ok,
    /// 抓屏完成。
    Capture(CaptureReport),
    /// 亮度通道枚举结果（顺序不保证；主进程负责排序）。
    Displays { displays: Vec<DisplayEntry> },
    /// 任务栏会话状态。
    TaskbarSession { active: bool, explorer_pid: u32 },
    /// 动作失败。调用方按「该能力降级」处理，不重试风暴。
    Err { message: String },
}

/// 一次抓屏的结果（PNG 已落盘）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CaptureReport {
    pub width: u32,
    pub height: u32,
    /// PNG 字节数（诊断用）。
    pub bytes: u64,
}

/// 一台显示器的亮度通道（与主进程 `BrightnessMonitor` 的差集：只带硬件事实，
/// 槽位与展示名回退由主进程补）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplayEntry {
    /// 稳定写入口标识：`wmi:<InstanceName>` | `ddc:<\\.\DISPLAYn>#<序号>`。
    pub key: String,
    /// 显示器描述（可能为空，主进程按槽位回退「显示器 N」）。
    pub label: String,
    /// `"internal"`（WMI）| `"ddc"`（DDC/CI）。
    pub kind: String,
    /// 探测是否成功。
    pub supported: bool,
    /// 当前亮度 0–100。
    pub current: Option<u32>,
    /// GDI 设备名（`\\.\DISPLAY1`），主进程据此做槽位映射。
    pub gdi: String,
    /// 物理矩形（DDC/CI 枚举自带；主进程用于按矩形匹配槽位）。
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// host 主动上报的时点事件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum HostEvent {
    /// 注入开始（新一轮，含 explorer 重启后的重建）。
    TaskbarInjecting,
    /// 管道握手完成，外观可下发。
    ///
    /// `dll_hash` / `explorer_pid` 由 host 从本次会话状态带出，主进程据此写
    /// 注入元数据（升级残留提示）。`serde(default)` 兼容旧 host：缺失时为 0，
    /// 主进程跳过写入，不会写坏 metadata.json。
    TaskbarReady {
        #[serde(default)]
        dll_hash: u64,
        #[serde(default)]
        explorer_pid: u32,
    },
    /// 管道断开（DLL 崩溃 / explorer 退出 / 写失败）。host 自行重连，主进程
    /// 只需把状态投影成 Degraded。
    TaskbarDisconnected { reason: String },
    /// 注入终止失败（版本不匹配 / 被拒 / 握手超时）。终态，不自动重试。
    TaskbarFailed { reason: String },
    /// 监督器发现 host 进程退出 / 心跳判死 / 连续能力超时后发出。
    /// 由主进程构造（host 自己无法在退出后发消息），用于把「能力已消失」
    /// 投影成 UI 降级，而不是让状态条停在 Ready。
    HostDied { reason: String },
}

/* ============================ 管道与编解码 ============================ */

/// 管道名：按 host 类型与会话 nonce 隔离，避免多实例/旧会话串线。
pub fn pipe_name(kind: HostKind, nonce: &str) -> String {
    format!(r"\\.\pipe\vela-host-{}-{}", kind.slug(), nonce)
}

/// 编码一条消息为单行 UTF-8 JSON（含换行）。超限直接拒绝。
pub fn encode(message: &HostMessage) -> Result<Vec<u8>, String> {
    let mut line = serde_json::to_vec(message).map_err(|e| format!("编码 host 消息失败: {e}"))?;
    if line.len() > MAX_FRAME_BYTES {
        return Err(format!(
            "host 消息超过单帧上限: {} > {}",
            line.len(),
            MAX_FRAME_BYTES
        ));
    }
    line.push(b'\n');
    Ok(line)
}

/// 解码一行（允许尾部 CRLF）。
pub fn decode(line: &[u8]) -> Result<HostMessage, String> {
    let trimmed = trim_line(line);
    if trimmed.is_empty() {
        return Err("空 host 帧".to_string());
    }
    if trimmed.len() > MAX_FRAME_BYTES {
        return Err(format!("host 帧超过上限: {}", trimmed.len()));
    }
    serde_json::from_slice(trimmed).map_err(|e| format!("解码 host 消息失败: {e}"))
}

fn trim_line(mut line: &[u8]) -> &[u8] {
    while matches!(line.last(), Some(b'\n' | b'\r')) {
        line = &line[..line.len() - 1];
    }
    line
}

/// 增量行解码器：与 `taskbar::pipe::LineDecoder` 同型，但独立于 TAP 协议。
pub struct LineDecoder {
    buf: Vec<u8>,
}

impl LineDecoder {
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    /// 喂入一段字节，返回完整行与是否发生单帧超限。
    pub fn feed(&mut self, chunk: &[u8]) -> (Vec<String>, bool) {
        let mut lines = Vec::new();
        let mut overflow = false;
        for &byte in chunk {
            if byte == b'\n' {
                let line = std::mem::take(&mut self.buf);
                match String::from_utf8(line) {
                    Ok(text) => lines.push(text),
                    Err(_) => overflow = true,
                }
            } else {
                self.buf.push(byte);
                if self.buf.len() > MAX_FRAME_BYTES {
                    self.buf.clear();
                    overflow = true;
                }
            }
        }
        (lines, overflow)
    }

    #[cfg(test)]
    fn pending(&self) -> usize {
        self.buf.len()
    }
}

impl Default for LineDecoder {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_roundtrip() {
        let msg = HostMessage::Hello {
            protocol_version: PROTOCOL_VERSION,
            kind: HostKind::Taskbar,
            pid: 42,
            token: "secret".into(),
        };
        let bytes = encode(&msg).expect("encode");
        assert_eq!(decode(&bytes).expect("decode"), msg);
    }

    #[test]
    fn pipe_name_is_kind_and_nonce_scoped() {
        let a = pipe_name(HostKind::Display, "abc");
        let b = pipe_name(HostKind::Display, "def");
        assert_ne!(a, b);
        assert!(a.contains("display"));
        assert!(a.contains("abc"));
    }

    #[test]
    fn frame_limit_is_enforced_on_encode() {
        let msg = HostMessage::Log {
            level: "info".into(),
            message: "x".repeat(MAX_FRAME_BYTES),
        };
        assert!(encode(&msg).is_err());
    }

    #[test]
    fn decoder_splits_and_tracks_overflow() {
        let mut d = LineDecoder::new();
        let (lines, overflow) =
            d.feed(b"{\"type\":\"ping\",\"seq\":1}\n{\"type\":\"pong\",\"seq\":1}\n");
        assert!(!overflow);
        assert_eq!(lines.len(), 2);
        assert_eq!(d.pending(), 0);

        let mut d = LineDecoder::new();
        let (lines, overflow) = d.feed(&vec![b'x'; MAX_FRAME_BYTES + 1]);
        assert!(overflow);
        assert!(lines.is_empty());
        assert_eq!(d.pending(), 0);
    }

    #[test]
    fn decode_trims_crlf() {
        let msg = HostMessage::Ping { seq: 7 };
        let mut bytes = serde_json::to_vec(&msg).unwrap();
        bytes.extend_from_slice(b"\r\n");
        assert_eq!(decode(&bytes).expect("decode"), msg);
    }

    #[test]
    fn dll_hash_fixed_vector() {
        /* §3.12：跨进程不变量固定向量——两侧共用本函数后，任何「换算法 /
        换字节序」的改动都会在这里红，而不是让 host 静默拒绝加载。 */
        assert_eq!(dll_hash64(b"velatap"), 0x234c_ce3e_1e4b_8b6e);
        assert_eq!(dll_hash64(b""), 0xe3b0_c442_98fc_1c14);
    }

    #[test]
    fn call_and_reply_round_trip() {
        let msgs = [
            HostMessage::Call {
                id: 9,
                op: HostOp::Capture {
                    x: -1920,
                    y: 0,
                    width: 1920,
                    height: 1080,
                    out_path: r"C:\tmp\frame.png".into(),
                },
            },
            HostMessage::Call {
                id: 10,
                op: HostOp::SetBrightness {
                    key: r"ddc:\\.\DISPLAY1#0".into(),
                    value: 42,
                },
            },
            HostMessage::Call {
                id: 11,
                op: HostOp::TaskbarEnsure {
                    dll_path: r"C:\tmp\velatap.dll".into(),
                    dll_hash: 0x1234_5678_9abc_def0,
                },
            },
            HostMessage::Reply {
                id: 9,
                outcome: HostOutcome::Capture(CaptureReport {
                    width: 1920,
                    height: 1080,
                    bytes: 65536,
                }),
            },
            HostMessage::Reply {
                id: 10,
                outcome: HostOutcome::Err {
                    message: "DDC 不响应".into(),
                },
            },
            HostMessage::Reply {
                id: 11,
                outcome: HostOutcome::TaskbarSession {
                    active: true,
                    explorer_pid: 4242,
                },
            },
            HostMessage::Event {
                event: HostEvent::TaskbarDisconnected {
                    reason: "explorer 退出".into(),
                },
            },
            HostMessage::Event {
                event: HostEvent::HostDied {
                    reason: "进程退出".into(),
                },
            },
        ];
        for msg in &msgs {
            let bytes = encode(msg).expect("encode");
            assert_eq!(&decode(&bytes).expect("decode"), msg);
        }
    }

    #[test]
    fn display_entry_round_trips_through_displays_outcome() {
        let entry = DisplayEntry {
            key: r"ddc:\\.\DISPLAY2#0".into(),
            label: "DELL U2720Q".into(),
            kind: "ddc".into(),
            supported: true,
            current: Some(35),
            gdi: r"\\.\DISPLAY2".into(),
            x: 1920,
            y: 0,
            width: 3840,
            height: 2160,
        };
        let msg = HostMessage::Reply {
            id: 1,
            outcome: HostOutcome::Displays {
                displays: vec![entry.clone()],
            },
        };
        let bytes = encode(&msg).expect("encode");
        match decode(&bytes).expect("decode") {
            HostMessage::Reply {
                outcome: HostOutcome::Displays { displays },
                ..
            } => assert_eq!(displays, vec![entry]),
            other => panic!("unexpected {other:?}"),
        }
    }

    /// 线形冻结：tag 命名一旦上线，两侧独立编译仍须逐字节兼容。
    #[test]
    fn wire_shape_is_frozen() {
        let msg = HostMessage::Call {
            id: 3,
            op: HostOp::ListDisplays,
        };
        assert_eq!(
            serde_json::to_string(&msg).unwrap(),
            r#"{"type":"call","id":3,"op":{"op":"list_displays"}}"#
        );
        let reply = HostMessage::Reply {
            id: 3,
            outcome: HostOutcome::Err {
                message: "x".into(),
            },
        };
        assert_eq!(
            serde_json::to_string(&reply).unwrap(),
            r#"{"type":"reply","id":3,"outcome":{"outcome":"err","message":"x"}}"#
        );
        let event = HostMessage::Event {
            event: HostEvent::TaskbarReady {
                dll_hash: 0x0123_4567_89ab_cdef,
                explorer_pid: 4242,
            },
        };
        assert_eq!(
            serde_json::to_string(&event).unwrap(),
            r#"{"type":"event","event":{"event":"taskbar_ready","dll_hash":81985529216486895,"explorer_pid":4242}}"#
        );
        // 旧 host 不发字段 → 反序列化为 0（主进程据此跳过元数据写入）。
        let legacy = decode(br#"{"type":"event","event":{"event":"taskbar_ready"}}"#).unwrap();
        assert_eq!(
            legacy,
            HostMessage::Event {
                event: HostEvent::TaskbarReady {
                    dll_hash: 0,
                    explorer_pid: 0
                }
            }
        );
    }

    /// 任务栏外观消息复用 `taskbar_common` 的冻结协议：host_protocol 只做承载，
    /// 不重新定义字段（否则与 DLL 侧出现第二份真值）。
    #[test]
    fn taskbar_send_carries_frozen_tap_messages() {
        use taskbar_common::protocol::{pack_abgr, TapAccent, TapMessage};
        let msg = HostMessage::Call {
            id: 5,
            op: HostOp::TaskbarSend {
                messages: vec![
                    TapMessage::ApplyAppearance {
                        monitor: 0,
                        accent: TapAccent::Blur,
                        color_abgr: pack_abgr(1, 2, 3, 4),
                        blur_radius: 30,
                    },
                    TapMessage::SetBorderVisibility {
                        monitor: 0,
                        visible: false,
                    },
                ],
            },
        };
        let bytes = encode(&msg).expect("encode");
        assert_eq!(decode(&bytes).expect("decode"), msg);
    }
}
