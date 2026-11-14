//! taskbar-host 能力面：注入、管道会话、恢复（M5.4 / ADR-0013）。
//!
//! 这段代码原来在主进程 `taskbar/injector.rs` 里。下沉的判据是 ADR-0013 的
//! 「越界」一类：注入会让本进程的地址空间伸进 explorer，`velatap.dll` 的
//! 钩子过程、XAML 树遍历、DWM 画刷写入都在另一个进程的上下文里执行。崩在
//! 那里不该连带状态权威与全部窗口。
//!
//! # 边界（为什么不是整段搬迁）
//!
//! 主进程保留**决策面**：配置权威、每屏状态求值、外观消息构造、每屏去重、
//! 预览会话、explorer 崩溃循环的判定与状态文案。host 只负责**会话执行面**：
//! 定位并加载 DLL、建管道、装钩子、握手、心跳判死、断连重连、拆除恢复。
//!
//! 这条线是按「需要跳进 explorer 地址空间」划的，不是按文件划的：
//! 窗口类的只读查询（`FindWindowW` / `GetWindowThreadProcessId` /
//! 模块枚举）留在主进程没有隔离收益，而外观怎么算更与 explorer 无关。
//!
//! # 一个副作用值得单独写下来
//!
//! DLL 侧用 `GetNamedPipeServerProcessId` 记住**建管道那个进程**并在其退出时
//! 自动恢复全部任务栏。管道服务端从主进程搬到 host 后，这条恢复线自动跟到
//! host：强杀 taskbar-host → explorer 立刻回到系统默认外观，而主进程只看到
//! 一条 `TaskbarDisconnected` 事件并把状态投影成降级。这正是 M5 退出准则要
//! 的行为，且不需要额外代码。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use host_protocol::{dll_hash64, HostEvent, HostOutcome};
use taskbar_common::protocol::{self, TapMessage};

use crate::tap_pipe::{Pipe, PipeListener};
use crate::{HostCtx, HostHandler};

/// 注入后等管道握手（连接 + Hello/Ready）的整体超时（标杆 api.cpp 35s）。
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(35);
/// 心跳间隔（§5.2：5s Ping）。
pub const PING_INTERVAL: Duration = Duration::from_secs(5);
/// Pong 过期阈值：两个心跳周期无应答判死（12s）。
pub const PONG_STALE_MS: u64 = 12_000;
/// 断连后重连尝试的间隔（连接尝试本身另有超时）。
pub const RECONNECT_RETRY: Duration = Duration::from_secs(2);
/// 会话寿命短于此值即算「抖动」：握手成功却立刻被对端断开。
pub const FLAP_WINDOW_MS: u64 = 2_000;
/// 连续抖动次数上限：到达即转终态。
pub const FLAP_LIMIT: u32 = 3;
/// 抖动终态文案（与主进程「重启资源管理器」口径一致）。
pub const FLAPPING_HINT: &str = host_protocol::TASKBAR_FLAPPING_REASON;

/// 一次就绪会话的寿命是否短到算抖动（纯函数，单测覆盖）。
///
/// 判据是「就绪 → 断开」的实际时长，不是断开次数：写失败与读线程断开两路
/// 会为同一次断连各报一次，按次数算会把一次故障记成两次。
pub fn is_flap(ready_at: u64, now: u64) -> bool {
    // ready_at=0 = 从未就绪：注入还没跑完就断连，不是「就绪后抖动」。
    ready_at != 0 && now.saturating_sub(ready_at) < FLAP_WINDOW_MS
}

/// DLL 必须导出的 hook 过程名（按序探测）。
pub const HOOK_EXPORT_NAME: &str = "VelaTapHookProc";
pub const HOOK_EXPORT_FALLBACK: &str = "CallWndProc";
pub const HOOK_EXPORT_FALLBACK2: &str = "velatap_hook_proc";

/// 旧版本 DLL 仍驻留 explorer 时的统一文案（与主进程启动提示同文）。
pub const STALE_RESIDENT_HINT: &str =
    "检测到旧版本的任务栏 DLL 仍在资源管理器中，建议重启资源管理器以完成升级";

/// 注入标记事件名（Local\ 命名空间 = 当前会话；存在即「本次为注入加载」）。
pub fn marker_event_name(explorer_pid: u32) -> String {
    format!(r"Local\velatap-inject-{explorer_pid}")
}

