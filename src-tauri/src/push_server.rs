//

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::AppHandle;

/// 事件名：收到一条外部推送（载荷 PushReceivedPayload）。
pub const EVENT_PUSH: &str = "push:received";

const DEFAULT_PORT: u16 = 47310;
const HEADER_LIMIT: usize = 8 * 1024;
/** 单条头部行的字节上限（R-5）：`read_line` 读完整行才返回，无 `\n` 的超长
 *  头可持续分配——用 `take()` 截断单行读取，超限即 431 断开。 */
const MAX_HEADER_LINE: u64 = 4 * 1024;
/** 并发连接线程上限（R-5）：认证在头部读取之后，无上限的每连接一线程是
 *  未认证本地进程的线程/内存放大面。超限直接 503，不 spawn。 */
const MAX_CONN_THREADS: usize = 16;
/** 活跃连接线程计数（到达时 +1 / 线程退出时 -1，含 panic 路径经 Drop）。 */
static ACTIVE_CONNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/** 连接线程配额守卫：确保任何退出路径（含 panic 展开）都归还配额。 */
struct ConnGuard;
impl ConnGuard {
    fn acquire() -> Option<Self> {
        use std::sync::atomic::Ordering;
        // 先读后增的窗口最多让极少数超额线程通过，超限时收紧即可，无需 CAS 循环。
        if ACTIVE_CONNS.load(Ordering::Relaxed) >= MAX_CONN_THREADS {
            return None;
        }
        ACTIVE_CONNS.fetch_add(1, Ordering::Relaxed);
        Some(ConnGuard)
    }
}
impl Drop for ConnGuard {
    fn drop(&mut self) {
        ACTIVE_CONNS.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
}
const BODY_LIMIT: usize = 64 * 1024;
/// 摄取批次的读体上限（规格 §7 第 6 条：整学期课表 + DDL 会超 64KB）。
/// 单路由放宽到 1MB，仍受回环 + token + 16 并发线程封顶约束（最坏 16MB）。
const INGEST_BODY_LIMIT: usize = 1024 * 1024;
const CONFIG_RECHECK_MS: u64 = 2_000;
/** P3-07：单次 read 的上限（保留既有语义）。 */
const READ_TIMEOUT: Duration = Duration::from_secs(5);
/** P3-07：单连接**整体截止时间**（覆盖请求行 / 头 / 体）。旧实现只有「每次
 *  read 5s」：16 条连接每 4.9s 灌 1 字节即可让每次 read 都不超时、却把总时长
 *  拖到无界，长期占满并发名额（未认证本机进程的慢速放大面）。这里给整条连接
 *  一个总预算，每轮读前把 read timeout 收紧到 min(剩余预算, 单次上限)，预算
 *  耗尽即回 408 再关。 */
const CONN_DEADLINE: Duration = Duration::from_secs(15);

/// P3-07：下一轮读应使用的 read timeout（纯函数，单测覆盖）= min(剩余预算,
/// 单次上限)。剩余预算为 0 → None（已到截止时间，调用方回 408）。
fn next_read_timeout(remaining: Duration, per_read_cap: Duration) -> Option<Duration> {
    if remaining.is_zero() {
        return None;
    }
    Some(remaining.min(per_read_cap))
}

/// P3-07：每轮读前按剩余预算收紧 socket 的 read timeout。返回 false = 预算已
/// 耗尽（调用方回 408 再关连接）。设置失败不致命（沿用上一次超时值）。
fn arm_read_timeout(stream: &TcpStream, deadline: Instant) -> bool {
    let remaining = deadline.saturating_duration_since(Instant::now());
    match next_read_timeout(remaining, READ_TIMEOUT) {
        Some(t) => {
            let _ = stream.set_read_timeout(Some(t));
            true
        }
        None => {
            // 预算耗尽：给个极短超时兜底（防调用方漏判后仍阻塞），报 false。
            let _ = stream.set_read_timeout(Some(Duration::from_millis(1)));
            false
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushReceivedPayload {
    pub title: String,
    pub body: String,
    pub source: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PushConfig {
    enabled: bool,
    port: u16,
    /// 日程摄取端点开关（默认关，独立于推送开关：摄取能写用户数据，
    /// 风险高于 notify，规格 §7 第 3 条）。
    ingest_enabled: bool,
}

impl Default for PushConfig {
    fn default() -> Self {
        PushConfig {
            enabled: false,
            port: DEFAULT_PORT,
            ingest_enabled: false,
        }
    }
}

/// 端口钳制：1–65535 之外的值回默认（设置层前端已钳，这里兜底）。
fn sanitize_port(v: Option<i64>) -> u16 {
    match v {
        Some(p) if (1..=65535).contains(&p) => p as u16,
        _ => DEFAULT_PORT,
    }
}

/// 从设置镜像读推送配置（读失败回默认：关）。字段名即线协议，改名需同步
/// settings-store 的 notifications 切片。A-4：读取收敛到 settings_mirror。
fn read_config(app: &AppHandle) -> PushConfig {
    let n = crate::settings_mirror::view(app).notifications;
    PushConfig {
        enabled: n.push_enabled,
        port: sanitize_port(n.push_port),
        ingest_enabled: n.ingest_enabled,
    }
}

/// 摄取开关的进程级缓存（R5-07）。
///
/// 此前 `read_config(app).ingest_enabled` 作为 `authorize_request` 的实参**在
/// 鉴权之前**求值：本机任意进程（16 并发上限内）不带 token 打一次请求，就
/// 换到一次 `read_db.acquire()` + `SettingsRepo::get` + 镜像 JSON 解析。其余
/// 字段早已由监视线程缓存成 `last_config`，唯独这一项每请求直读。改为监视线程
/// 每次配置复查（≤2s）刷新本原子，连接线程只读原子。
/// `CACHE_UNSET = 监视线程尚未刷新过`：此时退回直读，语义不降级。
static INGEST_ENABLED_CACHE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
const INGEST_CACHE_UNSET: u8 = 0;
const INGEST_CACHE_OFF: u8 = 1;
const INGEST_CACHE_ON: u8 = 2;

/// 缓存值 → 是否启用摄取端点（`UNSET` 时用 `fresh` 直读兜底；纯函数，单测覆盖）。
fn ingest_gate_decision(cached: u8, fresh: impl FnOnce() -> bool) -> bool {
    match cached {
        // 监视线程尚未刷新过（spawn 失败 / 首拍未到）：退回直读，语义不降级。
        INGEST_CACHE_UNSET => fresh(),
        INGEST_CACHE_ON => true,
        _ => false,
    }
}

fn ingest_enabled_now(app: &AppHandle) -> bool {
    ingest_gate_decision(
        INGEST_ENABLED_CACHE.load(std::sync::atomic::Ordering::Relaxed),
        || read_config(app).ingest_enabled,
    )
}

/// 把监视线程刚读到的配置写进缓存（启用/关闭都记，避免每次回退直读）。
fn cache_ingest_enabled(enabled: bool) {
    INGEST_ENABLED_CACHE.store(
        if enabled {
            INGEST_CACHE_ON
        } else {
            INGEST_CACHE_OFF
        },
        std::sync::atomic::Ordering::Relaxed,
    );
}

// 设置页持久化镜像后，监视线程 ≤2s 内按新配置重建监听（无独立命令面）。
fn emit_push(app: &AppHandle, payload: &PushReceivedPayload) {
    use tauri::Emitter;
    let _ = app.emit_filter(EVENT_PUSH, payload, |win| match win {
        tauri::EventTarget::WebviewWindow { label }
        | tauri::EventTarget::Webview { label }
        | tauri::EventTarget::Window { label }
        | tauri::EventTarget::AnyLabel { label } => {
            label == "settings" || label.starts_with("widget-")
        }
        _ => false,
    });
}

/// 回写响应（JSON，绝大多数端点）。
fn respond(stream: &mut TcpStream, status: u16, reason: &str, body: &str) {
    respond_as(stream, status, reason, "application/json", body);
}

/// 回写响应（自定义 Content-Type）：`/api/ingest/guide` 回 markdown，让外部
/// Agent 直接把响应体当说明读，不必再解一层 JSON。
/// `body.len()` 是 UTF-8 字节数——Content-Length 要的正是字节数，中文不虚高。
fn respond_as(stream: &mut TcpStream, status: u16, reason: &str, content_type: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

/// 本进程推送 token（64 hex，两个 v4 UUID 拼接）。进程内单例，**纯生成**
/// ——落盘改由 [`write_token_file`] 在监视线程绑定成功时做（R5-08：示例里的
/// 端口必须写**实际生效端口**，生成函数拿不到它；顺带把文件 IO 挪出请求路径，
/// 见 R5-07）。
fn push_token_value() -> &'static str {
    use std::sync::OnceLock;
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| {
        format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        )
    })
}

/// token 文件正文（token + 示例命令 + 安全边界说明）。`port` 是**实际生效
/// 端口**，不是默认端口（R5-08；纯函数，单测覆盖）。
fn token_file_body(token: &str, port: u16) -> String {
    format!(
        "{token}\n# Vela 本地推送入口 token（D-2）。用法：\n#   curl -H \"Authorization: Bearer {token}\" -d '{{\"title\":\"t\"}}' http://127.0.0.1:{port}/api/notify\n# token 随进程重启轮换，本文件每次启用 / 改端口时重写。\n# 安全边界：token 防浏览器跨站与其它用户，**不防同一用户下的其它进程**。\n"
    )
}

/// 把 token 写入 `<vela_data_dir>/push-token`（覆盖写，外部转发工具读该文件
/// 取值）。示例命令的端口用**实际生效端口**——此前恒写 `DEFAULT_PORT`，
/// 用户改了端口后照抄示例必然连不上（R5-08）。
///
/// P1-12：
///  - 目录改走 [`crate::vela_data_dir`]——此前直接用 `app_data_dir()`，debug
///    构建会把 token 写进**正式**数据目录（与 `-dev` 隔离约定不符），且与
///    数据库/备份不同目录，排查时容易拿错。
///  - **安全边界诚实化**：本文件挡的是「浏览器跨站请求」与「其它用户」，
///    **不挡同一用户下的其它进程**——那些进程与 Vela 同 SID，任何 ACL
///    （包括仅授权当前用户）对它们都是放行的。因此高价值端点
///    （`/api/dispatch`、`/api/ingest/plan`）的"谁在调用"只能靠 UI 授权或
///    进程级校验（命名管道 + 调用方 PID 校验）解决，文件权限解决不了。
fn write_token_file(app: &AppHandle, port: u16) {
    let Ok(dir) = crate::vela_data_dir(app) else {
        return;
    };
    let path = dir.join("push-token");
    let content = token_file_body(push_token_value(), port);
    if let Err(e) = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&path, content)) {
        log::warn!("push_server: 写 token 文件失败（{}）: {e}", path.display());
    } else {
        // P1-12：把文件 DACL 收紧到「仅当前用户 + 仅本机」。
        // 默认继承的 DACL 含 Users/Everyone 读权限，同机其它账户
        // （以及以其它用户身份运行的服务）可以直接读到 token。
        // 注意边界：同用户下的其它进程与 Vela 同 SID，任何 ACL 都
        // 放行它们——那类风险只能靠「UI 授权 / 命名管道校验调用方」
        // 解决，不是文件权限能覆盖的。
        restrict_file_to_current_user(&path);
    }
}

/// P1-12：把文件的 DACL 重写为仅「当前用户完全控制」。失败只告警——token
/// 本就会随进程重启轮换，且真正的强约束在端点侧（Host/Origin/token 三重校验）。
#[cfg(windows)]
fn restrict_file_to_current_user(path: &std::path::Path) {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
    use windows::Win32::Security::Authorization::GRANT_ACCESS;
    use windows::Win32::Security::Authorization::{
        SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, SE_FILE_OBJECT, TRUSTEE_IS_SID,
        TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows::Win32::Security::{
        GetTokenInformation, TokenUser, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_QUERY,
    };
    use windows::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let wide: Vec<u16> = {
        use std::os::windows::ffi::OsStrExt;
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };

    // SAFETY：所有句柄在函数返回前关闭；SID 缓冲由 LocalAlloc 分配，用后 LocalFree。
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            log::debug!("push_server: OpenProcessToken 失败，跳过 ACL 收紧");
            return;
        }
        // 两段式取 TokenUser：先问长度（预期失败），再按长度分配。
        let mut len: u32 = 0;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut len);
        if len == 0 {
            let _ = CloseHandle(token);
            return;
        }
        let mut buf = vec![0u8; len as usize];
        let ok = GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            len,
            &mut len,
        )
        .is_ok();
        let _ = CloseHandle(token);
        if !ok {
            log::debug!("push_server: GetTokenInformation 失败，跳过 ACL 收紧");
            return;
        }
        // TOKEN_USER 的首字段就是 SID_AND_ATTRIBUTES，按布局读出 SID 指针。
        let token_user = &*(buf.as_ptr() as *const windows::Win32::Security::TOKEN_USER);
        let sid = token_user.User.Sid;

        let entries = [EXPLICIT_ACCESS_W {
            grfAccessPermissions: FILE_ALL_ACCESS.0,
            grfAccessMode: GRANT_ACCESS,
            // 文件不是容器：不继承。
            grfInheritance: windows::Win32::Security::ACE_FLAGS(0),
            Trustee: TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation:
                    windows::Win32::Security::Authorization::MULTIPLE_TRUSTEE_OPERATION(0),
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_USER,
                ptstrName: PWSTR(sid.0 as *mut u16),
            },
        }];
        let mut new_acl: *mut windows::Win32::Security::ACL = std::ptr::null_mut();
        if SetEntriesInAclW(Some(&entries), None, &mut new_acl).0 != 0 {
            log::debug!("push_server: SetEntriesInAclW 失败，跳过 ACL 收紧");
            return;
        }
        // PROTECTED：切断从父目录继承的 ACE（否则 Users/Everyone 继承项仍在）。
        let rc = SetNamedSecurityInfoW(
            PCWSTR(wide.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(new_acl as *const _),
            None,
        );
        if rc.0 != 0 {
            log::warn!(
                "push_server: 收紧 push-token ACL 失败（Win32 错误 {}）",
                rc.0
            );
        }
        if !new_acl.is_null() {
            let _ = LocalFree(Some(HLOCAL(new_acl as *mut core::ffi::c_void)));
        }
    }
}

