//! 卫星进程监督器（M5 / ADR-0013）。
//!
//! 主进程只做四件事：拉起、心跳判死、有限重拉、**按超时转交能力调用**。
//! host 不持有共享状态，崩溃后重启即可；连续失败则熔断并让对应能力降级，
//! 不再无限重试。
//!
//! # 调用路径（M5.2–M5.4）
//!
//! [`call`] 是主进程触达 host 能力的唯一入口：分配 `id` → 登记 pending →
//! 写 `Call` → 等 `Reply`（带超时）。三条不变量：
//!
//! 1. **超时按能力给**：抓屏几百毫秒，DDC/CI 可能秒级不返回，注入握手上限
//!    35s——用同一个超时值必然要么误杀慢的，要么让快的拖住调用方。
//! 2. **host 死亡立刻失败在途请求**：读线程退出时把 pending 全部丢弃，
//!    等待方收到 `Disconnected` 而不是干等到超时。
//! 3. **事件不在读线程上跑**：读线程负责收帧，事件处理器另起线程消费。
//!    处理器常常回叫同一个 host（例如「注入就绪 → 下发外观」），在读线程
//!    上同步等待自己的回复就是死锁。

use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use host_protocol::{
    decode, encode, HostEvent, HostKind, HostMessage, HostOp, HostOutcome, PROTOCOL_VERSION,
};

use crate::ops::startup_guard;
use tauri::Manager;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const PIPE_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(2);
const PONG_STALE_MS: u64 = 6_000;
const MAX_RESTARTS: usize = 3;
const RESTART_WINDOW_MS: u64 = 60_000;

/// 各能力的默认超时（见模块文档第 1 条）。
pub const CALL_TIMEOUT_CAPTURE: Duration = Duration::from_secs(8);
/// DDC/CI 探测要逐屏走 I2C，慢屏单次可到秒级。
pub const CALL_TIMEOUT_DISPLAY_LIST: Duration = Duration::from_secs(12);
pub const CALL_TIMEOUT_DISPLAY_WRITE: Duration = Duration::from_secs(8);
/// 注入本身在 host 后台线程跑，`Ensure` 只等「线程已起」。
pub const CALL_TIMEOUT_TASKBAR_CONTROL: Duration = Duration::from_secs(3);
/// 下发外观要等 host 把每帧写进 TAP 管道（DLL 侧单帧写超时 2s，多屏是逐帧写）。
/// 用控制面的 3s 会让「DLL 慢但没死」被误判成失败，进而让 apply 不存底。
pub const CALL_TIMEOUT_TASKBAR_SEND: Duration = Duration::from_secs(8);
/// 重启 explorer 含 taskkill + 两段各 4–5s 的轮询。
pub const CALL_TIMEOUT_TASKBAR_RESTART: Duration = Duration::from_secs(20);

static RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();
static ENABLED: AtomicBool = AtomicBool::new(false);
static PROCESSES: OnceLock<Mutex<HashMap<HostKind, Arc<HostProcess>>>> = OnceLock::new();
static BUDGETS: OnceLock<Mutex<HashMap<HostKind, RestartBudget>>> = OnceLock::new();
static EVENT_HANDLERS: OnceLock<Mutex<HashMap<HostKind, Vec<HostEventHandler>>>> = OnceLock::new();

/// host 主动事件的处理器。约定：**不得阻塞**（它在专门的分发线程上跑，
/// 阻塞只会拖后自己后续的事件），需要慢操作就自己再起线程。
pub type HostEventHandler = Arc<dyn Fn(&HostEvent) + Send + Sync>;

fn processes() -> &'static Mutex<HashMap<HostKind, Arc<HostProcess>>> {
    PROCESSES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn budgets() -> &'static Mutex<HashMap<HostKind, RestartBudget>> {
    BUDGETS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn event_handlers() -> &'static Mutex<HashMap<HostKind, Vec<HostEventHandler>>> {
    EVENT_HANDLERS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 注册 host 事件处理器（启动期调用；同一 kind 可注册多个）。
pub fn on_event(kind: HostKind, handler: HostEventHandler) {
    event_handlers()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(kind)
        .or_default()
        .push(handler);
}

