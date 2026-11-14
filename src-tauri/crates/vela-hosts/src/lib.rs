//! 卫星进程公共骨架（M5 / ADR-0013）。
//!
//! host 是普通可执行文件：**不持有共享状态**，只执行主进程派来的无状态能力
//! 请求（[`HostOp`]），崩溃后被监督器重拉即可。骨架刻意保持零 Tauri 依赖。
//!
//! # 线程模型（为什么不是一个循环）
//!
//! 能力调用的耗时差三个数量级：抓屏几十毫秒，DDC/CI 可能秒级不返回，任务栏
//! 注入握手上限 35s。如果 `Call` 在收帧线程里同步执行，一次慢调用就会把
//! `Ping` 的应答堵住——主进程 6s 判死，host 会在「正在正常工作」时被拉掉。
//!
//! 因此固定三线程：
//! - **收帧线程**：只做解码与心跳应答（`Ping` → `Pong` 立即回），`Call` 转交
//!   工作线程；
//! - **工作线程**：串行执行能力调用（同一 host 的调用本就有序，串行即语义），
//!   结果写 `Reply`；
//! - **主线程**：等收帧线程结束（管道断开 / `Shutdown`）。
//!
//! 事件（[`HostEvent`]）由能力实现从任意线程经 [`HostCtx::emit`] 发出，写管
//! 道已互斥串行化，不需要额外队列。

use std::io::{BufRead, BufReader, Read, Write};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use host_protocol::{
    decode, encode, HostEvent, HostKind, HostMessage, HostOp, HostOutcome, PROTOCOL_VERSION,
};

pub mod capture;
pub mod display;
pub mod tap_pipe;
pub mod taskbar;

/// DLL 必须导出的 hook 过程签名（HOOKPROC 兼容；约定见 taskbar 模块文档）。
pub type TapHookFn = unsafe extern "system" fn(
    i32,
    windows::Win32::Foundation::WPARAM,
    windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT;

/// 启动参数（由主进程监督器传入）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostArgs {
    pub pipe: String,
    pub parent_pid: u32,
    /// 一次性握手令牌（主进程命令行传入；旧调用缺省为空）。
    pub token: String,
}

/// 解析 `--pipe <name> --parent-pid <pid> [--token <secret>]`；未知参数忽略，
/// pipe / parent-pid 缺一即失败。
pub fn parse_args(args: &[String]) -> Result<HostArgs, String> {
    let mut pipe = None;
    let mut parent_pid = None;
    let mut token = String::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--pipe" => {
                pipe = iter.next().cloned();
            }
            "--parent-pid" => {
                parent_pid = iter
                    .next()
                    .and_then(|v| v.parse::<u32>().ok())
                    .filter(|pid| *pid != 0);
            }
            "--token" => {
                token = iter.next().cloned().unwrap_or_default();
            }
            _ => {}
        }
    }
    let pipe = pipe.ok_or_else(|| "缺少 --pipe".to_string())?;
    let parent_pid = parent_pid.ok_or_else(|| "缺少或非法 --parent-pid".to_string())?;
    Ok(HostArgs {
        pipe,
        parent_pid,
        token,
    })
}

/// 能力实现。由各 host 的 `main` 提供；`handle` 在专用工作线程上串行调用，
/// 可以阻塞（注入握手、DDC/CI 都可能慢），但**不得**调用 [`HostCtx::emit`]
/// 之外的回叫，也不得自己退出进程。
pub trait HostHandler: Send + 'static {
    fn handle(&self, ctx: &HostCtx, op: HostOp) -> HostOutcome;
}

/// 能力实现可用的上下文：host 身份 + 事件出口。
#[derive(Clone)]
pub struct HostCtx {
    kind: HostKind,
    sink: Arc<dyn Fn(HostEvent) + Send + Sync>,
}

impl HostCtx {
    pub fn kind(&self) -> HostKind {
        self.kind
    }

    /// 上报时点事件。写管道已串行化，可从任意线程调用；写失败即主进程已退出，
    /// 由 `parent-watch` 兜底收尾，这里只记一行 stderr。
    pub fn emit(&self, event: HostEvent) {
        (self.sink)(event);
    }

    /// 诊断日志（主进程统一落盘）。
    pub fn log(&self, level: &str, message: &str) {
        eprintln!("{}: {message}", self.kind.label());
        let _ = level;
    }
}

/// 写端：`Mutex<File>` 串行化多个线程的整帧写入。
type Writer = Arc<Mutex<std::fs::File>>;