#[cfg(not(windows))]
fn restrict_file_to_current_user(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

/// Host 头只接受回环（127.0.0.1 / localhost / [::1] / ::1，端口任意）。
fn host_is_loopback(host: &str) -> bool {
    let host = host.trim();
    // IPv6 字面量 Host 必须用方括号：`[::1]` 或 `[::1]:port`。先剥方括号再判
    // 回环——此前无条件 `rsplit_once(':')` 会把 `[::1]` 切成 `[:`、裸 `::1` 切成
    // `::`，两者都匹配不上白名单而误拒（fail-closed，仅 IPv6 回环不可用）。
    if let Some(rest) = host.strip_prefix('[') {
        return matches!(rest.split_once(']'), Some((addr, _)) if addr == "::1");
    }
    if matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return true;
    }
    // hostname / IPv4 带端口形态：剥掉最后一段 `:port` 再判。
    matches!(
        host.rsplit_once(':'),
        Some(("127.0.0.1", _)) | Some(("localhost", _))
    )
}

/// Origin 存在时必须是回环源（浏览器跨站请求会被Origin暴露）。
fn origin_allowed(origin: &str) -> bool {
    let rest = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
        .unwrap_or(origin);
    host_is_loopback(rest)
}

/// D-2 附带收敛：常量时间字符串相等比较。逐字节 XOR 累加、长度差并入
/// 结果，发现差异后仍消费完全部输入——比较耗时只与输入长度相关，与内容
/// 及首个差异位置无关。严格说回环监听下时序侧信道不可利用（本机攻击者
/// 本就能读 token 文件），这里只是顺手把 `!=` 收敛为不泄漏比较进度的实现。
fn constant_time_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    // 差异累加到 usize：长度异或若截断成 u8 会丢信息（如 0 与 256 恰好
    // 清零）；循环里越界侧取 0，多出的非零字节仍会贡献差异，双保险判等。
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or(0) as usize;
        let y = b.get(i).copied().unwrap_or(0) as usize;
        diff |= x ^ y;
    }
    diff == 0
}

/// E-11：请求命中的业务路由（authorize_request 全部校验通过后给出）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Route {
    /// POST /api/notify：外部推送 → emit `push:received`。
    Notify,
    /// POST /api/dispatch：远程控制面 → shortcuts::dispatch 白名单。
    Dispatch,
    /// POST /api/ingest/plan：日程批次 → 登记计划 + emit `ingest:plan`。
    IngestPlan,
    /// POST /api/ingest/commit：按 planId 查询人工确认后的处置结果。
    IngestCommit,
    /// GET /api/ingest/schema：批次形状自描述（只读 GET 路由之一）。
    IngestSchema,
    /// GET /api/ingest/guide：接入说明自描述（只读 GET 路由之一）。
    IngestGuide,
}

/// 该路由的读体上限（摄取批次放宽，见 INGEST_BODY_LIMIT）。
fn body_limit(route: Route) -> usize {
    match route {
        Route::IngestPlan => INGEST_BODY_LIMIT,
        // 自描述端点无请求体：带体直接 413，省得为 GET 开一条读体分支。
        Route::IngestSchema | Route::IngestGuide => 0,
        _ => BODY_LIMIT,
    }
}

/// E-11：单请求「校验+路由+解析」的决策结果。handle_conn 只按决策执行
/// IO 副作用（回写响应 / dispatch / emit），纯逻辑全部收敛在
/// authorize_request 与 handle_body 两个可表驱动测试的纯函数里。
#[derive(Debug, PartialEq)]
enum RequestDecision {
    /// 直接回写该状态行与 JSON 体（校验失败 / 载荷非法）。
    Reject(u16, &'static str, &'static str),
    /// 需要回传具体原因的拒绝（批次信封校验的首个错误，体已是合法 JSON）。
    RejectWith(u16, &'static str, String),
    /// /api/dispatch 白名单命中：dispatch(action) 后回 200。
    Dispatch(String),
    /// /api/notify 合法载荷：emit `push:received` 后回 200。
    Notify(PushReceivedPayload),
    /// /api/ingest/plan 信封合法：登记计划并 emit `ingest:plan` 后回 200。
    IngestPlan(crate::schedule_ingest::IngestEnvelope),
    /// /api/ingest/commit：查询该计划的处置结果（202 / 200 / 410）。
    IngestCommit(String),
    /// /api/ingest/schema：回批次形状自描述（编译期嵌入的 schema 文件）。
    IngestSchema,
    /// /api/ingest/guide：回接入说明（编译期嵌入的 guide 文件）。
    IngestGuide,
}

/// handle_conn 从请求行与头块解出的请求头上下文（授权校验的全部输入）。
/// 收成一个结构而非逐项传参：参数表过长既难读也难扩展，且这组字段本就是
/// 「同一次请求」的原子描述。
struct RequestHead<'a> {
    method: &'a str,
    path: &'a str,
    auth_header: &'a str,
    host_header: &'a str,
    origin_header: &'a str,
    content_length: Option<usize>,
}

/// E-11：读体之前的校验与路由（纯函数，从 handle_conn 原样抽出，检查
/// 顺序保持不变：host → origin → token → method → 路由 → Content-Length
/// 上限——token 先于方法/路由，未认证请求不泄漏任何业务分支信息）。
/// Ok = 命中路由、继续读体；Err = 直接回写的 (状态码, reason, JSON 体)。
fn authorize_request(
    head: &RequestHead,
    expected_token: &str,
    ingest_enabled: bool,
) -> Result<Route, (u16, &'static str, &'static str)> {
    if !host_is_loopback(head.host_header) {
        return Err((403, "Forbidden", "{\"ok\":false,\"error\":\"host\"}"));
    }
    if !head.origin_header.is_empty() && !origin_allowed(head.origin_header) {
        return Err((403, "Forbidden", "{\"ok\":false,\"error\":\"origin\"}"));
    }
    if !constant_time_eq(head.auth_header, expected_token) {
        return Err((
            401,
            "Unauthorized",
            "{\"ok\":false,\"error\":\"token（见 <appdata>/push-token）\"}",
        ));
    }
    // 方法：默认只认 POST；例外是两个只读自描述端点（schema / guide）的 GET。
    // 方法校验仍留在路由之前——未认证请求不该因方法不同看到不同分支信息。
    let path = head.path.trim_end_matches('/');
    let is_describe_get =
        head.method == "GET" && matches!(path, "/api/ingest/schema" | "/api/ingest/guide");
    if head.method != "POST" && !is_describe_get {
        return Err((405, "Method Not Allowed", "{\"ok\":false}"));
    }
    // E-16：精确段匹配——`starts_with` 会把 `/api/notifyX` 之类同前缀路径
    // 也放行业务分支；只接受裸路径（可选尾斜杠）。
    let route = match path {
        "/api/notify" => Route::Notify,
        "/api/dispatch" => Route::Dispatch,
        "/api/ingest/plan" => Route::IngestPlan,
        "/api/ingest/commit" => Route::IngestCommit,
        "/api/ingest/schema" => Route::IngestSchema,
        "/api/ingest/guide" => Route::IngestGuide,
        _ => return Err((404, "Not Found", "{\"ok\":false}")),
    };
    // 自描述端点只读，POST 过来同样是方法不对。
    if matches!(route, Route::IngestSchema | Route::IngestGuide) && head.method != "GET" {
        return Err((405, "Method Not Allowed", "{\"ok\":false}"));
    }
    // 摄取开关默认关：能写用户数据，风险高于 notify，故独立门控
    // （规格 §7 第 3 条）。关态下不泄漏「路由存在与否」以外的信息。
    if matches!(
        route,
        Route::IngestPlan | Route::IngestCommit | Route::IngestSchema | Route::IngestGuide
    ) && !ingest_enabled
    {
        return Err((
            403,
            "Forbidden",
            "{\"ok\":false,\"error\":\"ingest disabled\"}",
        ));
    }
    if head.content_length.unwrap_or(0) > body_limit(route) {
        return Err((413, "Payload Too Large", "{\"ok\":false}"));
    }
    Ok(route)
}