fn mono_ms() -> u64 {
    static ANCHOR: OnceLock<Instant> = OnceLock::new();
    ANCHOR.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// 有限重拉预算：窗口内最多 `max` 次；超限即熔断。
#[derive(Debug, Clone)]
pub struct RestartBudget {
    max: usize,
    window_ms: u64,
    attempts: VecDeque<u64>,
}

impl RestartBudget {
    pub fn new(max: usize, window_ms: u64) -> Self {
        Self {
            max,
            window_ms,
            attempts: VecDeque::new(),
        }
    }

    /// 记录一次启动尝试；返回 false 表示窗口内已超限。
    pub fn allow(&mut self, now_ms: u64) -> bool {
        while let Some(front) = self.attempts.front() {
            if now_ms.saturating_sub(*front) <= self.window_ms {
                break;
            }
            self.attempts.pop_front();
        }
        if self.attempts.len() >= self.max {
            return false;
        }
        self.attempts.push_back(now_ms);
        true
    }

    pub fn reset(&mut self) {
        self.attempts.clear();
    }

    #[cfg(test)]
    pub fn attempts(&self) -> usize {
        self.attempts.len()
    }
}

struct HostProcess {
    kind: HostKind,
    child: Mutex<Child>,
    /// 出站队列：所有帧都由 I/O 线程写出（同步管道的读写不能跨线程并发，
    /// 见 [`start_process`] 的说明）。
    outbox: mpsc::Sender<HostMessage>,
    alive: Arc<AtomicBool>,
    started_ms: u64,
    /// 在途调用：`id` → 回复投递端。I/O 线程收到 `Reply` 即取走并投递；
    /// I/O 线程退出时整表丢弃，等待方立即得到 `Disconnected`。
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<HostOutcome>>>>,
    next_id: AtomicU64,
    /// 事件出口：死亡通知与 host 主动事件共用一条分发线程。
    events_tx: mpsc::Sender<HostEvent>,
    death_reported: Arc<AtomicBool>,
    /// 计划内退出（shutdown/kill）：不把正常停止报成故障。
    expect_stop: Arc<AtomicBool>,
    /// 连续能力调用超时次数（P1-10：卡死工作线程的看门狗）。
    timeout_streak: AtomicU32,
}

impl HostProcess {
    fn report_death(&self, reason: &str) {
        if self.expect_stop.load(Ordering::SeqCst) {
            return;
        }
        if !self.death_reported.swap(true, Ordering::SeqCst) {
            let _ = self.events_tx.send(HostEvent::HostDied {
                reason: reason.to_string(),
            });
        }
    }

    fn is_alive(&self) -> bool {
        if !self.alive.load(Ordering::SeqCst) {
            return false;
        }
        let mut child = self.child.lock().unwrap_or_else(|p| p.into_inner());
        match child.try_wait() {
            Ok(None) => true,
            Ok(Some(_)) | Err(_) => {
                self.alive.store(false, Ordering::SeqCst);
                // P1-3：进程退出必须上抛事件，否则任务栏状态条会永远停在
                // Ready（explorer 侧 DLL 已自行恢复默认外观）。
                self.report_death("host 进程已退出");
                false
            }
        }
    }

    fn send(&self, message: &HostMessage) -> Result<(), String> {
        // 编码先做（超限在入队前就拒绝），再由 I/O 线程真正写。
        let bytes = encode(message)?;
        let _ = bytes;
        self.outbox
            .send(message.clone())
            .map_err(|_| format!("{} 的 I/O 线程已退出", self.kind.label()))
    }

    /// 一次能力调用：登记 → 发送 → 等回复（带超时）。
    ///
    /// `HostOutcome::Err` 折成 `Err(message)`——调用方关心的是「这次能不能
    /// 办成」，不是 host 用哪种信封表达失败。
    fn call(&self, op: &HostOp, timeout: Duration) -> Result<HostOutcome, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.pending
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(id, tx);
        if let Err(e) = self.send(&HostMessage::Call { id, op: op.clone() }) {
            self.pending
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&id);
            return Err(e);
        }
        match rx.recv_timeout(timeout) {
            Ok(HostOutcome::Err { message }) => {
                self.timeout_streak.store(0, Ordering::SeqCst);
                Err(message)
            }
            Ok(outcome) => {
                self.timeout_streak.store(0, Ordering::SeqCst);
                Ok(outcome)
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&id);
                // P1-10：host 的 I/O 线程仍回心跳，工作线程可能已卡死
                // （WMI/DDC/BitBlt 不返回）。连续 3 次超时后杀掉进程，让
                // 下一次调用通过 ensure_started 拿到干净的新 host。
                let streak = self.timeout_streak.fetch_add(1, Ordering::SeqCst) + 1;
                if streak >= 3 {
                    log::warn!(
                        "{}: 连续 {streak} 次能力调用超时，终止卡死的 host",
                        self.kind.label()
                    );
                    self.report_death("能力调用连续超时，host 已终止");
                    self.kill();
                }
                Err(format!(
                    "{} 调用超时（{}ms）：{}",
                    self.kind.label(),
                    timeout.as_millis(),
                    describe_op(op)
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                self.timeout_streak.store(0, Ordering::SeqCst);
                Err(format!(
                    "{} 已退出，调用未完成：{}",
                    self.kind.label(),
                    describe_op(op)
                ))
            }
        }
    }

    fn kill(&self) {
        self.expect_stop.store(true, Ordering::SeqCst);
        self.alive.store(false, Ordering::SeqCst);
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn shutdown(&self) {
        // 任务栏要先让 DLL 恢复系统默认外观：管道服务端是本进程段的 host，
        // 直接 kill 会让 explorer 停在「已自定义但无人管理」的中间态直到
        // DLL 自己发现服务端消失。带超时优雅恢复，超时才退回 kill。
        self.expect_stop.store(true, Ordering::SeqCst);
        if self.kind == HostKind::Taskbar {
            if let Err(e) = self.call(&HostOp::TaskbarTeardown, CALL_TIMEOUT_TASKBAR_CONTROL) {
                log::warn!("host_supervisor: taskbar-host 优雅恢复失败（{e}），直接结束");
            }
        }
        let _ = self.send(&HostMessage::Shutdown);
        self.kill();
    }
}

impl Drop for HostProcess {
    fn drop(&mut self) {
        // P1-4：被 map 摘掉的旧 host 不能成为孤儿（心跳判死但进程仍活着）。
        self.expect_stop.store(true, Ordering::SeqCst);
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// 调用描述（错误文案用；不暴露线协议细节给用户）。
fn describe_op(op: &HostOp) -> &'static str {
    match op {
        HostOp::Capture { .. } => "抓屏",
        HostOp::ListDisplays => "枚举显示器亮度",
        HostOp::SetBrightness { .. } => "写亮度",
        HostOp::TaskbarEnsure { .. } => "启动任务栏注入",
        HostOp::TaskbarSend { .. } => "下发任务栏外观",
        HostOp::TaskbarTeardown => "拆除任务栏注入",
        HostOp::TaskbarRestartExplorer => "重启资源管理器",
        HostOp::TaskbarSession => "查询任务栏会话",
    }
}

/// setup 早期调用：登记资源目录、决定是否允许拉起 host。安全模式下一律 no-op。
pub fn init(app: &tauri::AppHandle, enabled: bool) {
    if let Ok(dir) = app.path().resource_dir() {
        let _ = RESOURCE_DIR.set(dir);
    }
    let enabled = enabled && !startup_guard::is_safe();
    ENABLED.store(enabled, Ordering::SeqCst);
    if !enabled {
        log::warn!("host_supervisor: 已禁用（安全模式或未启用）");
    }
}

pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::SeqCst);
    if enabled {
        let mut budgets = budgets().lock().unwrap_or_else(|p| p.into_inner());
        for budget in budgets.values_mut() {
            budget.reset();
        }
    } else {
        shutdown_all();
    }
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::SeqCst)
}