/// 写一帧。**只允许 I/O 线程调用**（同步管道读写不可跨线程并发，见 [`run_host`]）。
fn write_message(writer: &Writer, message: &HostMessage) -> Result<(), String> {
    let bytes = encode(message)?;
    write_bytes(writer, &bytes)
}

fn write_bytes(writer: &Writer, bytes: &[u8]) -> Result<(), String> {
    let mut guard = writer.lock().unwrap_or_else(|p| p.into_inner());
    guard
        .write_all(bytes)
        .and_then(|_| guard.flush())
        .map_err(|e| e.to_string())
}

/// 把 host 的 `log::` 输出转成 [`HostMessage::Log`] 送主进程落盘。
///
/// 为什么不直接写 stderr：安装包里的 host 用 `CREATE_NO_WINDOW` 起、stderr 是
/// null，日志等于丢掉；而 host 恰恰是最需要事后取证的部分（注入失败、DDC 超时
/// 都发生在没有 UI 的进程里）。
///
/// 为什么入队而不直接写管道：`log::` 会在任意线程被调用，而这条同步管道只能
/// 由 I/O 线程碰（见 [`run_host`] 的说明）。
struct PipeLogger {
    outbox: mpsc::Sender<HostMessage>,
}

impl log::Log for PipeLogger {
    fn enabled(&self, _metadata: &log::Metadata) -> bool {
        true
    }

    fn log(&self, record: &log::Record) {
        let level = match record.level() {
            log::Level::Error => "error",
            log::Level::Warn => "warn",
            log::Level::Info => "info",
            log::Level::Debug => "debug",
            log::Level::Trace => "debug",
        };
        // 单条日志只是诊断，不能因为超过线协议帧上限而把 host 自己写死。
        const LOG_MESSAGE_MAX: usize = 4 * 1024;
        let mut message = format!("{}", record.args());
        if message.len() > LOG_MESSAGE_MAX {
            let mut cut = LOG_MESSAGE_MAX;
            while cut > 0 && !message.is_char_boundary(cut) {
                cut -= 1;
            }
            message.truncate(cut);
            message.push_str("…[日志已截断]");
        }
        let _ = self.outbox.send(HostMessage::Log {
            level: level.to_string(),
            message,
        });
    }

    fn flush(&self) {}
}

fn install_pipe_logger(outbox: mpsc::Sender<HostMessage>) {
    // 只装一次；装不上（宿主已装）就退回 stderr，不影响功能。
    if log::set_boxed_logger(Box::new(PipeLogger { outbox })).is_err() {
        return;
    }
    log::set_max_level(log::LevelFilter::Info);
}