/// 摄取信封三个字符串字段的长度上限（第十一轮审查 P0-3）。
///
/// 三方同值契约：**必须**与 `docs/specs/ingest-schema.json` 的 `maxLength`
/// 以及前端 `src/domain/schedule-ingest.ts` 的 zod `.max()` 一致。改任一侧都要
/// 同步另两侧 —— `schedule_ingest::tests::schema_json_matches_envelope_contract`
/// 会比对 schema 与本组常量，挡住单侧漂移。
pub const SOURCE_MAX_LEN: usize = 100;
pub const BATCH_ID_MAX_LEN: usize = 200;
pub const TIMEZONE_MAX_LEN: usize = 64;

/// 批次信封校验（规格 §6「批次形状非法 → 整体 400，返回首个校验错误」）。
///
/// 只钉信封层：`version` / `source` / `batchId` / `timezone` / `items` 的必填
/// 与类型、顶层未知字段、以及「含 course 则 timetable 必填」。条目级语义
/// （枚举白名单、节次范围、日期是否存在、时区是否合法、`semesterStart` 是否
/// 周一）由前端 `src/domain/schedule-ingest.ts` 的 zod 契约负责——单一事实
/// 来源在前端，这里不重复实现，避免两份校验各改各的而漂移。
///
/// 例外：三个字符串字段的**长度上限与单行归一化**在此层也做（第十一轮审查
/// P0-3）。它们既是入库的命名空间前缀（`mirrorId = "<source>:<externalId>"`），
/// 又会进日志与通知卡片渲染，属安全边界而非条目语义，故就地钉住并与前端 zod
/// 保持同值。修改任一侧上限时须同步另一侧。
fn parse_ingest_envelope(
    v: &serde_json::Value,
) -> Result<crate::schedule_ingest::IngestEnvelope, String> {
    const ALLOWED: [&str; 6] = [
        "version",
        "source",
        "batchId",
        "timezone",
        "timetable",
        "items",
    ];
    let Some(obj) = v.as_object() else {
        return Err("body 必须是 JSON 对象".into());
    };
    for key in obj.keys() {
        if !ALLOWED.contains(&key.as_str()) {
            return Err(format!("未知字段 {key}"));
        }
    }
    if obj.get("version").and_then(|x| x.as_i64()) != Some(1) {
        return Err("version 必须为 1".into());
    }
    // 第十一轮审查 P0-3：信封字段必须与前端 zod 同口径收敛（max 长度见各调用
    // 点，对齐 src/domain/schedule-ingest.ts 的 source=100/batchId=200/timezone=64）。
    //
    // 此前这三个字段只过滤空串，既无长度上限也无归一化，而**同文件**的
    // /api/notify 分支（:500-512）每个字段都过了 normalize_single_line ——
    // 口径不一致说明是遗漏。后果有二：
    //   ① 日志注入：投递方可在 source 里塞 `\n<伪造日志行>`，而 logging.rs 是
    //      直接 format! + writeln! 落盘无转义，审计线索可被污染；
    //   ② UI 布局破坏：source 会经 emit_plan 渲染进通知卡片（"来自 {source}"），
    //      React 虽转义了 HTML，但 1MB 级字符串会撑爆卡片布局。
    //
    // 注意顺序：先归一化再判空/判长——`normalize_single_line` 会把纯控制字符
    // 与空白折叠成空串，所以 `"   "` 这类载荷在归一化后才是真正的「必填缺失」。
    //
    // 上限用常量而非字面量：`schedule_ingest.rs` 的 schema 对账用例引用它们，
    // 三方（Rust / ingest-schema.json / 前端 zod）改任一侧都会被那条用例挡下。
    let str_field = |name: &str, max_len: usize| -> Result<String, String> {
        let raw = obj
            .get(name)
            .and_then(|x| x.as_str())
            .ok_or_else(|| format!("{name} 必填且须为非空字符串"))?;
        let normalized = crate::sysnotify::normalize_single_line(raw);
        if normalized.is_empty() {
            return Err(format!("{name} 必填且须为非空字符串"));
        }
        // 按字符数而非字节数判定，与 zod 的 string().max() 语义一致（zod 数的是
        // UTF-16 码元，此处按 char 计；对 ASCII 完全相同，中文等长文本仅更宽松）。
        if normalized.chars().count() > max_len {
            return Err(format!("{name} 超长（上限 {max_len} 字符）"));
        }
        Ok(normalized)
    };
    let source = str_field("source", SOURCE_MAX_LEN)?;
    let batch_id = str_field("batchId", BATCH_ID_MAX_LEN)?;
    let timezone = str_field("timezone", TIMEZONE_MAX_LEN)?;
    let Some(items) = obj.get("items").and_then(|x| x.as_array()) else {
        return Err("items 必须是数组".into());
    };
    if items.is_empty() {
        return Err("items 不能为空".into());
    }
    let has_course = items
        .iter()
        .any(|it| it.get("kind").and_then(|k| k.as_str()) == Some("course"));
    let timetable = obj.get("timetable");
    if has_course && timetable.is_none() {
        return Err("timetable: 含 course 条目时必填".into());
    }
    if let Some(t) = timetable {
        if !t.is_object() {
            return Err("timetable 必须是对象".into());
        }
    }
    Ok(crate::schedule_ingest::IngestEnvelope {
        source,
        batch_id,
        timezone,
        timetable: timetable.cloned(),
        items: serde_json::Value::Array(items.clone()),
    })
}

/// E-11：读体之后的解析与业务分支（纯函数，从 handle_conn 原样抽出）：
/// JSON 解析、[INGEST] 信封校验、[DISPATCH] 动作白名单、notify 载荷规范化与
/// 空载荷检查。不做任何 IO——emit / dispatch / 回响应由 handle_conn 按决策执行。
fn handle_body(route: Route, body: &[u8]) -> RequestDecision {
    // [INGEST] 自描述端点无请求体：直接回编译期嵌入的文件，让调用方（外部 Agent）
    // 自己拉——schema 给字段形状、guide 给整条链路的用法，不必人工把规格书或
    // 提示词塞进它的上下文。
    match route {
        Route::IngestSchema => return RequestDecision::IngestSchema,
        Route::IngestGuide => return RequestDecision::IngestGuide,
        _ => {}
    }
    let parsed: Result<serde_json::Value, _> = serde_json::from_slice(body);

    // [INGEST] 日程批次信封校验（规格 §6「批次形状非法 → 整体 400」）。
    if route == Route::IngestPlan {
        let Some(v) = parsed.as_ref().ok() else {
            return RequestDecision::Reject(
                400,
                "Bad Request",
                "{\"ok\":false,\"error\":\"bad json\"}",
            );
        };
        return match parse_ingest_envelope(v) {
            Ok(env) => RequestDecision::IngestPlan(env),
            // 原因里可能含调用方给的字段名：经 serde_json 组装，杜绝拼接注入。
            Err(msg) => RequestDecision::RejectWith(
                400,
                "Bad Request",
                serde_json::json!({ "ok": false, "error": msg }).to_string(),
            ),
        };
    }
    if route == Route::IngestCommit {
        let plan_id = parsed
            .as_ref()
            .ok()
            .and_then(|v| v.get("planId"))
            .and_then(|x| x.as_str())
            .unwrap_or("");
        if plan_id.is_empty() {
            return RequestDecision::Reject(
                400,
                "Bad Request",
                "{\"ok\":false,\"error\":\"planId 必填\"}",
            );
        }
        return RequestDecision::IngestCommit(plan_id.to_string());
    }

    //
    if route == Route::Dispatch {
        const DISPATCH_ACTIONS: [&str; 7] = [
            "toggle-pomodoro",
            "toggle-layer",
            "show-settings",
            "new-task",
            "toggle-palette",
            "toggle-dock",
            "open-dock-panel",
        ];
        let action = parsed
            .as_ref()
            .ok()
            .and_then(|v| v.get("action"))
            .and_then(|a| a.as_str())
            .unwrap_or("");
        if !DISPATCH_ACTIONS.contains(&action) {
            return RequestDecision::Reject(
                400,
                "Bad Request",
                "{\"ok\":false,\"error\":\"unknown action\"}",
            );
        }
        return RequestDecision::Dispatch(action.to_string());
    }

    match parsed {
        Ok(v) => {
            let title = v
                .get("title")
                .and_then(|t| t.as_str())
                .map(crate::sysnotify::normalize_single_line)
                .unwrap_or_default();
            let body = v
                .get("body")
                .or_else(|| v.get("subtitle"))
                .and_then(|t| t.as_str())
                .map(crate::sysnotify::normalize_single_line)
                .unwrap_or_default();
            let source = v
                .get("source")
                .or_else(|| v.get("kind"))
                .and_then(|t| t.as_str())
                .map(crate::sysnotify::normalize_single_line)
                .unwrap_or_else(|| "push".to_string());
            if title.is_empty() && body.is_empty() {
                return RequestDecision::Reject(
                    400,
                    "Bad Request",
                    "{\"ok\":false,\"error\":\"empty\"}",
                );
            }
            RequestDecision::Notify(PushReceivedPayload {
                title,
                body,
                source,
            })
        }
        Err(_) => {
            RequestDecision::Reject(400, "Bad Request", "{\"ok\":false,\"error\":\"bad json\"}")
        }
    }
}

/// 请求头块累积出的字段（handle_conn 逐行喂 [`apply_header_line`]）。
/// 与 [`RequestHead`] 分开：后者是授权校验的借用视图，这里是读行过程中的
/// 累积态（多出 `expect_continue` 这类与授权无关的字段）。
#[derive(Default)]
struct HeaderFields {
    content_length: Option<usize>,
    auth_header: String,
    host_header: String,
    origin_header: String,
    /// RM-08：`Expect: 100-continue`（值可逗号分隔，大小写不敏感）。
    expect_continue: bool,
}