/// 按需拉起并握手；已在跑则直接返回。失败按有限预算重拉。
pub fn ensure_started(kind: HostKind) -> Result<(), String> {
    if startup_guard::is_safe() {
        return Err("安全模式已禁用卫星进程".to_string());
    }
    if !enabled() {
        return Err("卫星监督器未启用".to_string());
    }
    // P2-8：全局进程表锁只保护查表/摘除/插入，冷启动（连接 5s + 握手 5s）
    // 必须在锁外做；否则一个 host 握手失败会阻塞其它 host 的调用/心跳。
    let stale = {
        let mut map = processes().lock().unwrap_or_else(|p| p.into_inner());
        match map.get(&kind) {
            Some(existing) if existing.is_alive() => return Ok(()),
            _ => map.remove(&kind),
        }
    };
    // P1-4：心跳判死但进程仍活着（挂起/卡死）时会拿到 stale；先终止再拉新，
    // 避免旧 host 与新 host 抢同一 TAP 管道。
    if let Some(old) = stale {
        old.kill();
    }
    {
        let now = mono_ms();
        let mut budgets = budgets().lock().unwrap_or_else(|p| p.into_inner());
        let budget = budgets
            .entry(kind)
            .or_insert_with(|| RestartBudget::new(MAX_RESTARTS, RESTART_WINDOW_MS));
        if !budget.allow(now) {
            return Err(format!(
                "{} 连续启动失败/崩溃，已熔断（{}s 内最多 {} 次）",
                kind.label(),
                RESTART_WINDOW_MS / 1000,
                MAX_RESTARTS
            ));
        }
    }
    let process = start_process(kind)?;
    let mut map = processes().lock().unwrap_or_else(|p| p.into_inner());
    if let Some(existing) = map.get(&kind) {
        if existing.is_alive() {
            // 并发 ensure：另一线程已经拉起了可用进程，丢弃本次产物。
            process.kill();
            return Ok(());
        }
    }
    map.insert(kind, Arc::new(process));
    Ok(())
}

/// 该 host 当前是否活着（不触发拉起）。
pub fn is_running(kind: HostKind) -> bool {
    let map = processes().lock().unwrap_or_else(|p| p.into_inner());
    map.get(&kind).is_some_and(|p| p.is_alive())
}

pub fn status(kind: HostKind) -> Option<(bool, u64)> {
    let map = processes().lock().unwrap_or_else(|p| p.into_inner());
    map.get(&kind).map(|p| (p.is_alive(), p.started_ms))
}

/// 调用 host 能力：确保已拉起 → 发送 `Call` → 等 `Reply`（带超时）。
///
/// 失败语义分三类，调用方一律按「该能力本次降级」处理（不重试风暴）：
/// - 监督器未启用 / 安全模式 → `Err`（能力整体不可用）；
/// - 熔断中 → `Err`（连续失败，等用户从托盘恢复）；
/// - 单次超时 / host 退出 → `Err`（本次失败，下一次调用会重新 `ensure`）。
pub fn call(kind: HostKind, op: &HostOp, timeout: Duration) -> Result<HostOutcome, String> {
    ensure_started(kind)?;
    let process = {
        let map = processes().lock().unwrap_or_else(|p| p.into_inner());
        map.get(&kind).cloned()
    };
    let Some(process) = process else {
        return Err(format!("{} 未在运行", kind.label()));
    };
    process.call(op, timeout)
}

/// 只投递不等回复：给「状态机回调线程」这类不能被跨进程往返拖住的场景。
///
/// 调用方拿不到成功/失败（回复会以「无主回复」进 debug 日志），因此只适用于
/// **幂等且可重放**的写：任务栏每屏外观就是——断连时缓存会被清空，重连后
/// `TaskbarReady` 会整套重发。
pub fn post(kind: HostKind, op: &HostOp) -> Result<(), String> {
    ensure_started(kind)?;
    let process = {
        let map = processes().lock().unwrap_or_else(|p| p.into_inner());
        map.get(&kind).cloned()
    };
    let Some(process) = process else {
        return Err(format!("{} 未在运行", kind.label()));
    };
    let id = process.next_id.fetch_add(1, Ordering::SeqCst);
    process.send(&HostMessage::Call { id, op: op.clone() })
}