/// 连接主进程、握手、进入「单线程 I/O + 工作线程」循环。永不返回。
///
/// # 为什么 I/O 只有一个线程
///
/// 这条管道是**同步**（`PIPE_WAIT`，无 OVERLAPPED）字节流。同步句柄的 I/O 按
/// *文件对象*串行：一个线程阻塞在 `ReadFile` 上时，另一线程对同一管道的
/// `WriteFile` 不会并发执行——实测直接失败（`ERROR_NO_DATA` 232「管道正在被
/// 关闭」）或永久阻塞。所以「读线程 + 写线程」的朴素设计在这条管道上不成立。
///
/// 现在只有一个线程碰管道：`PeekNamedPipe` 探可读字节 → 读 → 分发；空闲时把
/// 出站队列（`Reply` / `Event` / `Log` / `Pong`）一次性写掉。轮询间隔按活动
/// 自适应：刚有收发时 1ms，静默时 12ms——稳态下每进程 80 次/秒的空转，换来
/// 的是「慢能力调用（DDC 秒级、注入 35s）不会堵住心跳应答」。
pub fn run_host(kind: HostKind, handler: Box<dyn HostHandler>) -> ! {
    let args = match parse_args(&std::env::args().skip(1).collect::<Vec<_>>()) {
        Ok(args) => args,
        Err(e) => {
            eprintln!("{}: {e}", kind.label());
            std::process::exit(2);
        }
    };
    watch_parent(args.parent_pid);

    let file = match accept_client(&args.pipe, args.parent_pid) {
        Ok(file) => file,
        Err(e) => {
            eprintln!("{}: 建立管道失败: {e}", kind.label());
            std::process::exit(2);
        }
    };
    let mut reader_file = match file.try_clone() {
        Ok(f) => f,
        Err(e) => {
            eprintln!("{}: 复制管道句柄失败: {e}", kind.label());
            std::process::exit(2);
        }
    };
    let writer: Writer = Arc::new(Mutex::new(file));

    if let Err(e) = write_message(
        &writer,
        &HostMessage::Hello {
            protocol_version: PROTOCOL_VERSION,
            kind,
            pid: std::process::id(),
            token: args.token.clone(),
        },
    ) {
        eprintln!("{}: 发送 Hello 失败: {e}", kind.label());
        std::process::exit(2);
    }
    // 握手阶段只有本线程在 I/O，直接阻塞读一行是安全的。
    let mut reader = BufReader::new(reader_file.try_clone().unwrap_or_else(|_| {
        eprintln!("{}: 复制握手读句柄失败", kind.label());
        std::process::exit(2);
    }));
    match read_one(&mut reader) {
        Ok(HostMessage::HelloAck {
            protocol_version,
            token,
        }) if protocol_version == PROTOCOL_VERSION && token == args.token => {}
        Ok(HostMessage::Error { message }) => {
            eprintln!("{}: 主进程拒绝握手: {message}", kind.label());
            std::process::exit(2);
        }
        Ok(other) => {
            eprintln!("{}: 握手收到意外消息: {other:?}", kind.label());
            std::process::exit(2);
        }
        Err(e) => {
            eprintln!("{}: 握手读取失败: {e}", kind.label());
            std::process::exit(2);
        }
    }
    drop(reader);

    // 出站队列：所有非握手帧都经这里由 I/O 线程写出。
    let (out_tx, out_rx) = mpsc::channel::<HostMessage>();
    install_pipe_logger(out_tx.clone());
    let sink_tx = out_tx.clone();
    let ctx = HostCtx {
        kind,
        sink: Arc::new(move |event: HostEvent| {
            let _ = sink_tx.send(HostMessage::Event { event });
        }),
    };

    // 工作线程：串行执行能力调用（同一 host 的调用本就有序），结果回队列。
    let (work_tx, work_rx) = mpsc::channel::<(u64, HostOp)>();
    let work_ctx = ctx.clone();
    let reply_tx = out_tx.clone();
    let worker = std::thread::Builder::new()
        .name(format!("{}-work", kind.label()))
        .spawn(move || {
            while let Ok((id, op)) = work_rx.recv() {
                let outcome = handler.handle(&work_ctx, op);
                if reply_tx.send(HostMessage::Reply { id, outcome }).is_err() {
                    return; // I/O 线程已退出
                }
            }
        });
    if let Err(e) = worker {
        eprintln!("{}: 启动工作线程失败: {e}", kind.label());
        std::process::exit(2);
    }

    let mut decoder = host_protocol::LineDecoder::new();
    let mut chunk = [0u8; 8192];
    loop {
        // 1. 写出全部待发帧（Reply / Event / Log / Pong / ShuttingDown）。
        let mut wrote = false;
        while let Ok(message) = out_rx.try_recv() {
            // 编码失败 = 单帧超限：丢掉这一帧，不能连日志带 host 一起退出。
            // 写失败才是管道真的断了（下一轮 peek 会发现 EOF）。
            let bytes = match encode(&message) {
                Ok(bytes) => bytes,
                Err(e) => {
                    eprintln!("{}: 丢弃超限帧（{e}）", kind.label());
                    wrote = true;
                    continue;
                }
            };
            if let Err(e) = write_bytes(&writer, &bytes) {
                eprintln!("{}: 写入失败，退出: {e}", kind.label());
                std::process::exit(0);
            }
            wrote = true;
        }

        // 2. 探可读字节；没有就短睡，避免空转。
        let available = match peek_available(&reader_file) {
            Ok(n) => n,
            Err(e) => {
                eprintln!("{}: 管道断开: {e}", kind.label());
                break;
            }
        };
        if available == 0 {
            std::thread::sleep(if wrote {
                Duration::from_millis(1)
            } else {
                Duration::from_millis(12)
            });
            continue;
        }

        // 3. 读现有字节并逐行解码（一次可能拿到多帧）。
        let want = (available as usize).min(chunk.len());
        let n = match std::io::Read::read(&mut reader_file, &mut chunk[..want]) {
            Ok(0) => {
                eprintln!("{}: 管道 EOF", kind.label());
                break;
            }
            Ok(n) => n,
            Err(e) => {
                eprintln!("{}: 读取失败: {e}", kind.label());
                break;
            }
        };
        let (lines, overflow) = decoder.feed(&chunk[..n]);
        if overflow {
            eprintln!("{}: 单帧超限，按协议破坏断开", kind.label());
            break;
        }
        for line in lines {
            let message = match decode(line.as_bytes()) {
                Ok(message) => message,
                Err(e) => {
                    eprintln!("{}: 解码失败: {e}", kind.label());
                    std::process::exit(0);
                }
            };
            match message {
                HostMessage::Ping { seq } => {
                    let _ = out_tx.send(HostMessage::Pong { seq });
                }
                HostMessage::Call { id, op } => {
                    if work_tx.send((id, op)).is_err() {
                        eprintln!("{}: 工作线程已退出，丢弃调用 {id}", kind.label());
                        std::process::exit(0);
                    }
                }
                HostMessage::Shutdown => {
                    let _ = write_message(
                        &writer,
                        &HostMessage::ShuttingDown {
                            reason: "supervisor shutdown".to_string(),
                        },
                    );
                    std::process::exit(0);
                }
                HostMessage::HelloAck { .. }
                | HostMessage::Pong { .. }
                | HostMessage::Log { .. }
                | HostMessage::Error { .. }
                | HostMessage::Hello { .. }
                | HostMessage::ShuttingDown { .. }
                | HostMessage::Reply { .. }
                | HostMessage::Event { .. } => {
                    // 稳态下主进程不应发送这些；忽略并继续。
                }
            }
        }
    }
    std::process::exit(0);
}