/// 单行头部的归类（纯函数）：认出 Content-Length / 认证 / Host / Origin /
/// Expect，其余头忽略。抽成函数以便对 100-continue 等做表驱动测试。
fn apply_header_line(fields: &mut HeaderFields, line: &str) {
    let trimmed = line.trim_end();
    if let Some((k, v)) = trimmed.split_once(':') {
        let k = k.trim();
        let v = v.trim();
        if k.eq_ignore_ascii_case("content-length") {
            fields.content_length = v.parse::<usize>().ok();
        } else if k.eq_ignore_ascii_case("authorization") {
            fields.auth_header = v.to_string();
        } else if k.eq_ignore_ascii_case("x-push-token") {
            fields.auth_header = format!("Bearer {v}");
        } else if k.eq_ignore_ascii_case("host") {
            fields.host_header = v.to_string();
        } else if k.eq_ignore_ascii_case("origin") {
            fields.origin_header = v.to_string();
        } else if k.eq_ignore_ascii_case("expect") {
            fields.expect_continue |= expects_continue(v);
        }
    }
}

/// `Expect` 头是否含 `100-continue`（RFC 9110 允许逗号分隔的期望列表，
/// 大小写不敏感；只有 100-continue 是有定义的）。
fn expects_continue(value: &str) -> bool {
    value
        .split(',')
        .any(|tok| tok.trim().eq_ignore_ascii_case("100-continue"))
}

/// RM-08：读体前是否要先回 `HTTP/1.1 100 Continue`——只在鉴权通过、且确实
/// 有体可读时回。失败分支（401/403/404/405/413）早已回终态响应，不发 100，
/// 客户端据此不会再把体推上来。
fn should_send_continue(expect_continue: bool, body_len: usize) -> bool {
    expect_continue && body_len > 0
}

/// 读一行请求头/请求行的结果分类（P3-09，纯函数，表驱动测试）。
#[derive(Debug, PartialEq, Eq)]
enum LineRead {
    /// 对端已断开（读到 0 字节）：没有对象可回响应。
    Eof,
    /// 读到 n 字节（n > 0）。
    Read(usize),
    /// 读错误：`InvalidData`（行内有非 UTF-8 字节）/ 超时 / IO 错。这是
    /// 「请求本身坏了」，必须回响应而不是静默关连接。
    Broken,
}

fn classify_line_read(result: std::io::Result<usize>) -> LineRead {
    match result {
        Ok(0) => LineRead::Eof,
        Ok(n) => LineRead::Read(n),
        Err(_) => LineRead::Broken,
    }
}

/// 读失败时的响应（P3-07，纯函数，单测覆盖）：整体预算已耗尽按 408（慢滴
/// 超时），否则维持 P3-09 的 400 坏请求口径（非 UTF-8 编码等）。
fn broken_read_response(deadline_hit: bool) -> (u16, &'static str, &'static str) {
    if deadline_hit {
        (
            408,
            "Request Timeout",
            "{\"ok\":false,\"error\":\"request timeout\"}",
        )
    } else {
        (
            400,
            "Bad Request",
            "{\"ok\":false,\"error\":\"invalid request encoding\"}",
        )
    }
}

/// 处理单连接：读请求行 + 头 + 体，解析 JSON，emit 事件，回响应。
fn handle_conn(app: &AppHandle, mut stream: TcpStream) {
    // P3-07：整体截止时间（单调 Instant，墙钟回拨不影响）。每轮读前按剩余
    // 预算收紧 read timeout，预算耗尽回 408 再关——堵「每 4.9s 灌 1 字节」
    // 的慢滴占满并发名额；单次 5s 上限、行长/总量上限与鉴权顺序均保留。
    let deadline = Instant::now() + CONN_DEADLINE;
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(READ_TIMEOUT));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    // 预算耗尽的统一出口（408 后随函数返回关连接）。
    let respond_timeout = |stream: &mut TcpStream| {
        respond(
            stream,
            408,
            "Request Timeout",
            "{\"ok\":false,\"error\":\"request timeout\"}",
        );
    };

    // N-11：请求行同样经 take() 封顶——R-5 只封了头部行，`read_line` 要读到
    // \n 才返回，未认证的本机进程可在 5s 读超时窗口内无换行持续灌入，String
    // 无界增长（回环带宽下单连接可达数百 MB），×16 线程封顶放大为内存 DoS。
    // 超限回 431 断开，复用头部单行的判定语义。
    let mut request_line = String::new();
    if !arm_read_timeout(&stream, deadline) {
        respond_timeout(&mut stream);
        return;
    }
    let rl_n = match classify_line_read(
        reader
            .by_ref()
            .take(MAX_HEADER_LINE)
            .read_line(&mut request_line),
    ) {
        // 对端已断开：没有对象可以回应。
        LineRead::Eof => return,
        // P3-09：非 UTF-8（`InvalidData`）等读错误不是「对端已断开」——此前
        // 与 EOF 一起 `return`，客户端只能挂到超时。按坏请求回 400 再关连接
        // （兑现文件头「任何分支都保证回响应」）。
        // P3-07：读超时若因整体预算收紧触发，按 408 而非 400。
        LineRead::Broken => {
            let (s, r, b) = broken_read_response(Instant::now() >= deadline);
            respond(&mut stream, s, r, b);
            return;
        }
        LineRead::Read(n) => n,
    };
    if rl_n as u64 >= MAX_HEADER_LINE && !request_line.ends_with('\n') {
        respond(
            &mut stream,
            431,
            "Request Header Fields Too Large",
            "{\"ok\":false}",
        );
        return;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    // 头部：读到空行；总字节上限 HEADER_LIMIT，单行经 take() 截断（R-5）。
    // 同时收集认证/来源头（D-2）与 Expect（RM-08）。
    let mut fields = HeaderFields::default();
    let mut header_bytes = 0usize;
    loop {
        // P3-07：每轮头部行读取前收紧 read timeout；预算耗尽回 408 再关。
        if !arm_read_timeout(&stream, deadline) {
            respond_timeout(&mut stream);
            return;
        }
        let mut line = String::new();
        let n = match classify_line_read(reader.by_ref().take(MAX_HEADER_LINE).read_line(&mut line))
        {
            LineRead::Eof => return,
            // P3-09：与请求行同一口径——头部里有非 UTF-8 字节是坏请求，
            // 回 400 而不是静默断连。P3-07：预算耗尽触发的读超时按 408。
            LineRead::Broken => {
                let (s, r, b) = broken_read_response(Instant::now() >= deadline);
                respond(&mut stream, s, r, b);
                return;
            }
            LineRead::Read(n) => n,
        };
        // take() 截断（读满上限且行未终结）= 单行超限，直接 431 断开。
        if n as u64 >= MAX_HEADER_LINE && !line.ends_with('\n') {
            respond(
                &mut stream,
                431,
                "Request Header Fields Too Large",
                "{\"ok\":false}",
            );
            return;
        }
        header_bytes += n;
        if header_bytes > HEADER_LIMIT {
            respond(
                &mut stream,
                431,
                "Request Header Fields Too Large",
                "{\"ok\":false}",
            );
            return;
        }
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            break;
        }
        // 归类收敛到纯函数（RM-08 顺带把 Expect 一并收进 HeaderFields）。
        apply_header_line(&mut fields, trimmed);
    }

    // D-2 / E-11：读体前的校验+路由收敛到 authorize_request（检查顺序与原
    // 内联实现一致），handle_conn 只保留 IO。token 在此提前取用：push_token 是
    // 进程级 OnceLock（纯内存，不再做文件 IO，见 R5-07/08）。摄取开关取监视线程
    // 维护的缓存值——此前 `read_config(app).ingest_enabled` 作为实参在鉴权
    // 之前求值，未认证请求也能换到一次 SQLite 读 + 镜像解析（R5-07）。
    let expected_token = format!("Bearer {}", push_token_value());
    let route = match authorize_request(
        &RequestHead {
            method,
            path,
            auth_header: &fields.auth_header,
            host_header: &fields.host_header,
            origin_header: &fields.origin_header,
            content_length: fields.content_length,
        },
        &expected_token,
        ingest_enabled_now(app),
    ) {
        Ok(route) => route,
        Err((status, reason, body)) => {
            respond(&mut stream, status, reason, body);
            return;
        }
    };

    let len = fields.content_length.unwrap_or(0);
    // RM-08：curl 对 >1KB 的请求默认带 `Expect: 100-continue` 并等 1s 才发体
    // ——此前一律忽略该头，每次大请求固定多等一个超时。鉴权通过后先回 100，
    // 客户端立刻发体；失败分支上面已回终态，不再发。
    if should_send_continue(fields.expect_continue, len) {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
        let _ = stream.flush();
    }
    let mut body_bytes = vec![0u8; len];
    // P3-07：读体是最后一段可被慢滴拉长的 IO——同样先按剩余预算收紧超时；
    // 预算耗尽回 408。read_exact 失败时区分「超时」与「坏体」：命中截止时间
    // 按 408，否则维持既有 400。
    if len > 0 && !arm_read_timeout(&stream, deadline) {
        respond_timeout(&mut stream);
        return;
    }
    if reader.read_exact(&mut body_bytes).is_err() {
        if Instant::now() >= deadline {
            respond_timeout(&mut stream);
        } else {
            respond(&mut stream, 400, "Bad Request", "{\"ok\":false}");
        }
        return;
    }

    //
    match handle_body(route, &body_bytes) {
        // 自描述端点：回嵌入的 schema 文件（已保证是合法 JSON，见 schedule_ingest 测试）。
        RequestDecision::IngestSchema => {
            respond(&mut stream, 200, "OK", crate::schedule_ingest::SCHEMA_JSON);
        }
        // 自描述端点：回嵌入的接入说明（markdown，Agent 可直接当提示词读）。
        RequestDecision::IngestGuide => {
            respond_as(
                &mut stream,
                200,
                "OK",
                "text/markdown; charset=utf-8",
                crate::schedule_ingest::GUIDE_MD,
            );
        }
        RequestDecision::Dispatch(action) => {
            log::info!("push_server: dispatch [{action}]");
            crate::shortcuts::dispatch(app, &action);
            respond(&mut stream, 200, "OK", "{\"ok\":true}");
        }
        RequestDecision::Notify(payload) => {
            log::info!(
                "push_server: received [{}] {}",
                payload.source,
                payload.title
            );
            emit_push(app, &payload);
            respond(&mut stream, 200, "OK", "{\"ok\":true}");
        }
        // 摄取草稿：登记待确认计划并 emit `ingest:plan`（不落盘，见
        // schedule_ingest.rs 头注）。同 batchId 重投按幂等键复用同一计划：
        // 已完结的直接回结果（避免重新弹预览），仍待确认的重发事件（窗口
        // 可能错过了首次 emit，前端按 planId 幂等去重）。
        RequestDecision::IngestPlan(env) => {
            let (payload, reused) = crate::schedule_ingest::register(env);
            if reused {
                if let crate::schedule_ingest::Lookup::Done(o) =
                    crate::schedule_ingest::lookup(&payload.plan_id)
                {
                    log::info!(
                        "push_server: ingest plan 重投（已完结 {}）batch={}",
                        o.status,
                        payload.batch_id
                    );
                    respond(&mut stream, 200, "OK", &outcome_json(&o));
                    return;
                }
            }
            log::info!(
                "push_server: ingest plan [{}] batch={}（reused={}）",
                payload.source,
                payload.batch_id,
                reused
            );
            crate::schedule_ingest::emit_plan(app, &payload);
            respond(
                &mut stream,
                200,
                "OK",
                &serde_json::json!({
                    "ok": true,
                    "planId": payload.plan_id,
                    "batchId": payload.batch_id,
                    "reused": reused,
                    "expiresAt": payload.expires_at,
                })
                .to_string(),
            );
        }
        // 轮询处置结果：202 待人工确认 / 200 已完结 / 410 不存在或已过期。
        RequestDecision::IngestCommit(plan_id) => match crate::schedule_ingest::lookup(&plan_id) {
            crate::schedule_ingest::Lookup::Pending(p) => respond(
                &mut stream,
                202,
                "Accepted",
                &serde_json::json!({
                    "ok": true,
                    "status": "pending",
                    "planId": p.plan_id,
                    "batchId": p.batch_id,
                })
                .to_string(),
            ),
            crate::schedule_ingest::Lookup::Done(o) => {
                respond(&mut stream, 200, "OK", &outcome_json(&o))
            }
            crate::schedule_ingest::Lookup::Unknown => respond(
                &mut stream,
                410,
                "Gone",
                "{\"ok\":false,\"error\":\"unknown or expired planId\"}",
            ),
        },
        RequestDecision::Reject(status, reason, body) => {
            respond(&mut stream, status, reason, body);
        }
        RequestDecision::RejectWith(status, reason, body) => {
            respond(&mut stream, status, reason, &body);
        }
    }
}

