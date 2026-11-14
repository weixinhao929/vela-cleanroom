//! 小工具：ODS 日志、panic 围栏、WinRT 激活助手。

use windows_core::Interface;

/// 激活工厂薄封装（0.61 的泛型 RoGetActivationFactory 直供）。
pub fn activation_factory<I: Interface>(class_name: &str) -> windows_core::Result<I> {
    let name = windows::core::HSTRING::from(class_name);
    unsafe { windows::Win32::System::WinRT::RoGetActivationFactory(&name) }
}

/// 前缀化 OutputDebugStringA 日志（DebugView 可见；explorer 内无控制台）。
/// 同时追加到 `%TEMP%\vela\velatap.log`（诊断期临时通道；每行即写即刷，
/// 供崩溃后定位最后一步—— explorer 内 panic/崩溃不会有任何输出留存）。
/// N-23：按大小轮转——DLL 被 XAML Diagnostics 永久 pin 在 explorer 内
/// （DllCanUnloadNow 恒 S_FALSE），无界追加在 explorer 常驻数周的会话里会
/// 把 TEMP 撑大。超限（2MB）时改名 .old（覆盖上一份）后重开，保留「当前
/// +上一份」两卷，与主进程 crashlog 的「有界保留」策略同思想；轮转检查
/// 每写 256 行才做一次，避免每行多一次 stat。
///
/// R6-04：文件句柄**进程内缓存**（此前每行都 open + write + 一次 no-op
/// flush，三次系统调用；外观热路径 75 帧/秒 × 3 个日志点 = 任务栏 UI 线程
/// 上数百次 `%TEMP%` 往返）。现在只有首行 open，之后只 write；轮转时先把
/// 缓存句柄摘掉再改名/截断（否则新文件被旧句柄 append 到 .old 上）。
/// 句柄跨线程共享，写入放进同一把锁里串行化——顺带消掉了并发追加的交错。
pub fn log(args: std::fmt::Arguments<'_>) {
    use std::fmt::Write as _;
    let mut buf = String::with_capacity(192);
    let _ = write!(buf, "[velatap] {args}\0");
    // 含非 ASCII 时降级为逐字节写（ODS 接受任意 C 串；丢精度不丢信息）。
    unsafe {
        windows::Win32::System::Diagnostics::Debug::OutputDebugStringA(
            windows::core::PCSTR::from_raw(buf.as_ptr().cast()),
        );
    }
    let mut line = String::with_capacity(160);
    let _ = writeln!(
        line,
        "{}.{:03} {:?} {}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() / 1000)
            .unwrap_or(0),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() % 1000)
            .unwrap_or(0),
        std::thread::current().id(),
        args
    );
    const ROTATE_BYTES: u64 = 2 * 1024 * 1024;
    const ROTATE_CHECK_EVERY: u64 = 256;
    static WRITE_COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = std::env::temp_dir().join("vela");
    let path = dir.join("velatap.log");
    let mut guard = LOG_FILE.lock().unwrap_or_else(|p| p.into_inner());
    if WRITE_COUNT
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        .is_multiple_of(ROTATE_CHECK_EVERY)
        && std::fs::metadata(&path)
            .map(|m| m.len() > ROTATE_BYTES)
            .unwrap_or(false)
    {
        // P3-15：rename 失败（最常见 sharing violation——并发写线程刚以 append
        // 打开 velatap.log，Windows 不允许 rename 打开中的文件）此前被静默吞
        // 掉，且高频日志下每 256 行的重试窗口总撞上并发句柄，轮转永不生效，
        // TEMP 被无界撑大（正是 N-23 要防的）。回退 truncate：以写模式打开
        // 即截断到 0，当前行从头写——历史丢弃但体积立即收敛（诊断通道容忍
        // 丢史，不容忍无界增长）。截断发生在本行 append 之前，当前行不丢。
        // R6-04：先释放缓存句柄，否则改名/截断会落到旧打开目标上。
        *guard = None;
        if std::fs::rename(&path, dir.join("velatap.log.old")).is_err() {
            let _ = std::fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&path);
        }
    }
    if guard.is_none() {
        *guard = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .ok();
    }
    if let Some(f) = guard.as_mut() {
        use std::io::Write as _;
        let _ = f.write_all(line.as_bytes());
    }
}

/// 缓存的日志文件句柄（R6-04；见 [`log`]）。
static LOG_FILE: std::sync::Mutex<Option<std::fs::File>> = std::sync::Mutex::new(None);

/// 只走 OutputDebugString 的轻量日志：**不碰文件系统**（R6-03）。
/// `DllMain`/`process_attach` 在 loader lock 内运行，那里做 `%TEMP%` 的
/// open/write 会拖慢 shell 启动（explorer 启动期所有模块加载都被串行化），
/// 极端情况下与 AV/重定向目录叠加可造成可感知的卡顿。这些点位只留 ODS。
pub fn ods(args: std::fmt::Arguments<'_>) {
    use std::fmt::Write as _;
    let mut buf = String::with_capacity(192);
    let _ = write!(buf, "[velatap] {args}\0");
    unsafe {
        windows::Win32::System::Diagnostics::Debug::OutputDebugStringA(
            windows::core::PCSTR::from_raw(buf.as_ptr().cast()),
        );
    }
}