/// 单调毫秒（自 host 进程锚点）：心跳判死 / 复核窗口计时用。
fn mono_ms() -> u64 {
    static ANCHOR: OnceLock<Instant> = OnceLock::new();
    ANCHOR.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// 宿主 OS 是否 ARM64 原生：x64-only DLL 对 ARM64 explorer 的定向预检。
fn host_is_arm64() -> bool {
    #[cfg(windows)]
    {
        use windows::Win32::System::SystemInformation::{
            GetNativeSystemInfo, PROCESSOR_ARCHITECTURE_ARM64, SYSTEM_INFO,
        };
        let mut info = SYSTEM_INFO::default();
        // SAFETY: 只写本栈帧结构体，无共享属性；GetNativeSystemInfo 全量初始化。
        unsafe { GetNativeSystemInfo(&mut info) };
        // SAFETY: union 读前已由 GetNativeSystemInfo 完整写入。
        let arch = unsafe { info.Anonymous.Anonymous.wProcessorArchitecture };
        arch == PROCESSOR_ARCHITECTURE_ARM64
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 引擎状态。锁内只做赋值与取句柄，任何 Win32/IO 调用都在锁外。
struct State {
    /// 注入代际：拆除/重建时递增，worker 与心跳据此判 stale。
    generation: u64,
    /// 会话在飞（注入中或已就绪）。
    active: bool,
    /// 管道已握手（外观可下发）。
    ready: bool,
    /// 本次会话就绪时刻（`mono_ms`，0 = 从未就绪）：断连时算寿命判抖动。
    ready_at: u64,
    /// 连续「就绪后立即断开」次数（寿命 ≥ [`FLAP_WINDOW_MS`] 的断连清零）。
    flaps: u32,
    explorer_pid: u32,
    pipe: Option<Pipe>,
    last_pong: Arc<AtomicU64>,
    ping_epoch: u64,
    #[cfg(windows)]
    hook: Option<windows::Win32::UI::WindowsAndMessaging::HHOOK>,
    #[cfg(windows)]
    marker: Option<windows::Win32::Foundation::HANDLE>,
    #[cfg(windows)]
    dll: Option<windows::Win32::Foundation::HMODULE>,
    /// 本次会话用的 DLL 路径与内容哈希（重连时复用）。
    dll_path: Option<PathBuf>,
    dll_hash: u64,
}

impl State {
    fn new() -> Self {
        Self {
            generation: 0,
            active: false,
            ready: false,
            ready_at: 0,
            flaps: 0,
            explorer_pid: 0,
            pipe: None,
            last_pong: Arc::new(AtomicU64::new(mono_ms())),
            ping_epoch: 0,
            #[cfg(windows)]
            hook: None,
            #[cfg(windows)]
            marker: None,
            #[cfg(windows)]
            dll: None,
            dll_path: None,
            dll_hash: 0,
        }
    }
}

// SAFETY: 裸句柄（钩子/事件/模块）只在锁内取值、锁外按独占语义清理
// （卸钩 → 关事件 → 卸库），跨线程无别名使用。
unsafe impl Send for State {}
unsafe impl Sync for State {}

struct Inner {
    state: Mutex<State>,
    /// 事件出口：由第一次 `handle` 注入（`run_host` 在建好管道后才构造 ctx）。
    ctx: OnceLock<HostCtx>,
    /// 重连线程闸：写失败与读线程断开都会触发 `handle_disconnect`，两个线程
    /// 抢同一个管道名只会互相顶掉（`FILE_FLAG_FIRST_PIPE_INSTANCE`）。
    reconnecting: std::sync::atomic::AtomicBool,
}

/// 重连退出即释放闸门（含 panic 展开路径）。
struct ReconnectGate(Arc<Inner>);

impl Drop for ReconnectGate {
    fn drop(&mut self) {
        self.0.reconnecting.store(false, Ordering::SeqCst);
    }
}

/// 就绪事件带上本次会话的 DLL 哈希与 explorer PID（主进程写注入元数据用）。
fn emit_ready(inner: &Arc<Inner>) {
    let (dll_hash, explorer_pid) = inner.with(|s| (s.dll_hash, s.explorer_pid));
    inner.emit(HostEvent::TaskbarReady {
        dll_hash,
        explorer_pid,
    });
}

impl Inner {
    fn with<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut guard)
    }

    fn ctx(&self) -> Option<&HostCtx> {
        self.ctx.get()
    }

    fn emit(&self, event: HostEvent) {
        if let Some(ctx) = self.ctx() {
            ctx.emit(event);
        }
    }

    /// 当前代是否仍有效（worker / 心跳 / 重连的 stale 判定）。
    fn generation_alive(&self, gen: u64) -> bool {
        self.with(|s| s.active && s.generation == gen)
    }
}

/// taskbar-host 的能力实现。
pub struct TaskbarHost {
    inner: Arc<Inner>,
}

impl TaskbarHost {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Inner {
                state: Mutex::new(State::new()),
                ctx: OnceLock::new(),
                reconnecting: std::sync::atomic::AtomicBool::new(false),
            }),
        }
    }

    /// 确保注入已启动（幂等）。已在跑且哈希一致直接返回；哈希变化（应用
    /// 升级 DLL）先完整拆除再重新注入。
    fn ensure(&self, dll_path: String, expected_hash: u64) -> Result<(), String> {
        let path = PathBuf::from(&dll_path);
        if !path.is_file() {
            return Err(format!("找不到 velatap.dll（{dll_path}）"));
        }
        let bytes = std::fs::read(&path).map_err(|e| format!("读取 velatap.dll 失败: {e}"))?;
        let hash = dll_hash64(&bytes);
        // D-6：主进程解包到本进程 LoadLibrary 之间存在替换窗口（%TEMP% 用户可写）。
        // 主进程传来的哈希是承诺，加载前复核不通过即中止本次注入。
        if hash != expected_hash {
            return Err(format!(
                "velatap.dll 加载前哈希复核不符（{dll_path}，期望 {expected_hash:016x} 实得 {hash:016x}），疑似被替换，已拒绝注入"
            ));
        }

        // P1-8：幂等分支必须比较哈希。应用升级 DLL 后重新 apply 会带新哈希；
        // 旧实现直接在 active 时返回，用户以为升级生效，实际仍用旧 DLL。
        let (active, active_hash) = self.inner.with(|s| (s.active, s.dll_hash));
        if active && active_hash == hash {
            return Ok(());
        }
        if active {
            // 版本变了：先完整拆除（RestoreAll → 卸钩 → 关事件 → 卸库），
            // 再按新 DLL 重新注入。
            log::info!("taskbar-host: DLL 哈希变化，拆除旧会话后重新注入");
            self.teardown();
        } else {
            // 终态残留的句柄先清掉，避免被下一轮覆盖。
            cleanup_artifacts(&self.inner);
        }
        let (spawn, gen) = self.inner.with(|s| {
            s.active = true;
            s.generation += 1;
            s.flaps = 0; // 新一次尝试重新记账（上一轮可能是在终态停下的）
            s.dll_path = Some(path.clone());
            s.dll_hash = hash;
            (true, s.generation)
        });
        if !spawn {
            return Ok(());
        }
        self.inner.emit(HostEvent::TaskbarInjecting);
        let inner = Arc::clone(&self.inner);
        let spawned = std::thread::Builder::new()
            .name("vela-host-inject".to_string())
            .spawn(move || run_injection(inner, gen, path, hash));
        if let Err(e) = spawned {
            self.inner.with(|s| {
                if s.generation == gen {
                    s.active = false;
                }
            });
            return Err(format!("启动注入线程失败: {e}"));
        }
        Ok(())
    }

    /// 按序写入外观消息（每屏一组，monitor 已在消息里）。写失败即会话拆除，
    /// 由断连路径接管——这里把错误交回主进程，让 `apply_config` 不存底。
    fn send(&self, messages: Vec<TapMessage>) -> Result<(), String> {
        let pipe = self.inner.with(|s| s.pipe.clone());
        let Some(pipe) = pipe else {
            return Err("任务栏 DLL 会话未就绪".to_string());
        };
        for message in &messages {
            if let Err(e) = pipe.send(message) {
                // 写失败：拆除会话并进入重连（DLL 侧按协议断连即恢复默认）。
                handle_disconnect(
                    Arc::clone(&self.inner),
                    self.current_generation(),
                    e.clone(),
                );
                return Err(e);
            }
        }
        Ok(())
    }

    fn current_generation(&self) -> u64 {
        self.inner.with(|s| s.generation)
    }

    /// 拆除当前会话：RestoreAll → 卸钩 → 关标记事件 → 卸库。幂等。
    fn teardown(&self) {
        let (pipe, hook, marker, dll) = self.inner.with(|s| {
            s.active = false;
            s.ready = false;
            s.ready_at = 0;
            s.flaps = 0; // 用户主动重配后重新记账，不带着上一轮的抖动计数转终态
            s.generation += 1; // 所有 worker / 心跳 / 重连判 stale
            (
                s.pipe.take(),
                std::mem::take(&mut s.hook),
                std::mem::take(&mut s.marker),
                std::mem::take(&mut s.dll),
            )
        });
        if let Some(pipe) = pipe {
            // best-effort：DLL 收到即恢复原 Fill；失败（断连）时它本就处于
            // 「断连即恢复默认」状态。
            if let Err(e) = pipe.send(&TapMessage::RestoreAll) {
                log::info!("taskbar-host: restore_all 下发失败（{e}；DLL 侧断连自愈兜底）");
            }
            pipe.shutdown();
        }
        #[cfg(windows)]
        {
            // SAFETY: 句柄均由本引擎创建/安装，取走即独占。
            unsafe {
                use windows::Win32::Foundation::{CloseHandle, FreeLibrary};
                use windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx;
                if let Some(hook) = hook {
                    let _ = UnhookWindowsHookEx(hook);
                }
                if let Some(event) = marker {
                    let _ = CloseHandle(event);
                }
                if let Some(dll) = dll {
                    // 卸钩之后释放库引用安全（钩子已不存在）。
                    let _ = FreeLibrary(dll);
                }
            }
        }
        #[cfg(not(windows))]
        {
            let _ = (hook, marker, dll);
        }
        // 不在这里发事件：拆除是主进程下的指令，它已经把状态投影成 Idle；
        // 再补一条 Failed 会让状态条把「用户关掉开关」显示成故障。
    }
}