/// host 事件分发线程：串行投递给已注册的处理器。
fn spawn_event_dispatcher(kind: HostKind, rx: mpsc::Receiver<HostEvent>) {
    let spawned = std::thread::Builder::new()
        .name(format!("{}-events", kind.label()))
        .spawn(move || {
            while let Ok(event) = rx.recv() {
                let handlers = {
                    let map = event_handlers().lock().unwrap_or_else(|p| p.into_inner());
                    map.get(&kind).cloned().unwrap_or_default()
                };
                for handler in handlers {
                    // 单个处理器 panic 不能带走分发线程（否则后续事件全丢）。
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(&event)))
                        .is_err()
                    {
                        log::error!("{}: 事件处理器 panic（事件 {event:?}）", kind.label());
                    }
                }
            }
        });
    if let Err(e) = spawned {
        log::error!("{}: 启动事件分发线程失败: {e}", kind.label());
    }
}

/// 诊断/测试用：当前 host 进程 PID（不存在或已退出时 None）。
#[cfg_attr(not(test), allow(dead_code))]
pub fn pid(kind: HostKind) -> Option<u32> {
    let map = processes().lock().unwrap_or_else(|p| p.into_inner());
    map.get(&kind).filter(|p| p.is_alive()).map(|p| p.pid())
}

/// 应用退出：优雅停全部 host，超时强杀。幂等。
///
/// 先把整表取走再逐个收尾：`shutdown` 内部会发 `Call`（任务栏优雅恢复），
/// 而它要取的正是这张表——持锁收尾会自锁。
pub fn shutdown_all() {
    let drained: Vec<Arc<HostProcess>> = {
        let mut map = processes().lock().unwrap_or_else(|p| p.into_inner());
        map.drain().map(|(_, process)| process).collect()
    };
    for process in drained {
        process.shutdown();
    }
}

/// 拉起 host 并完成握手、启动 I/O 线程。
///
/// # 为什么读写在同一条线程
///
/// 这条管道是**同步**（`PIPE_WAIT`，无 OVERLAPPED）字节流。同步句柄的 I/O 按
/// *文件对象*串行：一个线程阻塞在 `ReadFile` 上时，另一线程对同一管道的
/// `WriteFile` 不是并发执行——实测会失败（`ERROR_NO_DATA` 232「管道正在被
/// 关闭」）或永久阻塞。M5.1 之所以没暴露这个问题，是因为当时两侧都是「读一帧
/// → 写一帧」的单线程循环；M5.2–M5.4 引入工作线程后就必须换结构。
///
/// 现在只有一个 I/O 线程碰管道：先用 `PeekNamedPipe` 探字节数，有就读并分发；
/// 没有就把出站队列写掉再短睡。稳态空转 ≈ 80 次/秒，换来「慢调用不堵心跳」。
fn start_process(kind: HostKind) -> Result<HostProcess, String> {
    let exe = resolve_exe(kind)?;
    let parent_pid = std::process::id();
    let nonce = format!("{}-{}-{}", parent_pid, mono_ms(), random_suffix());
    let pipe = host_protocol::pipe_name(kind, &nonce);
    // P0-1：管道名可枚举、PID 也可枚举；一次性 token 是主进程与 host 之间
    // 唯一不可预测的秘密，用来挡住「抢注管道 + 伪造 Hello」的反向冒充。
    let token = format!("{:016x}{:016x}", random_suffix(), random_suffix());

    let mut command = Command::new(&exe);
    command
        .arg("--pipe")
        .arg(&pipe)
        .arg("--parent-pid")
        .arg(parent_pid.to_string())
        .arg("--token")
        .arg(&token)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(if cfg!(debug_assertions) {
            Stdio::inherit()
        } else {
            Stdio::null()
        });
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("启动 {} 失败（{}）: {e}", kind.label(), exe.display()))?;

    let connect = connect_pipe(&pipe, PIPE_CONNECT_TIMEOUT);
    let mut file = match connect {
        Ok(file) => file,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("{} 管道连接失败: {e}", kind.label()));
        }
    };

    // 握手：此刻只有本线程在 I/O，阻塞是安全的。用 peek 轮询 + 截止时间，
    // 因为同步 read 没有超时参数。
    let hello = match wait_frame(&mut file, HANDSHAKE_TIMEOUT) {
        Ok(message) => message,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("{} 握手失败: {e}", kind.label()));
        }
    };
    match hello {
        HostMessage::Hello {
            protocol_version,
            kind: hello_kind,
            pid,
            token: hello_token,
        } if protocol_version == PROTOCOL_VERSION
            && hello_kind == kind
            && pid == child.id()
            && hello_token == token => {}
        HostMessage::Error { message } => {
            let _ = child.kill();
            return Err(format!("{} 拒绝握手: {message}", kind.label()));
        }
        other => {
            let _ = child.kill();
            return Err(format!("{} 握手消息不符: {other:?}", kind.label()));
        }
    }
    if let Err(e) = write_frame(
        &mut file,
        &HostMessage::HelloAck {
            protocol_version: PROTOCOL_VERSION,
            token: token.clone(),
        },
    ) {
        let _ = child.kill();
        return Err(e);
    }

    let alive = Arc::new(AtomicBool::new(true));
    let last_pong_ms = Arc::new(AtomicU64::new(mono_ms()));
    let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<HostOutcome>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let death_reported = Arc::new(AtomicBool::new(false));
    let expect_stop = Arc::new(AtomicBool::new(false));
    let (out_tx, out_rx) = mpsc::channel::<HostMessage>();
    // 事件走独立分发线程：处理器常回叫同一个 host（「注入就绪 → 下发外观」），
    // 在 I/O 线程上同步等待自己的回复就是死锁。
    let (events_tx, events_rx) = mpsc::channel::<HostEvent>();
    spawn_event_dispatcher(kind, events_rx);
    let heartbeat_events = events_tx.clone();
    let heartbeat_death = death_reported.clone();
    let heartbeat_expect = expect_stop.clone();

    let io = spawn_io_thread(IoThreadWiring {
        kind,
        file,
        out_rx,
        alive: alive.clone(),
        last_pong_ms: last_pong_ms.clone(),
        pending: pending.clone(),
        events_tx: events_tx.clone(),
        death_reported: death_reported.clone(),
        expect_stop: expect_stop.clone(),
    });
    if let Err(e) = io {
        let _ = child.kill();
        return Err(e);
    }

    let process = HostProcess {
        kind,
        child: Mutex::new(child),
        outbox: out_tx,
        alive: alive.clone(),
        started_ms: mono_ms(),
        pending,
        next_id: AtomicU64::new(1),
        events_tx,
        death_reported,
        expect_stop,
        timeout_streak: AtomicU32::new(0),
    };
    spawn_heartbeat(
        kind,
        alive,
        last_pong_ms,
        heartbeat_events,
        heartbeat_death,
        heartbeat_expect,
    );
    log::info!("{}: ready (pid {})", kind.label(), process.pid());
    Ok(process)
}