/// 已完结计划的 JSON 回显（调用方轮询结果用；字段名即线协议）。
fn outcome_json(o: &crate::schedule_ingest::IngestOutcome) -> String {
    serde_json::json!({
        "ok": true,
        "status": o.status,
        "planId": o.plan_id,
        "batchId": o.batch_id,
        "written": o.written,
        "skipped": o.skipped,
        "error": o.error,
    })
    .to_string()
}

/// RM-07：把一条连接交给工作线程。用 `thread::Builder::spawn`（返回 Result）
/// 而非 `thread::spawn`（失败即 panic，会连同 accept 循环所在的监视线程一起
/// 带走）；失败时回 503 并关闭连接，调用方继续 accept。
///
/// 线程拿的是 `try_clone` 的副本：`Builder::spawn` 失败时闭包（连同其中捕获
/// 的连接）会被 drop，外面无法收回所有权——只有把原句柄留在本线程才能回写
/// 错误响应。Windows 上 `try_clone` 走 `WSADuplicateSocket`，两个描述符各自
/// 独立，本线程的副本随函数返回关闭不影响线程侧连接。
fn dispatch_conn<F>(stream: TcpStream, worker: F)
where
    F: FnOnce(TcpStream) + Send + 'static,
{
    let worker_stream = match stream.try_clone() {
        Ok(s) => s,
        Err(e) => {
            reject_conn_unavailable(stream, &format!("连接句柄复制失败: {e}"));
            return;
        }
    };
    match std::thread::Builder::new()
        .name("push-conn".into())
        .spawn(move || worker(worker_stream))
    {
        // 句柄不 join：连接线程处理完自行结束（与原 spawn 语义一致）。
        Ok(_handle) => {}
        Err(e) => reject_conn_unavailable(stream, &format!("线程 spawn 失败: {e}")),
    }
}

/// 连接线程起不来时的兜底：回 503 并让 stream 在返回时关闭——保证客户端
/// 总能拿到响应而不是被裸断开（与并发配额耗尽分支同一条口径）。
fn reject_conn_unavailable(mut stream: TcpStream, why: &str) {
    log::warn!("push_server: 连接处理线程不可用（{why}），回 503");
    respond(&mut stream, 503, "Service Unavailable", "{\"ok\":false}");
}