impl Default for TaskbarHost {
    fn default() -> Self {
        Self::new()
    }
}

impl HostHandler for TaskbarHost {
    fn handle(&self, ctx: &HostCtx, op: host_protocol::HostOp) -> HostOutcome {
        use host_protocol::HostOp;
        let _ = self.inner.ctx.set(ctx.clone());
        match op {
            HostOp::TaskbarEnsure { dll_path, dll_hash } => match self.ensure(dll_path, dll_hash) {
                Ok(()) => HostOutcome::Ok,
                Err(message) => HostOutcome::Err { message },
            },
            HostOp::TaskbarSend { messages } => match self.send(messages) {
                Ok(()) => HostOutcome::Ok,
                Err(message) => HostOutcome::Err { message },
            },
            HostOp::TaskbarTeardown => {
                self.teardown();
                HostOutcome::Ok
            }
            HostOp::TaskbarRestartExplorer => match restart_explorer() {
                Ok(()) => HostOutcome::Ok,
                Err(message) => HostOutcome::Err { message },
            },
            HostOp::TaskbarSession => {
                let (active, explorer_pid) = self.inner.with(|s| (s.ready, s.explorer_pid));
                HostOutcome::TaskbarSession {
                    active,
                    explorer_pid,
                }
            }
            other => HostOutcome::Err {
                message: format!("capture/display 能力不属于 taskbar-host: {other:?}"),
            },
        }
    }
}

/* ============================ 注入线程 ============================ */

fn run_injection(inner: Arc<Inner>, gen: u64, dll_path: PathBuf, hash: u64) {
    match inject_once(&inner, gen, &dll_path, hash) {
        Ok(()) => {}
        Err(reason) => {
            let stale = !inner.generation_alive(gen);
            inner.with(|s| {
                if s.generation == gen {
                    s.active = false; // 终态：不自动重试（R1）。
                    s.ready = false;
                }
            });
            if !stale {
                log::info!("taskbar-host: 注入失败: {reason}");
                inner.emit(HostEvent::TaskbarFailed { reason });
            }
        }
    }
}