/// I/O 线程：读分发 + 出站队列写出，单线程持有管道句柄。
struct IoThreadWiring {
    kind: HostKind,
    file: std::fs::File,
    out_rx: mpsc::Receiver<HostMessage>,
    alive: Arc<AtomicBool>,
    last_pong_ms: Arc<AtomicU64>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<HostOutcome>>>>,
    events_tx: mpsc::Sender<HostEvent>,
    death_reported: Arc<AtomicBool>,
    expect_stop: Arc<AtomicBool>,
}

fn spawn_io_thread(wiring: IoThreadWiring) -> Result<(), String> {
    let IoThreadWiring {
        kind,
        mut file,
        out_rx,
        alive,
        last_pong_ms,
        pending,
        events_tx,
        death_reported,
        expect_stop,
    } = wiring;
    std::thread::Builder::new()
        .name(format!("{}-io", kind.label()))
        .spawn(move || {
            let mut decoder = host_protocol::LineDecoder::new();
            let mut chunk = [0u8; 8192];
            loop {
                if !alive.load(Ordering::SeqCst) {
                    break;
                }
                // 1. 写出全部待发帧。
                let mut wrote = false;
                while let Ok(message) = out_rx.try_recv() {
                    if let Err(e) = write_frame(&mut file, &message) {
                        log::warn!("{}: 写入失败: {e}", kind.label());
                        alive.store(false, Ordering::SeqCst);
                        break;
                    }
                    wrote = true;
                }
                if !alive.load(Ordering::SeqCst) {
                    break;
                }

                // 2. 探可读字节。
                let available = match peek_available(&file) {
                    Ok(n) => n,
                    Err(e) => {
                        log::warn!("{}: 读端断开: {e}", kind.label());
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

                // 3. 读并逐行解码。
                let want = (available as usize).min(chunk.len());
                let n = match std::io::Read::read(&mut file, &mut chunk[..want]) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(e) => {
                        log::warn!("{}: 读取失败: {e}", kind.label());
                        break;
                    }
                };
                let (lines, overflow) = decoder.feed(&chunk[..n]);
                if overflow {
                    log::warn!("{}: 单帧超限，按协议破坏断开", kind.label());
                    break;
                }
                for line in lines {
                    let message = match decode(line.as_bytes()) {
                        Ok(message) => message,
                        Err(e) => {
                            log::warn!("{}: 解码失败: {e}", kind.label());
                            alive.store(false, Ordering::SeqCst);
                            break;
                        }
                    };
                    match message {
                        HostMessage::Pong { .. } => {
                            last_pong_ms.store(mono_ms(), Ordering::SeqCst);
                        }
                        HostMessage::Log { level, message } => {
                            log_host_line(kind, &level, &message);
                        }
                        HostMessage::Reply { id, outcome } => {
                            let waiter = pending
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .remove(&id);
                            match waiter {
                                Some(tx) => {
                                    let _ = tx.send(outcome);
                                }
                                None => log::debug!(
                                    "{}: 收到无主回复 id={id}（调用方已超时离开）",
                                    kind.label()
                                ),
                            }
                        }
                        HostMessage::Event { event } => {
                            // 分发线程可能已退出（收尾期）：丢弃而非阻塞。
                            let _ = events_tx.send(event);
                        }
                        HostMessage::ShuttingDown { reason } => {
                            log::info!("{}: shutting down: {reason}", kind.label());
                            alive.store(false, Ordering::SeqCst);
                        }
                        HostMessage::Error { message } => {
                            log::warn!("{}: {message}", kind.label());
                        }
                        HostMessage::Hello { .. }
                        | HostMessage::HelloAck { .. }
                        | HostMessage::Ping { .. }
                        | HostMessage::Shutdown
                        | HostMessage::Call { .. } => {}
                    }
                }
            }
            // 退出：在途调用立即失败，别让调用方干等到自己的超时。
            alive.store(false, Ordering::SeqCst);
            // P1-3：I/O 线程退出 = host 已不可用，必须让 UI 看到降级。
            if !expect_stop.load(Ordering::SeqCst) && !death_reported.swap(true, Ordering::SeqCst) {
                let _ = events_tx.send(HostEvent::HostDied {
                    reason: "host I/O 线程退出".to_string(),
                });
            }
            let orphans = std::mem::take(&mut *pending.lock().unwrap_or_else(|p| p.into_inner()));
            if !orphans.is_empty() {
                log::warn!(
                    "{}: I/O 线程退出，{} 个在途调用作废",
                    kind.label(),
                    orphans.len()
                );
            }
            drop(orphans); // 丢弃发送端 → 等待方 recv 立即返回 Disconnected
        })
        .map_err(|e| format!("启动 {} I/O 线程失败: {e}", kind.label()))?;
    Ok(())
}

/// 探管道可读字节数；对端关闭时报错。
#[cfg(windows)]
fn peek_available(file: &std::fs::File) -> Result<u32, String> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Pipes::PeekNamedPipe;

    let handle = HANDLE(file.as_raw_handle() as _);
    let mut available = 0u32;
    // SAFETY: 只读查询；缓冲区为 None，只取可读字节数。
    unsafe {
        PeekNamedPipe(handle, None, 0, None, Some(&mut available), None)
            .map_err(|e| format!("PeekNamedPipe: {e}"))?;
    }
    Ok(available)
}