pub fn start_push_server(app: AppHandle) {
    // RUST-7（第九轮审查）：监视线程 spawn 失败此前被 .ok() 静默吞掉——
    // 线程资源耗尽时推送服务器（远程通知/指令分发）整体不可用且无痕。
    if let Err(e) = std::thread::Builder::new()
        .name("push-server".into())
        .spawn(move || {
            let mut current: Option<(u16, TcpListener)> = None;
            let mut last_config = PushConfig::default();
            let mut next_recheck = std::time::Instant::now();
            // N-5(P3)：bind 失败去重——同 (端口, 错误串) 只 warn 一次，端口被
            // 长期占用时不随 2s 复查刷屏（此前 ≈4.3 万行/天淹没有效日志）。
            let mut last_bind_err: Option<(u16, String)> = None;
            // P1-2（missed-wakeup）：代数取于 read_config 之前并在每次复查时
            // 刷新——变更若落在「读取之后、进入等待之前」，wait_for_change_since
            // 因代数已前进而立即返回，不再睡满 CONFIG_RECHECK_MS。
            let mut mirror_seen = crate::settings_mirror::generation();
            loop {
                // 配置复查（SQLite 读）每 2s 一次；窗口内只做轻量 accept 轮询。
                if std::time::Instant::now() >= next_recheck {
                    next_recheck =
                        std::time::Instant::now() + Duration::from_millis(CONFIG_RECHECK_MS);
                    mirror_seen = crate::settings_mirror::generation();
                    let cfg = read_config(&app);
                    // R5-07：把摄取开关推进缓存，连接线程不再每请求直读镜像。
                    cache_ingest_enabled(cfg.ingest_enabled);
                    if cfg != last_config {
                        log::info!(
                            "push_server: config -> enabled={} port={}",
                            cfg.enabled,
                            cfg.port
                        );
                        last_config = cfg;
                        current = None; // 关旧监听（drop），下面按需重建。
                    }
                    if !last_config.enabled {
                        current = None;
                        continue;
                    }
                    if current.is_none()
                        || current
                            .as_ref()
                            .map(|(p, _)| *p != last_config.port)
                            .unwrap_or(false)
                    {
                        match TcpListener::bind(("127.0.0.1", last_config.port)) {
                            Ok(l) => {
                                let _ = l.set_nonblocking(true);
                                current = Some((last_config.port, l));
                                last_bind_err = None;
                                log::info!(
                                    "push_server: listening on 127.0.0.1:{}",
                                    last_config.port
                                );
                                // P3-11：启用即预生成 token 文件——此前 token 只在
                                // 首个 HTTP 请求里生成，用户照文档去读文件时还不
                                // 存在，必须先拿错 token 打一次 401 才能拿到值。
                                // R5-08：示例里的端口写实际生效端口（不是默认端口），
                                // 改端口后重建监听会重写该文件。
                                write_token_file(&app, last_config.port);
                            }
                            Err(e) => {
                                // 绑定失败（端口被占等）：退避到下一轮配置复查再试。
                                let sig = (last_config.port, e.to_string());
                                if last_bind_err.as_ref() != Some(&sig) {
                                    log::warn!(
                                        "push_server: bind 127.0.0.1:{} failed: {e}",
                                        last_config.port
                                    );
                                    last_bind_err = Some(sig);
                                }
                                current = None;
                                continue;
                            }
                        }
                    }
                }
                // 非阻塞 accept：批量收割就绪连接（每连接独立线程处理）。
                if let Some((_, listener)) = &current {
                    loop {
                        match listener.accept() {
                            Ok((stream, _addr)) => {
                                // R-5：并发连接线程封顶——认证在头部读取之后，
                                // 无上限 spawn 是未认证本地进程的线程放大面。
                                let Some(guard) = ConnGuard::acquire() else {
                                    let mut s = stream;
                                    respond(&mut s, 503, "Service Unavailable", "{\"ok\":false}");
                                    continue;
                                };
                                let app2 = app.clone();
                                // RM-07：spawn 失败是 Result 而不是 panic——此前用
                                // std::thread::spawn，一次线程/内存耗尽就让整个监视线程
                                // unwind，本地推送入口永久不可用（且无人重建）。
                                dispatch_conn(stream, move |s| {
                                    let _quota = guard;
                                    handle_conn(&app2, s);
                                });
                            }
                            Err(e)
                                if e.kind() == std::io::ErrorKind::WouldBlock
                                    || e.kind() == std::io::ErrorKind::Interrupted =>
                            {
                                break;
                            }
                            Err(e) => {
                                log::warn!("push_server: accept failed: {e}");
                                current = None; // 监听已坏：下一轮重建。
                                break;
                            }
                        }
                    }
                }
                // B-4：禁用态不再 100ms 空醒——等镜像变更即醒（2s 兜底），
                // 醒来立即复查配置；启用态维持 100ms accept 轮询。
                // R-14 评估：启用态的 100ms 轮询保留（10 次/秒的空 accept 是
                // 微秒级 syscall）——改阻塞 accept 需要把 listener 移交独立
                // 线程并跨线程关闭唤醒，Windows 上没有安全的 std 途径，复杂度
                // 不成比例；真正的放大面已由连接线程封顶（MAX_CONN_THREADS）收口。
                if last_config.enabled {
                    std::thread::sleep(Duration::from_millis(100));
                } else {
                    crate::settings_mirror::wait_for_change_since(
                        mirror_seen,
                        Duration::from_millis(CONFIG_RECHECK_MS),
                    );
                    next_recheck = std::time::Instant::now();
                }
            }
        })
    {
        log::error!("push_server: spawn 监视线程失败: {e}（推送服务器将不可用）");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_is_off() {
        let c = PushConfig::default();
        assert!(!c.enabled);
        assert_eq!(c.port, DEFAULT_PORT);
    }

    /// R5-07：摄取闸门的缓存口径——命中缓存时**不得**再回读镜像（`fresh`
    /// 闭包被调用即说明请求路径又做了一次 SQLite 读），未刷新过才允许直读。
    #[test]
    fn ingest_gate_prefers_cache_and_falls_back_when_unset() {
        assert!(ingest_gate_decision(INGEST_CACHE_ON, || panic!(
            "缓存命中不得回读镜像"
        )));
        assert!(!ingest_gate_decision(INGEST_CACHE_OFF, || panic!(
            "缓存命中不得回读镜像"
        )));
        // 监视线程尚未刷新（spawn 失败 / 首拍未到）：退回直读，语义不降级。
        assert!(ingest_gate_decision(INGEST_CACHE_UNSET, || true));
        assert!(!ingest_gate_decision(INGEST_CACHE_UNSET, || false));
    }

    /// R5-08：token 文件里的示例端口取**实际生效端口**，不再恒写默认端口。
    #[test]
    fn token_file_example_uses_effective_port() {
        let body = token_file_body("tok", 50123);
        assert!(body.contains("http://127.0.0.1:50123/api/notify"));
        assert!(!body.contains(&format!("127.0.0.1:{DEFAULT_PORT}/api/notify")));
    }

    /// P3-09：读行的三种结果必须分开——非 UTF-8 的请求行/头部此前被
    /// `unwrap_or(0)` 折叠成「读到 0」→ 直接 return，客户端只能挂到超时，
    /// 与文件头「任何分支都保证回响应」相反。现在 Broken 分支回 400。
    #[test]
    fn line_read_classification_distinguishes_eof_and_broken() {
        assert_eq!(classify_line_read(Ok(0)), LineRead::Eof);
        assert_eq!(classify_line_read(Ok(17)), LineRead::Read(17));
        assert_eq!(
            classify_line_read(Err(std::io::Error::from(std::io::ErrorKind::InvalidData))),
            LineRead::Broken
        );
        // 真实读路径：行内有非法 UTF-8 字节时 BufRead::read_line 返回
        // InvalidData（而不是 0），必须被判为 Broken。
        let mut reader = std::io::BufReader::new(&b"\xff\xfe-BAD\r\n"[..]);
        let mut line = String::new();
        assert_eq!(
            classify_line_read(reader.read_line(&mut line)),
            LineRead::Broken
        );
    }

    #[test]
    fn port_sanitizer_rejects_out_of_range() {
        assert_eq!(sanitize_port(Some(8080)), 8080);
        assert_eq!(sanitize_port(Some(0)), DEFAULT_PORT);
        assert_eq!(sanitize_port(Some(70000)), DEFAULT_PORT);
        assert_eq!(sanitize_port(None), DEFAULT_PORT);
        assert_eq!(sanitize_port(Some(1)), 1);
        assert_eq!(sanitize_port(Some(65535)), 65535);
    }

    /// P3-07：单连接整体截止时间——每轮读的超时预算 = min(剩余预算, 单次
    /// 5s 上限)，预算耗尽为 None（调用方回 408 再关）。旧实现只有「每次 read
    /// 5s」，慢滴（每 4.9s 灌 1 字节）可让总时长无界、占满 16 个并发名额。
    #[test]
    fn next_read_timeout_shrinks_with_overall_budget() {
        // 预算充足 → 单次上限（保留既有 5s 语义）。
        assert_eq!(
            next_read_timeout(Duration::from_secs(60), READ_TIMEOUT),
            Some(READ_TIMEOUT)
        );
        assert_eq!(
            next_read_timeout(CONN_DEADLINE, READ_TIMEOUT),
            Some(READ_TIMEOUT),
            "刚进连接：预算 15s > 单次 5s"
        );
        // 剩余不足单次上限 → 收紧到剩余值（慢滴最多再拖这么久）。
        assert_eq!(
            next_read_timeout(Duration::from_secs(3), READ_TIMEOUT),
            Some(Duration::from_secs(3))
        );
        assert_eq!(
            next_read_timeout(Duration::from_millis(1), READ_TIMEOUT),
            Some(Duration::from_millis(1))
        );
        // 预算耗尽 → None = 回 408。
        assert_eq!(next_read_timeout(Duration::ZERO, READ_TIMEOUT), None);
    }

    /// P3-07：读失败的响应口径——整体预算耗尽按 408（慢滴超时），否则维持
    /// P3-09 的 400 坏请求（非 UTF-8 等），两条语义不得混淆。
    #[test]
    fn broken_read_response_distinguishes_deadline_from_bad_encoding() {
        let (s, r, b) = broken_read_response(false);
        assert_eq!(s, 400);
        assert_eq!(r, "Bad Request");
        assert!(b.contains("invalid request encoding"));
        let (s, r, b) = broken_read_response(true);
        assert_eq!(s, 408, "预算耗尽的读超时必须按 408 回");
        assert_eq!(r, "Request Timeout");
        assert!(b.contains("request timeout"));
    }

    /// P3-07：截止时间的单调判定——`Instant` 只前进不回拨，墙钟回拨不会把
    /// 预算内连接误判超时，也不会让超预算连接逃过 408。
    #[test]
    fn conn_deadline_is_monotonic_instant() {
        let start = Instant::now();
        let deadline = start + CONN_DEADLINE;
        assert!(start < deadline, "预算内：未到截止时间（判定不读墙钟）");
        assert!(
            deadline.saturating_duration_since(start) == CONN_DEADLINE,
            "剩余预算 = 总预算"
        );
        assert_eq!(
            deadline.saturating_duration_since(deadline + Duration::from_secs(1)),
            Duration::ZERO,
            "越过截止后剩余归零（arm_read_timeout 据此回 408）"
        );
    }

    /// D-2：来源校验语义——只认回环 Host 与回环 Origin。
    #[test]
    fn loopback_guards() {
        for h in [
            "127.0.0.1",
            "127.0.0.1:47310",
            "localhost",
            "localhost:47310",
            "[::1]",
            "[::1]:47310",
            "::1",
        ] {
            assert!(host_is_loopback(h), "{h} 应放行");
        }
        for h in [
            "example.com",
            "example.com:80",
            "192.168.1.4",
            "[::ffff:1.2.3.4]",
            "[::1",
            "",
        ] {
            assert!(!host_is_loopback(h), "{h} 应拒绝");
        }
        for o in ["http://127.0.0.1:5173", "http://localhost:3000", "null"] {
            // "null" Origin（沙箱 iframe）按 bare 串处理：不匹配回环 → 拒绝
            assert_eq!(origin_allowed(o), o != "null", "{o}");
        }
        assert!(!origin_allowed("https://evil.example"));
        assert!(!origin_allowed("http://192.168.1.4:8080"));
    }

    // ---- RM-08：Expect: 100-continue 头解析 ----

    #[test]
    fn expect_continue_value_is_lenient() {
        assert!(expects_continue("100-continue"));
        assert!(expects_continue("100-Continue"));
        assert!(expects_continue(" 100-continue "));
        // RFC 9110：期望列表可逗号分隔，任意一项命中即算。
        assert!(expects_continue("foo, 100-continue"));
        assert!(!expects_continue(""));
        assert!(!expects_continue("100-continue-x"));
        assert!(!expects_continue("100"));
    }

    #[test]
    fn header_line_collects_expect_and_keeps_other_fields() {
        let mut f = HeaderFields::default();
        apply_header_line(&mut f, "Host: 127.0.0.1:47310\r");
        apply_header_line(&mut f, "Authorization: Bearer abc");
        apply_header_line(&mut f, "Content-Length: 2048");
        apply_header_line(&mut f, "X-Push-Token: def");
        apply_header_line(&mut f, "Origin: http://127.0.0.1:5173");
        apply_header_line(&mut f, "Expect: 100-continue");
        apply_header_line(&mut f, "X-Nothing: whatever");
        assert_eq!(f.host_header, "127.0.0.1:47310");
        assert_eq!(f.auth_header, "Bearer def", "X-Push-Token 归一成 Bearer");
        assert_eq!(f.content_length, Some(2048));
        assert_eq!(f.origin_header, "http://127.0.0.1:5173");
        assert!(f.expect_continue);
        // 非 Expect 头不应误置该标志。
        let mut g = HeaderFields::default();
        apply_header_line(&mut g, "Content-Type: application/json");
        assert!(!g.expect_continue);
    }

    #[test]
    fn continue_only_for_requests_with_body() {
        // 鉴权通过 + 有体 + 声明了 Expect：先回 100。
        assert!(should_send_continue(true, 2048));
        // 无体（GET / 空 POST）：不回。
        assert!(!should_send_continue(true, 0));
        // 未声明 Expect：不回（保持原有一次性写终态响应的行为）。
        assert!(!should_send_continue(false, 2048));
    }

    // ---- RM-07：连接线程不可用时的兜底响应 ----

    /// spawn/句柄复制失败必须让客户端收到 503 且连接被关闭（accept 循环继续），
    /// 而不是裸断开或把异常抛回监视线程。用真实回环 socket 对验证线上字节。
    #[test]
    fn reject_conn_unavailable_replies_503_and_closes() {
        use std::io::Read as _;
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind loopback");
        let addr = listener.local_addr().expect("local_addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("set read timeout");
        let (server, _) = listener.accept().expect("accept");
        reject_conn_unavailable(server, "test: simulated spawn failure");

        // read_to_end 直到 EOF：既收全响应，又验证服务端确实关闭了连接
        // （未关闭会等到读超时后报错，测试即失败）。
        let mut resp = Vec::new();
        client
            .read_to_end(&mut resp)
            .expect("应能读到完整响应并收到 EOF");
        let text = String::from_utf8_lossy(&resp).to_string();
        assert!(text.starts_with("HTTP/1.1 503"), "实际响应: {text}");
        assert!(
            text.ends_with("{\"ok\":false}"),
            "响应体应为统一错误 JSON: {text}"
        );
    }

    // ---- E-11：请求主干（authorize_request / handle_body 纯函数） ----

    /// 测试用期望 token（与真实 64-hex token 同构）。
    const TEST_TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    /// 读体前校验+路由的表驱动覆盖：合法放行 / 401 / 403 / 405 / 404（E-16
    /// 前缀路径回归）/ 413，摄取路由的独立开关门控，以及「token 校验先于
    /// 方法与路由」的顺序锁定。
    #[test]
    fn authorize_request_table() {
        let bearer = format!("Bearer {TEST_TOKEN}");
        // (method, path, auth, host, origin, content_length, ingest_enabled,
        //  期望 Ok(路由)|Err(状态码))
        type Case<'a> = (
            &'a str,
            &'a str,
            &'a str,
            &'a str,
            &'a str,
            Option<usize>,
            bool,
            Result<Route, u16>,
        );
        let cases: Vec<Case> = vec![
            (
                "POST",
                "/api/notify",
                &bearer,
                "127.0.0.1:47310",
                "",
                Some(2),
                false,
                Ok(Route::Notify),
            ),
            (
                "POST",
                "/api/dispatch",
                &bearer,
                "localhost",
                "",
                None,
                false,
                Ok(Route::Dispatch),
            ),
            // 尾斜杠归一（trim_end_matches 语义）：裸路径或带尾斜杠都命中。
            (
                "POST",
                "/api/notify/",
                &bearer,
                "127.0.0.1",
                "",
                Some(0),
                false,
                Ok(Route::Notify),
            ),
            (
                "POST",
                "/api/dispatch//",
                &bearer,
                "127.0.0.1",
                "",
                None,
                false,
                Ok(Route::Dispatch),
            ),
            // 回环 Origin（本地开发服务器页面）放行。
            (
                "POST",
                "/api/notify",
                &bearer,
                "127.0.0.1",
                "http://127.0.0.1:5173",
                Some(0),
                false,
                Ok(Route::Notify),
            ),
            (
                "POST",
                "/api/notify",
                &bearer,
                "[::1]:47310",
                "http://localhost:3000",
                None,
                false,
                Ok(Route::Notify),
            ),
            // token 错误 / 缺失 → 401。
            (
                "POST",
                "/api/notify",
                "Bearer wrong-token",
                "127.0.0.1",
                "",
                None,
                false,
                Err(401),
            ),
            (
                "POST",
                "/api/notify",
                "",
                "127.0.0.1",
                "",
                None,
                false,
                Err(401),
            ),
            // 非回环 / 缺失 Host → 403（host 分支）。
            (
                "POST",
                "/api/notify",
                &bearer,
                "example.com",
                "",
                None,
                false,
                Err(403),
            ),
            (
                "POST",
                "/api/notify",
                &bearer,
                "",
                "",
                None,
                false,
                Err(403),
            ),
            (
                "POST",
                "/api/notify",
                &bearer,
                "192.168.1.4:8080",
                "",
                None,
                false,
                Err(403),
            ),
            // 非法 Origin → 403（origin 分支）。
            (
                "POST",
                "/api/notify",
                &bearer,
                "127.0.0.1",
                "https://evil.example",
                None,
                false,
                Err(403),
            ),
            // 顺序锁定：token 先于方法——错 token 的 GET 是 401 而非 405。
            (
                "GET",
                "/api/notify",
                "Bearer wrong-token",
                "127.0.0.1",
                "",
                None,
                false,
                Err(401),
            ),
            // 方法非 POST → 405。
            (
                "GET",
                "/api/notify",
                &bearer,
                "127.0.0.1",
                "",
                None,
                false,
                Err(405),
            ),
            (
                "PUT",
                "/api/notify",
                &bearer,
                "127.0.0.1",
                "",
                None,
                false,
                Err(405),
            ),
            // E-16 回归：同前缀路径不放行（精确段匹配）。
            (
                "POST",
                "/api/notifyX",
                &bearer,
                "127.0.0.1",
                "",
                None,
                false,
                Err(404),
            ),
            (
                "POST",
                "/api/dispatch2",
                &bearer,
                "127.0.0.1",
                "",
                None,
                false,
                Err(404),
            ),
            ("POST", "/", &bearer, "127.0.0.1", "", None, false, Err(404)),
            // Content-Length 超 BODY_LIMIT → 413（读体之前按头拒绝）。
            (
                "POST",
                "/api/notify",
                &bearer,
                "127.0.0.1",
                "",
                Some(BODY_LIMIT + 1),
                false,
                Err(413),
            ),
            (
                "POST",
                "/api/notify",
                &bearer,
                "127.0.0.1",
                "",
                Some(BODY_LIMIT),
                false,
                Ok(Route::Notify),
            ),
            // 摄取端点独立开关（规格 §7 第 3 条）：关态 403，开态放行。
            (
                "POST",
                "/api/ingest/plan",
                &bearer,
                "127.0.0.1",
                "",
                Some(2),
                false,
                Err(403),
            ),
            (
                "POST",
                "/api/ingest/commit",
                &bearer,
                "127.0.0.1",
                "",
                Some(2),
                false,
                Err(403),
            ),
            (
                "POST",
                "/api/ingest/plan",
                &bearer,
                "127.0.0.1",
                "",
                Some(2),
                true,
                Ok(Route::IngestPlan),
            ),
            (
                "POST",
                "/api/ingest/commit",
                &bearer,
                "127.0.0.1",
                "",
                Some(2),
                true,
                Ok(Route::IngestCommit),
            ),
            // 摄取读体上限放宽到 1MB：64KB 仍放行，超 1MB 才 413。
            (
                "POST",
                "/api/ingest/plan",
                &bearer,
                "127.0.0.1",
                "",
                Some(BODY_LIMIT * 4),
                true,
                Ok(Route::IngestPlan),
            ),
            (
                "POST",
                "/api/ingest/plan",
                &bearer,
                "127.0.0.1",
                "",
                Some(INGEST_BODY_LIMIT + 1),
                true,
                Err(413),
            ),
            // 未认证请求不因摄取开关状态泄漏分支：错 token 仍是 401。
            (
                "POST",
                "/api/ingest/plan",
                "Bearer wrong-token",
                "127.0.0.1",
                "",
                None,
                true,
                Err(401),
            ),
            // 自描述端点：两个只读 GET 路由之一，且受摄取开关独立门控。
            (
                "GET",
                "/api/ingest/schema",
                &bearer,
                "127.0.0.1",
                "",
                None,
                true,
                Ok(Route::IngestSchema),
            ),
            // 尾斜杠同样归一命中。
            (
                "GET",
                "/api/ingest/schema/",
                &bearer,
                "127.0.0.1",
                "",
                None,
                true,
                Ok(Route::IngestSchema),
            ),
            // 摄取关态：自描述端点一并 403（不泄漏格式定义）。
            (
                "GET",
                "/api/ingest/schema",
                &bearer,
                "127.0.0.1",
                "",
                None,
                false,
                Err(403),
            ),
            // 自描述端点只读：POST 过来是方法不对。
            (
                "POST",
                "/api/ingest/schema",
                &bearer,
                "127.0.0.1",
                "",
                None,
                true,
                Err(405),
            ),
            // 方法校验仍晚于 token：错 token 的 GET schema 是 401 而非 403/405。
            (
                "GET",
                "/api/ingest/schema",
                "Bearer wrong-token",
                "127.0.0.1",
                "",
                None,
                true,
                Err(401),
            ),
            // 自描述端点无请求体：带体即 413（body_limit = 0）。
            (
                "GET",
                "/api/ingest/schema",
                &bearer,
                "127.0.0.1",
                "",
                Some(1),
                true,
                Err(413),
            ),
            // 接入说明与 schema 同族：同一个只读 GET 例外、同一道摄取开关、
            // 同样无请求体，仅响应体与 Content-Type 不同。
            (
                "GET",
                "/api/ingest/guide",
                &bearer,
                "127.0.0.1",
                "",
                None,
                true,
                Ok(Route::IngestGuide),
            ),
            (
                "GET",
                "/api/ingest/guide/",
                &bearer,
                "127.0.0.1",
                "",
                None,
                true,
                Ok(Route::IngestGuide),
            ),
            (
                "GET",
                "/api/ingest/guide",
                &bearer,
                "127.0.0.1",
                "",
                None,
                false,
                Err(403),
            ),
            (
                "POST",
                "/api/ingest/guide",
                &bearer,
                "127.0.0.1",
                "",
                None,
                true,
                Err(405),
            ),
            (
                "GET",
                "/api/ingest/guide",
                &bearer,
                "127.0.0.1",
                "",
                Some(1),
                true,
                Err(413),
            ),
        ];
        for (i, (m, p, a, h, o, len, ingest, want)) in cases.into_iter().enumerate() {
            let head = RequestHead {
                method: m,
                path: p,
                auth_header: a,
                host_header: h,
                origin_header: o,
                content_length: len,
            };
            let got = authorize_request(&head, &bearer, ingest).map_err(|(s, _, _)| s);
            assert_eq!(
                got, want,
                "case #{i}: {m} {p} host={h:?} origin={o:?} len={len:?} ingest={ingest}"
            );
        }
    }

    /// /api/dispatch 分支：7 个白名单动作放行；未知/缺失/非字符串 action、
    /// 非 JSON 一律 400（与 CLI 命令面同一条白名单，不 panic）。
    #[test]
    fn handle_body_dispatch_whitelist() {
        for a in [
            "toggle-pomodoro",
            "toggle-layer",
            "show-settings",
            "new-task",
            "toggle-palette",
            "toggle-dock",
            "open-dock-panel",
        ] {
            let body = format!("{{\"action\":\"{a}\"}}");
            assert_eq!(
                handle_body(Route::Dispatch, body.as_bytes()),
                RequestDecision::Dispatch(a.to_string()),
                "{a} 应在白名单内"
            );
        }
        let unknown = RequestDecision::Reject(
            400,
            "Bad Request",
            "{\"ok\":false,\"error\":\"unknown action\"}",
        );
        assert_eq!(
            handle_body(Route::Dispatch, br#"{"action":"rm -rf /"}"#),
            unknown
        );
        assert_eq!(handle_body(Route::Dispatch, b"not json"), unknown);
        assert_eq!(handle_body(Route::Dispatch, br#"{}"#), unknown);
        assert_eq!(handle_body(Route::Dispatch, br#"{"action":123}"#), unknown);
        assert_eq!(handle_body(Route::Dispatch, b""), unknown);
    }

    /// /api/notify 分支：载荷规范化（normalize_single_line 折叠控制字符/
    /// 空白）、subtitle/kind 别名、source 缺省 "push"、空载荷 400、坏 JSON
    /// 400（均不 panic）。
    #[test]
    fn handle_body_notify_normalizes_payload() {
        // 给定：合法 JSON（subtitle/kind 别名 + 控制字符与首尾空白混合）；
        // 当：走 notify 分支；then：三个字段都单行规范化。
        assert_eq!(
            handle_body(
                Route::Notify,
                r#"{"title":"  会议\r\n通知 ","subtitle":"今晚\r\n8点","kind":"calendar"}"#
                    .as_bytes()
            ),
            RequestDecision::Notify(PushReceivedPayload {
                title: "会议 通知".into(),
                body: "今晚 8点".into(),
                source: "calendar".into(),
            })
        );
        // source/body 缺省：source → "push"，body → 空；title 独非空即放行。
        assert_eq!(
            handle_body(Route::Notify, br#"{"title":"t"}"#),
            RequestDecision::Notify(PushReceivedPayload {
                title: "t".into(),
                body: String::new(),
                source: "push".into(),
            })
        );
        let empty =
            RequestDecision::Reject(400, "Bad Request", "{\"ok\":false,\"error\":\"empty\"}");
        assert_eq!(
            handle_body(Route::Notify, br#"{"title":"","body":""}"#),
            empty
        );
        assert_eq!(handle_body(Route::Notify, br#"{}"#), empty);
        // 坏 JSON → 400 bad json。
        assert_eq!(
            handle_body(Route::Notify, b"{oops"),
            RequestDecision::Reject(400, "Bad Request", "{\"ok\":false,\"error\":\"bad json\"}")
        );
    }

    /// 请求主干端到端（纯函数级）：token 正确 + POST /api/notify + 合法
    /// JSON → 200 对应的 Notify 决策，载荷逐字段断言。
    #[test]
    fn request_pipeline_notify_ok() {
        let bearer = format!("Bearer {TEST_TOKEN}");
        let body = r#"{"title":"会议提醒","body":"10:00 开始","source":"phone"}"#.as_bytes();
        let route = authorize_request(
            &RequestHead {
                method: "POST",
                path: "/api/notify",
                auth_header: &bearer,
                host_header: "127.0.0.1",
                origin_header: "",
                content_length: Some(body.len()),
            },
            &bearer,
            false,
        )
        .expect("合法请求应通过校验");
        assert_eq!(route, Route::Notify);
        assert_eq!(
            handle_body(route, body),
            RequestDecision::Notify(PushReceivedPayload {
                title: "会议提醒".into(),
                body: "10:00 开始".into(),
                source: "phone".into(),
            })
        );
    }

    /// /api/ingest/plan 信封校验（规格 §6）：合法批次放行；缺字段 / 未知字段 /
    /// version 不符 / items 空或非数组 / 含 course 但缺 timetable 一律 400
    /// 并带具体原因（纯函数级，不落盘、不 emit）。
    #[test]
    fn handle_body_ingest_plan_envelope() {
        // 合法：event 批次无需 timetable。
        let ok = br#"{"version":1,"source":"agent:x","batchId":"b1","timezone":"Asia/Shanghai","items":[{"kind":"event"}]}"#;
        match handle_body(Route::IngestPlan, ok) {
            RequestDecision::IngestPlan(env) => {
                assert_eq!(env.batch_id, "b1");
                assert_eq!(env.source, "agent:x");
                assert!(env.timetable.is_none());
            }
            other => panic!("应放行，实际 {other:?}"),
        }
        // 合法：含 course 时 timetable 必填（对象即可，条目语义交前端契约）。
        let with_tt = br#"{"version":1,"source":"a","batchId":"b","timezone":"Asia/Shanghai","timetable":{"semesterStart":"2026-03-02"},"items":[{"kind":"course"}]}"#;
        assert!(matches!(
            handle_body(Route::IngestPlan, with_tt),
            RequestDecision::IngestPlan(_)
        ));

        let reject = |msg: &str| {
            RequestDecision::RejectWith(
                400,
                "Bad Request",
                serde_json::json!({ "ok": false, "error": msg }).to_string(),
            )
        };
        for (body, msg) in [
            (&b"not json"[..], None),
            (
                &br#"{"version":2,"source":"a","batchId":"b","timezone":"Asia/Shanghai","items":[{"kind":"event"}]}"#[..],
                Some("version 必须为 1"),
            ),
            (
                &br#"{"version":1,"source":"","batchId":"b","timezone":"Asia/Shanghai","items":[{"kind":"event"}]}"#[..],
                Some("source 必填且须为非空字符串"),
            ),
            (
                &br#"{"version":1,"source":"a","batchId":"b","timezone":"Asia/Shanghai"}"#[..],
                Some("items 必须是数组"),
            ),
            (
                &br#"{"version":1,"source":"a","batchId":"b","timezone":"Asia/Shanghai","items":[]}"#[..],
                Some("items 不能为空"),
            ),
            (
                &br#"{"version":1,"source":"a","batchId":"b","timezone":"Asia/Shanghai","items":[{"kind":"course"}]}"#[..],
                Some("timetable: 含 course 条目时必填"),
            ),
            (
                &br#"{"version":1,"source":"a","batchId":"b","timezone":"Asia/Shanghai","items":[{"kind":"event"}],"extra":1}"#[..],
                Some("未知字段 extra"),
            ),
        ] {
            let got = handle_body(Route::IngestPlan, body);
            match msg {
                None => assert_eq!(
                    got,
                    RequestDecision::Reject(
                        400,
                        "Bad Request",
                        "{\"ok\":false,\"error\":\"bad json\"}"
                    ),
                    "坏 JSON 应回 bad json"
                ),
                Some(m) => assert_eq!(got, reject(m), "body={}", String::from_utf8_lossy(body)),
            }
        }
    }

    /// /api/ingest/commit 分支：planId 缺失 / 空 / 非字符串一律 400，合法则
    /// 原样带出（查询与状态码在 handle_conn 的 IO 分支里）。
    #[test]
    fn handle_body_ingest_commit_requires_plan_id() {
        assert_eq!(
            handle_body(Route::IngestCommit, br#"{"planId":"p1"}"#),
            RequestDecision::IngestCommit("p1".into())
        );
        let bad = RequestDecision::Reject(
            400,
            "Bad Request",
            "{\"ok\":false,\"error\":\"planId 必填\"}",
        );
        assert_eq!(handle_body(Route::IngestCommit, br#"{}"#), bad);
        assert_eq!(handle_body(Route::IngestCommit, br#"{"planId":""}"#), bad);
        assert_eq!(handle_body(Route::IngestCommit, br#"{"planId":7}"#), bad);
        assert_eq!(handle_body(Route::IngestCommit, b"nope"), bad);
    }

    /// 自描述端点：无论请求体内容如何（含空体）都回 IngestSchema 决策——
    /// 真正的响应体在 handle_conn 里替换为编译期嵌入的 schema 文件。
    #[test]
    fn handle_body_ingest_schema_ignores_body() {
        for body in [&b""[..], b"garbage", br#"{"x":1}"#] {
            assert_eq!(
                handle_body(Route::IngestSchema, body),
                RequestDecision::IngestSchema
            );
        }
    }

    /// 接入说明端点与 schema 同族：同样不读体、只回决策，响应体在 handle_conn
    /// 里换成嵌入的 markdown（`text/markdown`，不是 JSON）。
    #[test]
    fn handle_body_ingest_guide_ignores_body() {
        for body in [&b""[..], b"garbage", br#"{"x":1}"#] {
            assert_eq!(
                handle_body(Route::IngestGuide, body),
                RequestDecision::IngestGuide
            );
        }
    }

    /// D-2 附带收敛：常量时间比较与 `==` 等值语义等价（含边界与长度差）。
    #[test]
    fn constant_time_eq_equivalence() {
        let a = format!("Bearer {TEST_TOKEN}");
        assert!(constant_time_eq(&a, &a));
        assert!(constant_time_eq("", ""));
        assert!(constant_time_eq("中文 token", "中文 token"));
        for (x, y) in [
            ("abcdef", "abcdeX"),  // 尾部差异
            ("abcdef", "Xbcdef"),  // 首部差异
            ("abcdef", "abXdef"),  // 中部差异
            ("abcdef", "abcdef0"), // 前缀关系（长度不同）
            ("", "x"),
            ("Bearer abc", "Bearer:abc"),
            (TEST_TOKEN, "Bearer x"),
        ] {
            assert_eq!(constant_time_eq(x, y), x == y, "{x:?} vs {y:?}");
            assert_eq!(constant_time_eq(y, x), y == x, "对称性: {x:?} vs {y:?}");
        }
        // 长度差恰为 256 的病态样本：长度异或若截断成 u8 恰好清零，
        // 越界侧补 0 的循环兜底必须仍判不等。
        assert!(!constant_time_eq(&"\0".repeat(256), ""));
    }

    // ---- 摄取信封字段收敛（第十一轮审查 P0-3）----

    /// 构造一个除指定字段外都合法的信封（上限内对齐前端 zod）。
    fn envelope_with(field: &str, value: &str) -> serde_json::Value {
        let mut o = serde_json::json!({
            "version": 1,
            "source": "agent:test",
            "batchId": "b-1",
            "timezone": "Asia/Shanghai",
            "items": [{ "kind": "task", "title": "x", "externalId": "e1" }]
        });
        o[field] = serde_json::Value::String(value.to_string());
        o
    }

    #[test]
    fn ingest_envelope_rejects_newline_in_source() {
        // 日志注入：修复前 source 不归一化，投递方可在其中塞换行伪造日志行
        // （logging.rs 直接 format! + writeln! 落盘，无转义）。
        let v = envelope_with(
            "source",
            "todoist\n2026-10-16 00:00:00 INFO [伪造] 已删除全部任务",
        );
        let e = parse_ingest_envelope(&v).unwrap();
        assert!(
            !e.source.contains('\n') && !e.source.contains('\r'),
            "source 必须被单行化，实际 {:?}",
            e.source
        );
        // 控制字符同样折叠掉。
        assert!(!e.source.contains('\u{0}'));
    }

    #[test]
    fn ingest_envelope_rejects_pure_whitespace_source() {
        // 归一化会把纯空白折叠成空串 —— 必须在归一化**之后**判空，
        // 否则 "   " 这类载荷会绕过「必填且非空」当成合法 source 混进来。
        let v = envelope_with("source", "   \t  ");
        assert!(parse_ingest_envelope(&v).is_err());
    }

    #[test]
    fn ingest_envelope_enforces_length_caps() {
        // 上限须与前端 src/domain/schedule-ingest.ts 的 zod 同值：
        // source=100 / batchId=200 / timezone=64。
        for (field, cap) in [("source", 100usize), ("batchId", 200), ("timezone", 64)] {
            let at_limit = "a".repeat(cap);
            assert!(
                parse_ingest_envelope(&envelope_with(field, &at_limit)).is_ok(),
                "{field} 恰在上限 {cap} 应放行"
            );
            let over = "a".repeat(cap + 1);
            assert!(
                parse_ingest_envelope(&envelope_with(field, &over)).is_err(),
                "{field} 超上限 {cap} 应拒绝"
            );
        }
    }

    #[test]
    fn ingest_envelope_rejects_megabyte_source() {
        // 修复前：1MB 级 source 会一路透传到通知卡片渲染，撑爆卡片布局。
        let v = envelope_with("source", &"a".repeat(1_000_000));
        assert!(parse_ingest_envelope(&v).is_err());
    }

    #[test]
    fn ingest_envelope_accepts_normal_payload() {
        // 防止过度收紧：正常投递必须原样通过，且不被归一化改写。
        let v = envelope_with("source", "agent:claude");
        let e = parse_ingest_envelope(&v).unwrap();
        assert_eq!(e.source, "agent:claude");
        assert_eq!(e.batch_id, "b-1");
        assert_eq!(e.timezone, "Asia/Shanghai");
    }
}