/// 一次完整注入。失败时自清理（[`InjectGuard`] Drop），成功时句柄移交 State。
fn inject_once(inner: &Arc<Inner>, gen: u64, dll: &Path, hash: u64) -> Result<(), String> {
    if host_is_arm64() {
        return Err(
            "此设备为 ARM64 Windows：任务栏外观自定义需要 ARM64 版组件，当前仅交付 x64".to_string(),
        );
    }

    #[cfg(not(windows))]
    {
        let _ = (inner, gen, dll, hash);
        return Err("任务栏注入仅支持 Windows".to_string());
    }

    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{HINSTANCE, LPARAM, WPARAM};
        use windows::Win32::System::LibraryLoader::LoadLibraryW;
        use windows::Win32::System::Threading::CreateEventW;
        use windows::Win32::UI::WindowsAndMessaging::{
            SendMessageTimeoutW, SetWindowsHookExW, SEND_MESSAGE_TIMEOUT_FLAGS, WH_CALLWNDPROC,
        };

        // 1. 任务栏窗口 → explorer pid/tid。
        let (tray, pid, tid) = find_tray()?;
        if !inner.generation_alive(gen) {
            return Ok(()); // 期间被拆除：静默退出。
        }

        // 2. 驻留检查：同一 explorer 会话内不允许二次注入。DLL 被 XAML
        //    Diagnostics pin 住永不卸载，且崩溃后其管道线程仍在无限重连——
        //    同版本副本直接建管道「唤醒」即可；不同版本若再注入会出现两套
        //    XAML 回调同时操作同一批 BackgroundFill（已知崩溃结构）。
        // P3-6：模块快照失败不能当作「未驻留」——那会导致二次注入（同一
        // explorer 内两套 XAML 回调）。查不到就保守拒绝，让用户重启 explorer。
        let resident = resident_velatap_path()
            .map_err(|e| format!("无法确认任务栏 DLL 是否已驻留（{e}），请重启资源管理器后再试"))?;
        if let Some(resident) = resident {
            let same = std::fs::read(&resident)
                .map(|b| dll_hash64(&b) == hash)
                .unwrap_or_else(|_| {
                    // 读不到（目录被清理）→ 退而比解包目录名（目录名即哈希）。
                    resident
                        .parent()
                        .and_then(|d| d.file_name())
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.eq_ignore_ascii_case(&format!("{hash:016x}")))
                });
            if same {
                log::warn!(
                    "taskbar-host: explorer 已驻留同版本 velatap.dll（{}），唤醒既有副本",
                    resident.display()
                );
                return wake_resident(inner, gen, pid);
            }
            return Err(STALE_RESIDENT_HINT.to_string());
        }

        // 3. 加载 DLL 取 hook 导出——必须先于标记事件：本副本看不到事件而
        //    保持静默，只有 explorer 侧的拷贝会初始化。
        let wide = windows::core::HSTRING::from(dll.as_os_str());
        // SAFETY: 本进程内加载；句柄由 InjectGuard 接管。
        let hmod = unsafe {
            LoadLibraryW(&wide)
                .map_err(|e| format!("加载 velatap.dll 失败（位数不符或文件损坏）: {e}"))?
        };
        let mut guard = InjectGuard {
            hmod: Some(hmod),
            marker: None,
            hook: None,
        };
        let proc = hook_proc(hmod).ok_or_else(|| {
            format!("velatap.dll 缺少 {HOOK_EXPORT_NAME} 导出（DLL 与注入器不配套）")
        })?;
        if !inner.generation_alive(gen) {
            return Ok(());
        }

        // 4. 管道实例先于注入建好（无竞态）。T-6：把注入目标 explorer 的 pid
        //    交给 Listener——wait_client 据此校验连接方身份，拒绝同用户恶意
        //    进程抢连冒充 DLL。
        let listener = PipeListener::create(&protocol::pipe_name(pid), pid)?;

        // 5. 命名标记事件（DLL DllMain 检测存在才初始化）。
        let marker_name = windows::core::HSTRING::from(marker_event_name(pid));
        // SAFETY: 命名事件仅存在性语义（auto-reset）。
        let marker = unsafe { CreateEventW(None, false, false, &marker_name) }
            .map_err(|e| format!("创建注入标记事件失败: {e}"))?;
        guard.marker = Some(marker);

        // 6. 线程级钩子 → explorer 加载同一 DLL。
        // SAFETY: proc/hmod 同源；tid 来自任务栏窗口。
        let hook =
            unsafe { SetWindowsHookExW(WH_CALLWNDPROC, Some(proc), Some(HINSTANCE(hmod.0)), tid) }
                .map_err(|e| format!("SetWindowsHookEx 失败（{e}）——可能被安全软件拦截"))?;
        guard.hook = Some(hook);

        // 7. 触发加载：WH_CALLWNDPROC 只对**发送**消息生效（PostMessage 无效）；
        //    WM_NULL + 2s 超时防 explorer 挂死；失败不致命——explorer 的环境
        //    消息流量也会触发钩子。
        // SAFETY: 空消息只读语义。
        let _ = unsafe {
            SendMessageTimeoutW(
                tray,
                0, // WM_NULL
                WPARAM(0),
                LPARAM(0),
                SEND_MESSAGE_TIMEOUT_FLAGS(2), // SMTO_ABORTIFHUNG
                2000,
                None,
            )
        };

        // 8. 等管道连接 + 握手（整体 35s）。
        let started = Instant::now();
        let remain = |start: Instant| {
            HANDSHAKE_TIMEOUT
                .saturating_sub(start.elapsed())
                .max(Duration::from_millis(1))
        };
        let session = listener
            .wait_client(remain(started))
            .map_err(|e| format!("等待 DLL 连接管道失败: {e}"))?;
        let pipe = Pipe::from_session(session);
        pipe.handshake(remain(started)).map_err(|e| e.to_string())?;
        if !inner.generation_alive(gen) {
            pipe.shutdown();
            return Ok(());
        }

        // 9. 成功：句柄入库（锁内复核代际，避免停在注入途中被拆除后留下孤儿）。
        let mut stale = false;
        let last_pong = Arc::new(AtomicU64::new(mono_ms()));
        inner.with(|s| {
            if !(s.active && s.generation == gen) {
                stale = true;
                return;
            }
            s.pipe = Some(pipe.clone());
            s.ready = true;
            s.ready_at = mono_ms();
            s.explorer_pid = pid;
            s.last_pong = Arc::clone(&last_pong);
            s.hook = guard.hook.take();
            s.marker = guard.marker.take();
            s.dll = guard.hmod.take();
        });
        if stale {
            pipe.shutdown();
            log::info!("taskbar-host: 注入完成时会话已被拆除，丢弃产物");
            return Ok(());
        }
        attach_reader(Arc::clone(inner), gen, &pipe, last_pong.clone());
        spawn_ping_thread(Arc::clone(inner), gen, pipe.clone(), last_pong);
        emit_ready(inner);
        log::info!("taskbar-host: 注入成功（explorer pid={pid}，dll 哈希 {hash:016x}）");
        Ok(())
    }
}