/// 管道里当前可读的字节数；对端关闭时报错（由调用方当 EOF 处理）。
#[cfg(windows)]
fn peek_available(file: &std::fs::File) -> Result<u32, String> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Pipes::PeekNamedPipe;

    let handle = HANDLE(file.as_raw_handle() as _);
    let mut available = 0u32;
    // SAFETY: 只读查询；缓冲区参数为 None，只取「可读字节数」。
    unsafe {
        PeekNamedPipe(handle, None, 0, None, Some(&mut available), None)
            .map_err(|e| format!("PeekNamedPipe: {e}"))?;
    }
    Ok(available)
}

#[cfg(not(windows))]
fn peek_available(_file: &std::fs::File) -> Result<u32, String> {
    Err("卫星 host 仅支持 Windows".to_string())
}

/// host 侧是命名管道服务端：先建唯一实例，再等主进程连接。
///
/// 主进程是客户端（用 `OpenOptions` 打开），因此主 crate 不需要额外的
/// `Win32_System_Pipes` feature；管道名带 nonce，且同一 host 只接受一个连接。
#[cfg(windows)]
fn accept_client(pipe: &str, parent_pid: u32) -> Result<std::fs::File, String> {
    use std::os::windows::io::FromRawHandle;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_PIPE_CONNECTED};
    use windows::Win32::Storage::FileSystem::{
        FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
        NAMED_PIPE_MODE, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };

    let wide: Vec<u16> = pipe.encode_utf16().chain(std::iter::once(0)).collect();
    // P0-1：FIRST_PIPE_INSTANCE 防同用户进程抢注；REJECT_REMOTE_CLIENTS 把
    // 攻击面收回到本机。默认 DACL 本身已按创建者令牌限制，且真正阻止
    // 「同用户进程冒充主进程」的是下面的客户端 PID 校验。
    let open_mode =
        FILE_FLAGS_AND_ATTRIBUTES(PIPE_ACCESS_DUPLEX.0 | FILE_FLAG_FIRST_PIPE_INSTANCE.0);
    let pipe_mode = NAMED_PIPE_MODE(
        PIPE_TYPE_BYTE.0 | PIPE_READMODE_BYTE.0 | PIPE_WAIT.0 | PIPE_REJECT_REMOTE_CLIENTS.0,
    );
    // SAFETY: 名称以 NUL 结尾的 UTF-16 在调用期间存活；无安全属性。
    let handle = unsafe {
        CreateNamedPipeW(
            PCWSTR(wide.as_ptr()),
            open_mode,
            pipe_mode,
            1,
            64 * 1024,
            64 * 1024,
            0,
            None,
        )
    };
    if handle.is_invalid() {
        return Err(format!(
            "CreateNamedPipeW({pipe}) failed: {}",
            // SAFETY: GetLastError 无参数、线程局部。
            unsafe { GetLastError().0 }
        ));
    }
    // 同 TAP 管道 T-6：连接方必须是启动本 host 的主进程。不符就断开并继续
    // 等下一个连接（主进程在 connect_pipe 里每 50ms 重试，不会被误伤）。
    loop {
        // SAFETY: handle 归本次调用所有；连接成功后转交 File。
        if let Err(e) = unsafe { ConnectNamedPipe(handle, None) } {
            // ERROR_PIPE_CONNECTED = 客户端在 ConnectNamedPipe 前已连上，属成功。
            // SAFETY: 同上。
            let code = unsafe { GetLastError().0 };
            if code != ERROR_PIPE_CONNECTED.0 {
                // SAFETY: 失败路径关闭本句柄，避免泄漏。
                unsafe {
                    let _ = CloseHandle(handle);
                }
                return Err(format!("ConnectNamedPipe failed: {e} (code {code})"));
            }
        }
        let mut client_pid = 0u32;
        // SAFETY: handle 处于已连接态；出参指针有效。
        let ok = unsafe { GetNamedPipeClientProcessId(handle, &mut client_pid) };
        if ok.is_ok() && client_pid == parent_pid {
            // SAFETY: handle 是有效的管道句柄，所有权移交给 File。
            return Ok(unsafe { std::fs::File::from_raw_handle(handle.0 as _) });
        }
        eprintln!(
            "host: 拒绝监督管道客户端（pid={client_pid}，期望父进程 {parent_pid}），断开后继续等待"
        );
        // SAFETY: 本实例对当前客户端独占；断开后实例可复用。
        unsafe {
            let _ = DisconnectNamedPipe(handle);
        }
    }
}