#[cfg(not(windows))]
fn peek_available(_file: &std::fs::File) -> Result<u32, String> {
    Err("卫星进程仅支持 Windows".to_string())
}

fn write_frame(file: &mut std::fs::File, message: &HostMessage) -> Result<(), String> {
    let bytes = encode(message)?;
    file.write_all(&bytes)
        .and_then(|_| file.flush())
        .map_err(|e| format!("写入失败: {e}"))
}

/// 握手期读一帧（带截止时间）：peek 轮询 + 逐字节累积，避免同步 read 无超时。
fn wait_frame(file: &mut std::fs::File, timeout: Duration) -> Result<HostMessage, String> {
    let deadline = Instant::now() + timeout;
    let mut decoder = host_protocol::LineDecoder::new();
    let mut chunk = [0u8; 4096];
    loop {
        let available = peek_available(file)?;
        if available > 0 {
            let want = (available as usize).min(chunk.len());
            let n = std::io::Read::read(file, &mut chunk[..want])
                .map_err(|e| format!("读取失败: {e}"))?;
            if n == 0 {
                return Err("host 在握手前断开".to_string());
            }
            let (lines, overflow) = decoder.feed(&chunk[..n]);
            if overflow {
                return Err("握手帧超过上限".to_string());
            }
            if let Some(line) = lines.first() {
                return decode(line.as_bytes());
            }
        }
        if Instant::now() >= deadline {
            return Err("握手超时".to_string());
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

impl HostProcess {
    fn pid(&self) -> u32 {
        self.child.lock().map(|c| c.id()).unwrap_or_default()
    }
}

fn spawn_heartbeat(
    kind: HostKind,
    alive: Arc<AtomicBool>,
    last_pong_ms: Arc<AtomicU64>,
    events_tx: mpsc::Sender<HostEvent>,
    death_reported: Arc<AtomicBool>,
    expect_stop: Arc<AtomicBool>,
) {
    let _ = std::thread::Builder::new()
        .name(format!("{}-heartbeat", kind.label()))
        .spawn(move || {
            let mut seq = 0u64;
            let report = |reason: &str| {
                if !expect_stop.load(Ordering::SeqCst)
                    && !death_reported.swap(true, Ordering::SeqCst)
                {
                    let _ = events_tx.send(HostEvent::HostDied {
                        reason: reason.to_string(),
                    });
                }
            };
            loop {
                std::thread::sleep(HEARTBEAT_INTERVAL);
                if !alive.load(Ordering::SeqCst) {
                    break;
                }
                let now = mono_ms();
                if now.saturating_sub(last_pong_ms.load(Ordering::SeqCst)) > PONG_STALE_MS {
                    log::warn!("{}: 心跳超时，标记为死亡", kind.label());
                    alive.store(false, Ordering::SeqCst);
                    // P1-3：判死也要让 UI 降级（explorer 侧 DLL 已恢复默认）。
                    report("host 心跳超时");
                    // P1-4：判死但进程仍活着（挂起/卡死）时立即终止，不留孤儿。
                    if let Some(process) = processes()
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .get(&kind)
                    {
                        process.kill();
                    }
                    break;
                }
                seq += 1;
                let map = processes().lock().unwrap_or_else(|p| p.into_inner());
                if let Some(process) = map.get(&kind) {
                    if let Err(e) = process.send(&HostMessage::Ping { seq }) {
                        log::warn!("{}: 心跳发送失败: {e}", kind.label());
                        alive.store(false, Ordering::SeqCst);
                        report("host 心跳发送失败");
                        break;
                    }
                }
            }
        });
}

fn connect_pipe(pipe: &str, timeout: Duration) -> Result<std::fs::File, String> {
    let deadline = Instant::now() + timeout;
    loop {
        match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(pipe)
        {
            Ok(file) => return Ok(file),
            Err(e) => {
                if Instant::now() >= deadline {
                    return Err(format!("连接 {pipe} 超时: {e}"));
                }
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn random_suffix() -> u64 {
    use std::sync::atomic::AtomicU64;
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    nanos ^ (seq << 32)
}

fn log_host_line(kind: HostKind, level: &str, message: &str) {
    match level {
        "error" => log::error!("{}: {message}", kind.label()),
        "warn" => log::warn!("{}: {message}", kind.label()),
        "debug" => log::debug!("{}: {message}", kind.label()),
        _ => log::info!("{}: {message}", kind.label()),
    }
}

fn resolve_exe(kind: HostKind) -> Result<PathBuf, String> {
    let name = kind.exe_name();
    let mut candidates: Vec<PathBuf> = Vec::new();
    // P2-9：环境变量只服务开发联调；发布态不允许用环境变量把 host 指向
    // 任意可写目录。发布态优先资源目录（安装包校验过的文件面）。
    #[cfg(debug_assertions)]
    if let Ok(dir) = std::env::var("VELA_HOST_DIR") {
        candidates.push(PathBuf::from(dir).join(name));
    }
    #[cfg(not(debug_assertions))]
    if let Some(dir) = RESOURCE_DIR.get() {
        candidates.push(dir.join("hosts").join(name));
        candidates.push(dir.join(name));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(name));
            candidates.push(dir.join("hosts").join(name));
            candidates.push(dir.join("binaries").join(name));
        }
    }
    #[cfg(debug_assertions)]
    if let Some(dir) = RESOURCE_DIR.get() {
        candidates.push(dir.join("hosts").join(name));
        candidates.push(dir.join(name));
    }
    for path in &candidates {
        if path.is_file() {
            return Ok(path.clone());
        }
    }
    Err(format!(
        "找不到 {}；查找过: {}",
        name,
        candidates
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn restart_budget_is_finite_and_windowed() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let mut budget = RestartBudget::new(MAX_RESTARTS, RESTART_WINDOW_MS);
        assert!(budget.allow(0));
        assert!(budget.allow(10));
        assert!(budget.allow(20));
        assert!(!budget.allow(30));
        assert_eq!(budget.attempts(), 3);
        // 完整窗口滑过后重新允许（60001 时 10/20 仍在窗口内，不能拿来断言 1）。
        assert!(budget.allow(RESTART_WINDOW_MS * 2 + 1));
        assert_eq!(budget.attempts(), 1);
    }

    #[test]
    fn restart_budget_reset_clears_window() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let mut budget = RestartBudget::new(1, RESTART_WINDOW_MS);
        assert!(budget.allow(0));
        assert!(!budget.allow(1));
        budget.reset();
        assert!(budget.allow(2));
    }

    #[test]
    fn exe_resolution_reports_all_candidates_when_missing() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        std::env::remove_var("VELA_HOST_DIR");
        let err = resolve_exe(HostKind::Capture).expect_err("missing");
        assert!(err.contains("capture-host.exe"));
    }

    #[test]
    fn disabled_supervisor_rejects_start() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        // 测试进程可能未 init；ensure_started 必须先被 enabled 拒绝，
        // 不应在缺 exe 时误报成功。
        ENABLED.store(false, Ordering::SeqCst);
        let err = ensure_started(HostKind::Taskbar).expect_err("disabled");
        assert!(err.contains("未启用") || err.contains("安全模式"));
    }

    /// 真机联调（依赖先跑 `cargo build -p vela-hosts`）：启动 host → 强杀 →
    /// 监督器仍存活并能重拉。默认忽略，避免 CI 中 host 子进程拖住测试进程；
    /// 手工用 `cargo test ... -- --ignored --nocapture` 验证。
    #[test]
    #[ignore = "M5.1 手工 host 生命周期 smoke；先 cargo build -p vela-hosts"]
    fn killed_host_is_detectable_and_restartable() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        if startup_guard::is_safe() {
            eprintln!("skip: startup_guard 安全模式正在被其他测试持有");
            return;
        }
        let host_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/debug");
        if !host_dir.join(HostKind::Taskbar.exe_name()).is_file() {
            eprintln!("skip: 先运行 cargo build -p vela-hosts");
            return;
        }
        std::env::set_var("VELA_HOST_DIR", &host_dir);
        set_enabled(true);
        ensure_started(HostKind::Taskbar).expect("first start");
        let pid1 = pid(HostKind::Taskbar).expect("pid1");
        assert!(status(HostKind::Taskbar).is_some_and(|(alive, _)| alive));

        let killed = std::process::Command::new("taskkill")
            .args(["/PID", &pid1.to_string(), "/F"])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        assert!(killed, "taskkill 应成功");

        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && status(HostKind::Taskbar).is_some_and(|(a, _)| a) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            !status(HostKind::Taskbar).is_some_and(|(a, _)| a),
            "强杀后监督器应观察到死亡"
        );

        ensure_started(HostKind::Taskbar).expect("restart");
        let pid2 = pid(HostKind::Taskbar).expect("pid2");
        assert_ne!(pid1, pid2, "应拉起新进程");
        set_enabled(false);
        std::env::remove_var("VELA_HOST_DIR");
    }

    /// 真机矩阵：同一 60s 窗口内连续强杀并重拉超过 `MAX_RESTARTS` 即熔断。
    /// 默认忽略（拉起真实 host 子进程），手工用 `-- --ignored --nocapture` 验证。
    #[test]
    #[ignore = "M5 真机矩阵：连续强杀 4 次验证熔断；先 cargo build -p vela-hosts"]
    fn host_fuses_after_restart_budget() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        if startup_guard::is_safe() {
            eprintln!("skip: startup_guard 安全模式正在被其他测试持有");
            return;
        }
        let host_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/debug");
        if !host_dir.join(HostKind::Taskbar.exe_name()).is_file() {
            eprintln!("skip: 先运行 cargo build -p vela-hosts");
            return;
        }
        std::env::set_var("VELA_HOST_DIR", &host_dir);
        // set_enabled(true) 重置全部预算；shutdown_all 清掉上一个用例可能残留的进程，
        // 保证第一次 ensure_started 真的消耗一次预算，而不是复用活着的 host。
        set_enabled(true);
        shutdown_all();
        for attempt in 0..MAX_RESTARTS {
            ensure_started(HostKind::Taskbar)
                .unwrap_or_else(|e| panic!("第 {} 次启动应成功: {e}", attempt + 1));
            let pid = pid(HostKind::Taskbar).expect("pid");
            let killed = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/F"])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            assert!(killed, "第 {} 次 taskkill 应成功", attempt + 1);
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline && status(HostKind::Taskbar).is_some_and(|(a, _)| a) {
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let err = ensure_started(HostKind::Taskbar).expect_err("预算耗尽后第 4 次应熔断");
        assert!(err.contains("熔断"), "应给出熔断错误，实际：{err}");
        set_enabled(false);
        std::env::remove_var("VELA_HOST_DIR");
    }

    #[test]
    fn call_is_rejected_when_supervisor_disabled() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        ENABLED.store(false, Ordering::SeqCst);
        let err = call(
            HostKind::Capture,
            &HostOp::Capture {
                x: 0,
                y: 0,
                width: 8,
                height: 8,
                out_path: "unused.png".into(),
            },
            Duration::from_millis(200),
        )
        .expect_err("disabled");
        assert!(err.contains("未启用") || err.contains("安全模式"), "{err}");
    }

    #[test]
    fn describe_op_names_every_capability() {
        // 错误文案会把 op 翻成中文短语；漏一个就会让用户看到「调用超时：」加空。
        let ops = [
            HostOp::Capture {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
                out_path: "x".into(),
            },
            HostOp::ListDisplays,
            HostOp::SetBrightness {
                key: "k".into(),
                value: 1,
            },
            HostOp::TaskbarEnsure {
                dll_path: "d".into(),
                dll_hash: 7,
            },
            HostOp::TaskbarSend { messages: vec![] },
            HostOp::TaskbarTeardown,
            HostOp::TaskbarRestartExplorer,
            HostOp::TaskbarSession,
        ];
        for op in &ops {
            assert!(!describe_op(op).is_empty(), "{op:?} 缺少可读描述");
        }
    }

    /// 真机联调（依赖先跑 `cargo build -p vela-hosts`）：能力调用的完整往返。
    ///
    /// 只碰**无副作用**的两条：显示枚举（只读）与任务栏会话查询（不注入）。
    /// 默认忽略——host 子进程会拖住测试进程退出，且真机结果依赖外接屏。
    #[test]
    #[ignore = "M5.2–M5.4 手工 host 能力往返 smoke；先 cargo build -p vela-hosts"]
    fn capability_calls_round_trip_through_real_hosts() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        if startup_guard::is_safe() {
            eprintln!("skip: startup_guard 安全模式正在被其他测试持有");
            return;
        }
        let host_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/debug");
        if !host_dir.join(HostKind::Display.exe_name()).is_file() {
            eprintln!("skip: 先运行 cargo build -p vela-hosts");
            return;
        }
        std::env::set_var("VELA_HOST_DIR", &host_dir);
        set_enabled(true);

        let outcome = call(
            HostKind::Display,
            &HostOp::ListDisplays,
            CALL_TIMEOUT_DISPLAY_LIST,
        )
        .expect("list displays");
        match outcome {
            HostOutcome::Displays { displays } => {
                eprintln!("display-host 报告 {} 台显示器", displays.len());
                for d in &displays {
                    eprintln!(
                        "  {} kind={} supported={} current={:?} {}x{}@{},{}",
                        d.key, d.kind, d.supported, d.current, d.width, d.height, d.x, d.y
                    );
                    assert!(!d.key.is_empty(), "每个通道都必须有稳定 key");
                }
            }
            other => panic!("unexpected outcome: {other:?}"),
        }

        let session = call(
            HostKind::Taskbar,
            &HostOp::TaskbarSession,
            CALL_TIMEOUT_TASKBAR_CONTROL,
        )
        .expect("taskbar session");
        match session {
            HostOutcome::TaskbarSession { active, .. } => {
                assert!(!active, "未注入时 taskbar-host 不应报告活跃会话");
            }
            other => panic!("unexpected outcome: {other:?}"),
        }

        // 抓屏：写临时文件，验证 host 侧 PNG 落盘 + 元数据回传。
        let out =
            std::env::temp_dir().join(format!("vela-capture-smoke-{}.png", std::process::id()));
        let _ = std::fs::remove_file(&out);
        match call(
            HostKind::Capture,
            &HostOp::Capture {
                x: 0,
                y: 0,
                width: 64,
                height: 64,
                out_path: out.to_string_lossy().into_owned(),
            },
            CALL_TIMEOUT_CAPTURE,
        ) {
            Ok(HostOutcome::Capture(report)) => {
                eprintln!(
                    "capture-host 抓到 {}x{}，PNG {} 字节",
                    report.width, report.height, report.bytes
                );
                assert_eq!((report.width, report.height), (64, 64));
                assert!(out.is_file(), "host 必须把 PNG 落到指定路径");
                let _ = std::fs::remove_file(&out);
            }
            Ok(other) => panic!("unexpected capture outcome: {other:?}"),
            // 无桌面会话（纯 CI/服务账户）时 GDI 抓屏不可用：这是能力降级，
            // 不是协议失败——脚本化环境里允许跳过。
            Err(e) => eprintln!("capture 不可用（无交互桌面时正常）: {e}"),
        }

        set_enabled(false);
        std::env::remove_var("VELA_HOST_DIR");
    }
}