/// 唤醒 explorer 内已驻留的同版本副本：只建管道等它连上，不加载 DLL、
/// 不挂钩子、不建标记事件，因此无拆除产物。
fn wake_resident(inner: &Arc<Inner>, gen: u64, pid: u32) -> Result<(), String> {
    let listener = PipeListener::create(&protocol::pipe_name(pid), pid)?;
    let started = Instant::now();
    let remain = |start: Instant| {
        HANDSHAKE_TIMEOUT
            .saturating_sub(start.elapsed())
            .max(Duration::from_millis(1))
    };
    let session = listener
        .wait_client(remain(started))
        .map_err(|e| format!("已驻留的任务栏 DLL 未重新连接（{e}），请重启资源管理器后再试"))?;
    let pipe = Pipe::from_session(session);
    pipe.handshake(remain(started))
        .map_err(|e| format!("与已驻留的任务栏 DLL 握手失败（{e}），请重启资源管理器后再试"))?;
    if !inner.generation_alive(gen) {
        pipe.shutdown();
        return Ok(());
    }
    let mut stale = false;
    let last_pong = Arc::new(AtomicU64::new(mono_ms()));
    // P1-8：唤醒驻留副本前先清掉上一轮终态残留的句柄（不能直接置 None）。
    cleanup_artifacts(inner);
    inner.with(|s| {
        if !(s.active && s.generation == gen) {
            stale = true;
            return;
        }
        s.pipe = Some(pipe.clone());
        s.ready = true;
        s.ready_at = mono_ms();
        s.explorer_pid = pid;
        s.last_pong = Arc::clone(&last_pong);
    });
    if stale {
        pipe.shutdown();
        log::info!("taskbar-host: 唤醒完成时会话已被拆除，丢弃会话");
        return Ok(());
    }
    attach_reader(Arc::clone(inner), gen, &pipe, last_pong.clone());
    spawn_ping_thread(Arc::clone(inner), gen, pipe.clone(), last_pong);
    emit_ready(inner);
    log::info!("taskbar-host: 已唤醒驻留副本（explorer pid={pid}）");
    Ok(())
}

/// 注入期产物的自清理：Drop 时按「卸钩 → 关事件 → 卸库」顺序收尾。
struct InjectGuard {
    #[cfg(windows)]
    hmod: Option<windows::Win32::Foundation::HMODULE>,
    #[cfg(windows)]
    marker: Option<windows::Win32::Foundation::HANDLE>,
    #[cfg(windows)]
    hook: Option<windows::Win32::UI::WindowsAndMessaging::HHOOK>,
    #[cfg(not(windows))]
    #[allow(dead_code)]
    hmod: Option<()>,
    #[cfg(not(windows))]
    #[allow(dead_code)]
    marker: Option<()>,
    #[cfg(not(windows))]
    #[allow(dead_code)]
    hook: Option<()>,
}

/// 清掉 State 里残留的会话产物（管道 / 钩子 / 标记事件 / DLL 引用）。
///
/// P1-8：抖动终态与 `wake_resident` 之前只把字段置 None，旧句柄被覆盖而
/// 从未 Unhook/CloseHandle/FreeLibrary，之后连 `TaskbarTeardown` 也卸不掉。
fn cleanup_artifacts(inner: &Arc<Inner>) {
    let (pipe, hook, marker, dll) = inner.with(|s| {
        (
            s.pipe.take(),
            std::mem::take(&mut s.hook),
            std::mem::take(&mut s.marker),
            std::mem::take(&mut s.dll),
        )
    });
    if let Some(pipe) = pipe {
        // 断连路径上的管道通常已失效；shutdown 是幂等的。
        pipe.shutdown();
    }
    #[cfg(windows)]
    {
        // SAFETY: 句柄均由本引擎创建/安装，取走即独占。
        unsafe {
            use windows::Win32::Foundation::{CloseHandle, FreeLibrary};
            use windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx;
            if let Some(hook) = hook {
                let _ = UnhookWindowsHookEx(hook);
            }
            if let Some(event) = marker {
                let _ = CloseHandle(event);
            }
            if let Some(dll) = dll {
                let _ = FreeLibrary(dll);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (hook, marker, dll);
    }
}

impl Drop for InjectGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            use windows::Win32::Foundation::{CloseHandle, FreeLibrary};
            use windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx;
            if let Some(hook) = self.hook.take() {
                let _ = UnhookWindowsHookEx(hook);
            }
            if let Some(event) = self.marker.take() {
                let _ = CloseHandle(event);
            }
            if let Some(dll) = self.hmod.take() {
                let _ = FreeLibrary(dll);
            }
        }
    }
}

/* ============================ 读线程 / 心跳 / 重连 ============================ */

/// 已连接会话的读线程装配：Pong 记账（给心跳线程）+ 断连回调。
fn attach_reader(inner: Arc<Inner>, gen: u64, pipe: &Pipe, last_pong: Arc<AtomicU64>) {
    let lp = Arc::clone(&last_pong);
    let on_disconnect_inner = Arc::clone(&inner);
    let on_disconnect_gen = gen;
    pipe.spawn_reader(
        Arc::new(move |msg: TapMessage| {
            if matches!(msg, TapMessage::Pong) {
                lp.store(mono_ms(), Ordering::SeqCst);
            }
        }),
        Arc::new(move || {
            handle_disconnect(
                Arc::clone(&on_disconnect_inner),
                on_disconnect_gen,
                "管道断开".to_string(),
            )
        }),
    );
}