#[cfg(not(windows))]
fn accept_client(_pipe: &str) -> Result<std::fs::File, String> {
    Err("卫星 host 仅支持 Windows".to_string())
}

fn read_one(reader: &mut BufReader<std::fs::File>) -> Result<HostMessage, String> {
    // P2-11：握手行必须有上限，不能让抢连方用无限长行撑爆 host 内存。
    let mut line = String::new();
    let limit = (host_protocol::MAX_FRAME_BYTES + 2) as u64;
    let n = reader
        .take(limit)
        .read_line(&mut line)
        .map_err(|e| format!("读取管道失败: {e}"))?;
    if n == 0 {
        return Err("管道 EOF".to_string());
    }
    if line.len() > host_protocol::MAX_FRAME_BYTES {
        return Err("握手帧超过单帧上限".to_string());
    }
    decode(line.as_bytes())
}

/// 父进程退出即自退：host 不成为孤儿。主进程正常关闭时也会发 Shutdown。
fn watch_parent(parent_pid: u32) {
    #[cfg(windows)]
    {
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(1000));
            if !parent_alive(parent_pid) {
                std::process::exit(0);
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = parent_pid;
    }
}

#[cfg(windows)]
fn parent_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };

    // SAFETY: 只查询指定 PID 的同步状态；句柄随即关闭。
    unsafe {
        match OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            Ok(handle) => {
                let wait = WaitForSingleObject(handle, 0);
                let _ = CloseHandle(handle);
                wait != WAIT_OBJECT_0
            }
            Err(_) => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parse_requires_pipe_and_parent() {
        assert!(parse_args(&args(&["--pipe", "p"])).is_err());
        assert!(parse_args(&args(&["--parent-pid", "42"])).is_err());
        assert!(parse_args(&args(&["--pipe", "p", "--parent-pid", "0"])).is_err());
    }

    #[test]
    fn parse_accepts_pair_in_any_order() {
        let a = parse_args(&args(&["--parent-pid", "42", "--pipe", "p"])).expect("args");
        let b = parse_args(&args(&["--pipe", "p", "--parent-pid", "42"])).expect("args");
        assert_eq!(a, b);
        assert_eq!(a.pipe, "p");
        assert_eq!(a.parent_pid, 42);
    }

    #[test]
    fn parse_reads_handshake_token() {
        let a = parse_args(&args(&[
            "--pipe",
            "p",
            "--parent-pid",
            "7",
            "--token",
            "s3cret",
        ]))
        .expect("args");
        assert_eq!(a.token, "s3cret");
        // 缺省 token 为空（旧调用/单测），主进程仍会传非空值。
        let b = parse_args(&args(&["--pipe", "p", "--parent-pid", "7"])).expect("args");
        assert!(b.token.is_empty());
    }

    #[test]
    fn parse_ignores_unknown_flags() {
        let a = parse_args(&args(&[
            "--unknown",
            "x",
            "--pipe",
            "p",
            "--parent-pid",
            "7",
        ]))
        .expect("args");
        assert_eq!(a.parent_pid, 7);
    }
}