/// 限频落盘（R6-04）：同一调用点在 `interval_ms` 内至多写一行到文件/ODS。
/// 用于任务栏 UI 线程上的高频诊断点（每条外观消息、每次 put_Fill），
/// 让「诊断可见」与「UI 线程不抖」两者共存。返回本次是否真的写了。
pub fn log_throttled(
    slot: &'static std::sync::atomic::AtomicU64,
    interval_ms: u64,
    args: std::fmt::Arguments<'_>,
) -> bool {
    use std::sync::atomic::Ordering;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let last = slot.load(Ordering::Relaxed);
    if now.saturating_sub(last) < interval_ms {
        return false;
    }
    // CAS 抢占本窗口：并发线程只有一个能写，其余直接丢（诊断通道容忍丢样）。
    if slot
        .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return false;
    }
    log(args);
    true
}

#[macro_export]
macro_rules! vlog {
    ($($arg:tt)*) => { $crate::util::log(format_args!($($arg)*)) };
}

/// 只打 ODS、不落盘（loader lock 内可用，见 [`crate::util::ods`]）。
#[macro_export]
macro_rules! ods_log {
    ($($arg:tt)*) => { $crate::util::ods(format_args!($($arg)*)) };
}

/// 限频落盘的 `vlog!`：每个展开点自带独立计时槽（R6-04）。
#[macro_export]
macro_rules! vlog_throttled {
    ($interval_ms:expr, $($arg:tt)*) => {{
        static VELA_LOG_SLOT: ::std::sync::atomic::AtomicU64 =
            ::std::sync::atomic::AtomicU64::new(0);
        $crate::util::log_throttled(
            &VELA_LOG_SLOT,
            $interval_ms,
            format_args!($($arg)*),
        )
    }};
}

/// 在 FFI 边界内执行 `f`，任何 panic 都被吞掉并折成 `Err`。
/// 铁律（需求 R1）：panic 绝不穿过 COM 边界进入 explorer。
pub fn guarded<T, F: FnOnce() -> windows_core::Result<T> + std::panic::UnwindSafe>(
    what: &str,
    f: F,
) -> windows_core::Result<T> {
    match std::panic::catch_unwind(f) {
        Ok(r) => r,
        Err(payload) => {
            let msg = payload
                .downcast_ref::<&str>()
                .map(|s| (*s).to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "<non-string panic>".into());
            vlog!("panic in {what}: {msg}");
            Err(windows_core::Error::from_hresult(windows_core::HRESULT(
                0x8000_FFFF_u32 as i32, // E_UNEXPECTED
            )))
        }
    }
}

/// 本 DLL 模块句柄（自卸载用；UNCHANGED_REFCOUNT 不偷引用计数）。
pub fn self_module() -> Option<windows::Win32::Foundation::HMODULE> {
    let mut module = windows::Win32::Foundation::HMODULE::default();
    let flags = windows::Win32::System::LibraryLoader::GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
        | windows::Win32::System::LibraryLoader::GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT;
    let ok = unsafe {
        windows::Win32::System::LibraryLoader::GetModuleHandleExW(
            flags,
            windows::core::PCWSTR(log as *const () as *const u16),
            &mut module,
        )
    };
    ok.ok().map(|()| module)
}

/// 为 init 线程持有本模块的一个**真实引用**（FROM_ADDRESS 且不带
/// UNCHANGED_REFCOUNT：引用计数 +1，等同 LoadLibrary 自身）。init 线程在
/// IXDE 重试窗口（最长 30s）内，DLL 在 explorer 里的唯一引用是宿主的
/// WH_CALLWNDPROC 钩子；宿主停用 / 退出 / 被强杀一摘钩子，loader 立即卸载
/// 本模块，而 init 线程与 attempt 线程还活着——这就是卸载竞态（explorer
/// 崩溃强嫌疑）。持引用后模块在重试窗口内不可被卸载；成功路径保持「永不
/// 卸载」语义，失败路径由 trampoline `FreeLibraryAndExitThread` 释放。
pub fn acquire_self_reference() -> Option<windows::Win32::Foundation::HMODULE> {
    let mut module = windows::Win32::Foundation::HMODULE::default();
    let flags = windows::Win32::System::LibraryLoader::GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS;
    let ok = unsafe {
        windows::Win32::System::LibraryLoader::GetModuleHandleExW(
            flags,
            windows::core::PCWSTR(log as *const () as *const u16),
            &mut module,
        )
    };
    ok.ok().map(|()| module)
}

/// 跨线程移动 COM/内核句柄的载体（调用仍限目标线程；仅转移所有权）。
pub struct SendCell<T>(pub T);
unsafe impl<T> Send for SendCell<T> {}

/// P3-2（审计修复）：DLL **自有线程**的 panic 围栏。COM/FFI 入口有 `guarded`，
/// 但自有线程（管道客户端 / IXDE 重试 / 父进程守望 / Advise / 画刷引用释放）
/// 漏网 panic 原先只会静默死线程——连 velatap.log 都不留一行，现场排障无从
/// 下手。统一包装：panic 记日志后线程退出，**不尝试就地重启**——自愈策略
/// 交给宿主的恢复线（心跳判死 / TaskbarCreated 重建），DLL 侧自愈容易掩盖
/// 真实故障。用法：`.spawn(move || util::run_guarded("名字", move || { … }))`。
pub fn run_guarded<F: FnOnce()>(name: &'static str, f: F) {
    if let Err(payload) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        let msg = payload
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "<non-string panic>".into());
        vlog!("panic in thread {name}: {msg}");
    }
}