/// 心跳线程：5s Ping；Pong 12s 不到判死，判死前补一拍复核（睡眠唤醒后
/// 单调钟会「看起来超龄」，而链路其实健康——直接判死会闪一帧默认外观）。
fn spawn_ping_thread(inner: Arc<Inner>, gen: u64, pipe: Pipe, last_pong: Arc<AtomicU64>) {
    let my_epoch = inner.with(|s| {
        s.ping_epoch += 1;
        s.ping_epoch
    });
    let epoch_inner = Arc::clone(&inner);
    // 线程内用克隆：`pipe` 本体留给 spawn 失败时的兜底 shutdown。
    let ping_pipe = pipe.clone();
    let result = std::thread::Builder::new()
        .name("vela-host-tap-ping".to_string())
        .spawn(move || loop {
            std::thread::sleep(PING_INTERVAL);
            let current_epoch = epoch_inner.with(|s| s.ping_epoch);
            if current_epoch != my_epoch || !epoch_inner.generation_alive(gen) {
                break;
            }
            if mono_ms().saturating_sub(last_pong.load(Ordering::SeqCst)) > PONG_STALE_MS {
                // 复核：记账起点 → 发一拍 Ping → 给 2s 应答窗口。
                let probe_at = mono_ms();
                if ping_pipe.send(&TapMessage::Ping).is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_secs(2));
                if epoch_inner.with(|s| s.ping_epoch) != my_epoch
                    || !epoch_inner.generation_alive(gen)
                {
                    break;
                }
                if last_pong.load(Ordering::SeqCst) > probe_at {
                    continue;
                }
                log::info!("taskbar-host: DLL 心跳超时（复核后仍无 Pong），断开");
                // Pipe 是 Arc 共享句柄：关掉克隆即关掉整个会话。
                ping_pipe.shutdown();
                break;
            }
            if ping_pipe.send(&TapMessage::Ping).is_err() {
                break;
            }
        });
    if let Err(e) = result {
        // 心跳起不来 = 会话无人判死：主动断开交给重连路径，不留半死会话。
        log::info!("taskbar-host: spawn 心跳线程失败: {e}，断开会话");
        pipe.shutdown();
    }
}

/// 断连处理：通知主进程降级 → 重试**连接**（不重复注入：DLL 按协议断连后
/// 恢复默认并等重连）。explorer 重启由主进程的 TaskbarCreated 逻辑另行驱动。
fn handle_disconnect(inner: Arc<Inner>, gen: u64, reason: String) {
    if !inner.generation_alive(gen) {
        return; // 主动拆除（restore / 换代）产生的断开。
    }
    // 同一代的第二路断连通知（写失败 + 读线程断开）不重复起重连线程，也不
    // 重复记账——按次数算抖动会把一次故障记成两次。
    if inner.reconnecting.swap(true, Ordering::SeqCst) {
        return;
    }
    // 寿命记账：只有「就绪后短命」才记抖动，稳定会话断开即清零。
    let flaps = inner.with(|s| {
        if s.generation != gen {
            return None;
        }
        s.pipe = None;
        s.ready = false;
        s.flaps = if is_flap(s.ready_at, mono_ms()) {
            s.flaps.saturating_add(1)
        } else {
            0
        };
        Some(s.flaps)
    });
    let Some(flaps) = flaps else {
        inner.reconnecting.store(false, Ordering::SeqCst);
        return;
    };
    // 连续抖动 = 每次握手都被对端确定性拒绝（身份 / 版本不符，见
    // `taskbar_common::servers` 的 M5.4 事故记录）：重连救不了，继续重试只会
    // 让状态条在 Ready / Degraded 之间闪。转终态并给出可执行的提示。
    if flaps >= FLAP_LIMIT {
        log::info!("taskbar-host: 会话连续 {flaps} 次就绪后立即断开，停止重连");
        inner.reconnecting.store(false, Ordering::SeqCst);
        inner.with(|s| {
            if s.generation == gen {
                s.active = false; // 终态：恢复入口只有重新应用 / 重启 explorer。
                s.ready = false;
                s.generation += 1; // 让在读线程/心跳判 stale
            }
        });
        cleanup_artifacts(&inner);
        inner.emit(HostEvent::TaskbarFailed {
            reason: FLAPPING_HINT.to_string(),
        });
        return;
    }
    inner.emit(HostEvent::TaskbarDisconnected {
        reason: reason.clone(),
    });
    let reconnect_inner = Arc::clone(&inner);
    let spawned = std::thread::Builder::new()
        .name("vela-host-tap-reconnect".to_string())
        .spawn(move || {
            let _gate = ReconnectGate(Arc::clone(&reconnect_inner));
            loop {
                std::thread::sleep(RECONNECT_RETRY);
                if !reconnect_inner.generation_alive(gen) {
                    return;
                }
                let pid = reconnect_inner.with(|s| s.explorer_pid);
                if pid == 0 {
                    return;
                }
                let listener = match PipeListener::create(&protocol::pipe_name(pid), pid) {
                    Ok(l) => l,
                    Err(e) => {
                        // 抢注 / 旧实例未释放都走这里；不能静默，否则只看到「一直在重连」。
                        log::info!("taskbar-host: 重连建管道失败（{e}），下轮再试");
                        continue;
                    }
                };
                let Ok(session) = listener.wait_client(crate::tap_pipe::CONNECT_TIMEOUT) else {
                    continue; // DLL 尚未回来
                };
                let pipe = Pipe::from_session(session);
                match pipe.handshake(Duration::from_secs(8)) {
                    Ok(_) => {
                        if !reconnect_inner.generation_alive(gen) {
                            pipe.shutdown();
                            return;
                        }
                        let last_pong = Arc::new(AtomicU64::new(mono_ms()));
                        let mut stale = false;
                        reconnect_inner.with(|s| {
                            if !(s.active && s.generation == gen) {
                                stale = true;
                                return;
                            }
                            s.pipe = Some(pipe.clone());
                            s.ready = true;
                            s.ready_at = mono_ms();
                            s.last_pong = Arc::clone(&last_pong);
                        });
                        if stale {
                            pipe.shutdown();
                            return;
                        }
                        attach_reader(Arc::clone(&reconnect_inner), gen, &pipe, last_pong.clone());
                        spawn_ping_thread(
                            Arc::clone(&reconnect_inner),
                            gen,
                            pipe.clone(),
                            last_pong,
                        );
                        emit_ready(&reconnect_inner);
                        log::info!("taskbar-host: 管道重连成功");
                        return;
                    }
                    Err(e) => {
                        log::info!("taskbar-host: 重连握手失败: {e}");
                        // 版本不匹配是终态：驻留副本与我们不配套，只能重启 explorer。
                        if matches!(e, crate::tap_pipe::HandshakeError::VersionMismatch { .. }) {
                            reconnect_inner.emit(HostEvent::TaskbarFailed {
                                reason: e.to_string(),
                            });
                            reconnect_inner.with(|s| {
                                if s.generation == gen {
                                    s.active = false;
                                    s.ready = false;
                                    s.generation += 1;
                                }
                            });
                            cleanup_artifacts(&reconnect_inner);
                            return;
                        }
                        continue; // IO 抖动
                    }
                }
            }
        })
        .is_ok();
    if !spawned {
        inner.reconnecting.store(false, Ordering::SeqCst);
        inner.with(|s| {
            if s.generation == gen {
                s.active = false;
                s.ready = false;
                s.generation += 1;
            }
        });
        cleanup_artifacts(&inner);
        inner.emit(HostEvent::TaskbarFailed {
            reason: "启动重连线程失败".to_string(),
        });
    }
}

/* ============================ Win32 辅助 ============================ */

#[cfg(windows)]
fn find_tray() -> Result<(windows::Win32::Foundation::HWND, u32, u32), String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, GetWindowThreadProcessId};

    // SAFETY: 只读查询；窗口名以 HSTRING 传入，调用期间有效。
    let tray: HWND = unsafe { FindWindowW(&windows::core::HSTRING::from("Shell_TrayWnd"), None) }
        .map_err(|_| "未找到任务栏窗口（资源管理器可能未运行）".to_string())?;
    let mut pid = 0u32;
    // SAFETY: pid 是本栈变量，系统只写入。
    let tid = unsafe { GetWindowThreadProcessId(tray, Some(&mut pid)) };
    if tid == 0 || pid == 0 {
        return Err("任务栏窗口归属异常".to_string());
    }
    Ok((tray, pid, tid))
}

#[cfg(not(windows))]
fn find_tray() -> Result<((), u32, u32), String> {
    Err("任务栏注入仅支持 Windows".to_string())
}

#[cfg(windows)]
fn hook_proc(hmod: windows::Win32::Foundation::HMODULE) -> Option<crate::TapHookFn> {
    use std::ffi::CString;
    use windows::core::PCSTR;
    use windows::Win32::System::LibraryLoader::GetProcAddress;

    for name in [
        HOOK_EXPORT_NAME,
        HOOK_EXPORT_FALLBACK,
        HOOK_EXPORT_FALLBACK2,
    ] {
        let Ok(cname) = CString::new(name) else {
            continue;
        };
        // SAFETY: hmod 有效；PCSTR 指向 NUL 结尾的 C 字符串。
        let far = unsafe { GetProcAddress(hmod, PCSTR::from_raw(cname.as_ptr() as *const u8)) };
        if let Some(f) = far {
            // SAFETY: DLL 导出的 HOOKPROC 兼容签名（模块文档约定）。
            return Some(unsafe {
                std::mem::transmute::<unsafe extern "system" fn() -> isize, crate::TapHookFn>(f)
            });
        }
    }
    None
}

/// explorer 内已驻留的 velatap.dll 完整路径（None = 未驻留）。路径落在
/// `%TEMP%\vela\tap\<hash>\`，目录名即该副本的内容哈希。
///
/// §3.12：与主进程 `taskbar/injector.rs` 的 `resident_velatap_path` **有意保留
/// 两份**——主进程那份要在 host 未启动时可用（启动残留提示先于任何注入），
/// host 这份在自己的会话里独立复核；两份的窗口查找来源不同（主进程用
/// `win_shell` / `win_probe`，这里直接 `FindWindowW`），合并会把 `windows`
/// 依赖推进协议层，收益不抵这层边界。
#[cfg(windows)]
fn resident_velatap_path() -> Result<Option<PathBuf>, String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Module32FirstW, Module32NextW, MODULEENTRY32W, TH32CS_SNAPMODULE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowW, GetWindowThreadProcessId};

    // SAFETY: 只读快照 + 只读查询；快照句柄在使用后关闭。
    unsafe {
        let tray = FindWindowW(&windows::core::HSTRING::from("Shell_TrayWnd"), None)
            .map_err(|e| format!("找不到任务栏窗口: {e}"))?;
        let mut pid = 0u32;
        GetWindowThreadProcessId(tray, Some(&mut pid));
        if pid == 0 {
            return Err("任务栏窗口归属异常".to_string());
        }
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE, pid)
            .map_err(|e| format!("枚举 explorer 模块失败: {e}"))?;
        let mut entry = MODULEENTRY32W {
            dwSize: std::mem::size_of::<MODULEENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found: Option<PathBuf> = None;
        if Module32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                let end = entry
                    .szModule
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szModule.len());
                let name = String::from_utf16_lossy(&entry.szModule[..end]);
                if name.eq_ignore_ascii_case("velatap.dll") {
                    let end = entry
                        .szExePath
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExePath.len());
                    found = Some(PathBuf::from(String::from_utf16_lossy(
                        &entry.szExePath[..end],
                    )));
                    break;
                }
                if Module32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
        Ok(found)
    }
}

#[cfg(not(windows))]
fn resident_velatap_path() -> Result<Option<PathBuf>, String> {
    Ok(None)
}

/// 重启资源管理器以完成 DLL 升级（升级残留的唯一闭环手段：已加载的 DLL 无法
/// 安全卸载）。流程：taskkill /F 本会话 shell → 轮询 4s 等 Win11 自动重生 →
/// 没有则 ShellExecuteW 拉起 → 再轮询确认。
#[cfg(windows)]
fn restart_explorer() -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use windows::core::w;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, GetWindowThreadProcessId, SW_SHOWNORMAL,
    };

    // CREATE_NO_WINDOW：不让 taskkill 的控制台闪黑框。
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let tray_pid = {
        // SAFETY: 只读查询。
        unsafe {
            FindWindowW(&windows::core::HSTRING::from("Shell_TrayWnd"), None)
                .ok()
                .map(|tray| {
                    let mut pid = 0u32;
                    GetWindowThreadProcessId(tray, Some(&mut pid));
                    pid
                })
        }
    };
    // 按 PID 精确命中本会话 shell：按映像名全局匹配会误杀快速用户切换下
    // 其他会话的 explorer。
    if let Some(pid) = tray_pid.filter(|p| *p != 0) {
        // P2-14：绝对路径，避免当前目录 / PATH 里的同名程序被劫持。
        let taskkill = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
            .join("System32")
            .join("taskkill.exe");
        let status = std::process::Command::new(&taskkill)
            .args(["/F", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("taskkill 启动失败（{}）: {e}", taskkill.display()))?;
        if !status.status.success() {
            log::info!("taskbar-host: taskkill /PID {pid} 非零退出（可能已退出）");
        }
    } else {
        log::info!("taskbar-host: Shell_TrayWnd 不在，跳过 taskkill 直接拉起 explorer");
    }
    for _ in 0..20 {
        std::thread::sleep(Duration::from_millis(200));
        if shell_ready() {
            return Ok(());
        }
    }
    // SAFETY: ShellExecuteW 打开 explorer.exe，系统自行处理参数。
    let launched = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            w!("explorer.exe"),
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    // HINSTANCE 语义：> 32 才是成功；<= 32 是错误码，继续轮询只会误报。
    if launched.0 as isize <= 32 {
        return Err(format!(
            "ShellExecuteW 启动 explorer.exe 失败（返回码 {}）",
            launched.0 as isize
        ));
    }
    for _ in 0..25 {
        std::thread::sleep(Duration::from_millis(200));
        if shell_ready() {
            return Ok(());
        }
    }
    Err("explorer.exe 未能重启（请手动从任务管理器启动）".to_string())
}

#[cfg(not(windows))]
fn restart_explorer() -> Result<(), String> {
    Err("任务栏注入仅支持 Windows".to_string())
}

/// 本会话 shell 是否就位（查 Shell_TrayWnd，每输入会话一个）。
#[cfg(windows)]
fn shell_ready() -> bool {
    use windows::Win32::UI::WindowsAndMessaging::FindWindowW;
    // SAFETY: 只读查询。
    unsafe { FindWindowW(&windows::core::HSTRING::from("Shell_TrayWnd"), None).is_ok() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_event_name_embeds_pid() {
        assert_eq!(marker_event_name(1234), r"Local\velatap-inject-1234");
    }

    #[test]
    fn dll_hash_is_sha256_prefix_and_stable() {
        let a = dll_hash64(b"velatap");
        assert_eq!(a, dll_hash64(b"velatap"));
        assert_ne!(a, dll_hash64(b"velatap "));
        // 与主进程同一实现（host_protocol::dll_hash64，§3.12）：SHA-256 摘要
        // 前 8 字节按大端读的固定向量（换算法 / 换字节序即红）。
        assert_eq!(a, 0x234c_ce3e_1e4b_8b6e);
    }

    /// 抖动判据按「就绪 → 断开」的寿命算：短命才算抖动；从未就绪
    /// （ready_at=0）不记抖动，避免注入失败被算成抖动终态。
    #[test]
    fn flap_window_uses_session_lifetime() {
        assert!(is_flap(1_000, 1_500), "500ms 就断开 = 抖动");
        assert!(is_flap(1_000, 2_999), "恰好小于窗口仍算抖动");
        assert!(!is_flap(1_000, 3_000), "寿命达到窗口即稳定会话");
        assert!(!is_flap(1_000, 9_000));
        assert!(!is_flap(0, 5), "从未就绪不记抖动");
    }

    #[test]
    fn ensure_rejects_missing_dll_before_touching_win32() {
        let host = TaskbarHost::new();
        let err = host
            .ensure(r"C:\definitely\missing\velatap.dll".to_string(), 0)
            .expect_err("missing dll");
        assert!(err.contains("找不到 velatap.dll"));
        // 失败不得把引擎留在 active 状态（否则后续 ensure 会被幂等闸吞掉）。
        assert!(!host.inner.with(|s| s.active));
    }

    #[test]
    fn send_without_session_reports_not_ready() {
        let host = TaskbarHost::new();
        let err = host.send(vec![TapMessage::Ping]).expect_err("no session");
        assert!(err.contains("未就绪"));
    }

    #[test]
    fn teardown_is_idempotent_and_invalidates_generation() {
        let host = TaskbarHost::new();
        host.inner.with(|s| {
            s.active = true;
            s.generation = 7;
        });
        host.teardown();
        assert!(!host.inner.with(|s| s.active));
        assert!(host.inner.with(|s| s.generation > 7));
        // 再拆一次不 panic（幂等）。
        host.teardown();
    }
}
