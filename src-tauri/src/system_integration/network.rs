//! 出网原语与更新主机口径：逐跳重定向（[`fetch_guarded`]）、私网 / rebinding
//! 守卫（[`reject_private_target`] / [`resolve_public_socket_addrs`]）、响应体
//! 限额，以及四条受控代理命令（文本 / 歌词 / 测速 / 画廊）。
//!
//! 安全语义全在这一层，业务命令只挑形状（[`FetchSpec`]）与守卫话术：
//! 每一跳都重新过守卫 + 私网拒绝，自动重定向在客户端层面一律关闭。

use super::configured_update_host;
use super::digest_hex;
use crate::command_result::{blocking_msg, CommandResult};

/// F-8：进程级复用的 HTTP 客户端（无自动重定向）。
///
/// P1（审计修复）：默认 Client 的重定向策略会自动跟随最多 10 跳且只对初始
/// URL 做过校验——公网 URL 可 302 到 127.0.0.1 击穿 reject_private_target
/// （SSRF），更新下载可被重定向到任意主机击穿同域校验（SHA-256 校验形同虚设，
/// 构成 RCE 链）。因此所有网络命令统一走 `fetch_guarded`：禁用自动重定向 +
/// 每一跳重新执行守卫校验。
fn guarded_client() -> &'static reqwest::blocking::Client {
    static CLIENT: std::sync::OnceLock<reqwest::blocking::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            //
            .user_agent(concat!("Vela/", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_else(|e| {
                // P3-6（第三轮审查修复）：兜底不能用 `Client::new()`——默认
                // 客户端自动跟随最多 10 跳重定向，只对初始 URL 做守卫校验，
                // builder 失败这条路径会静默击穿 fetch_guarded 的逐跳守卫
                // （SSRF / 跨域下载全数复活）。改为显式带 `Policy::none()`
                // 的再构建：任何路径下自动重定向都必须是关闭的。
                log::error!(
                    "guarded_client: builder failed ({e}); rebuilding with redirects disabled"
                );
                reqwest::blocking::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .unwrap_or_else(|e2| {
                        // 两次构建都失败意味着 TLS/运行时子系统整体不可用
                        // （`Client::new()` 在同一场合本身就是 panic）——此时
                        // 不存在任何可用客户端，更不存在安全的降级客户端；
                        // 显式 fail-fast 好过静默换回会跟随重定向的默认端。
                        panic!(
                            "guarded_client: cannot build a no-redirect HTTP client ({e} / {e2})"
                        );
                    })
            })
    })
}
/// 重定向上限：正常更新源/日历订阅最多一两跳。
const MAX_REDIRECTS: usize = 5;

/// 跳数用尽时的默认话术（更新链 / 文本代理 / 测速 / 首跳探测共用；
/// 歌词代理另有「重定向次数超限」的口径，见 `fetch_lyric_page`）。
const REDIRECT_LIMIT_MESSAGE: &str = "重定向次数过多，已中止";

/// 文本代理（ICS / 节假日 JSON / 歌词页）的响应体上限，唯一定义处。
///
/// 此前三处各写一个魔数（文本 2MB、歌词 1MB、画廊 32MB），宽严全靠记忆；
/// 现在文本面统一到本值。歌词页实际只有几十 KB，不需要更小的档位。
const MAX_TEXT_BODY_BYTES: usize = 2 * 1024 * 1024;

/// 下载类（画廊预置包 / 测速负载）的响应体上限。与文本面分档的理由：量级
/// 差一个数量级以上，且这些内容直接落盘 / 只计字节数，不进内存缓冲。
/// 更新安装包（数百 MB）不设上限，只受磁盘与进度事件约束。
const MAX_DOWNLOAD_BODY_BYTES: u64 = 32 * 1024 * 1024;
/// P1（审计修复）：每一跳（含初始 URL）都执行 `guard` 校验，任一跳被拒立即
/// 终止；超过 MAX_REDIRECTS 视为循环重定向拒绝（见 [`fetch_guarded`]）。
/// 为一次请求构造「解析地址已钉死」的客户端（见 [`FetchSpec::pin`]）。
fn pinned_client_for(raw: &str) -> Result<reqwest::blocking::Client, String> {
    let parsed = url::Url::parse(raw).map_err(|_| "无效 URL".to_string())?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "链接缺少主机名".to_string())?
        .to_string();
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "链接缺少端口".to_string())?;
    let addrs = resolve_public_socket_addrs(&host, port)?;
    let first = addrs
        .first()
        .copied()
        .ok_or_else(|| "解析服务器地址失败".to_string())?;
    let mut builder = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("Vela/", env!("CARGO_PKG_VERSION")))
        // 只对域名生效；URL 本身就是字面量 IP 时不走解析器（那条路已由
        // reject_private_target 的 Host::Ipv4/Ipv6 分支拦住）。
        .resolve(&host, first);
    builder = builder.timeout(std::time::Duration::from_secs(30));
    builder
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败：{e}"))
}

/// 单跳请求的形状与预算：三个调用点（更新下载 / 通用文本代理 / 歌词代理）
/// 的差异全部收敛到这里，重定向循环本身只剩 [`fetch_guarded`] 一份。
pub(crate) struct FetchSpec<'a> {
    /// 首跳 POST 表单体 `(content_type, body)`；`None` = GET。
    /// 任一跳重定向之后按浏览器语义降级为 GET（请求体不跨跳保留）。
    pub(crate) post_form: Option<(&'a str, &'a str)>,
    /// 逐跳请求超时（每一跳单独计时，不是整体超时）。
    pub(crate) timeout: std::time::Duration,
    /// 逐跳重新解析 DNS 并把建连目标钉死在该结果上（rebinding 防线）。
    ///
    /// `reject_private_target` 只看字面量，reqwest 随后自己做 DNS——中间这段
    /// 就是 rebinding 窗口：`attacker.test` 先解析成公网地址通过校验，建连时
    /// 再解析成 127.0.0.1。钉死时每跳重新解析、逐个结果过内网判定
    /// （[`resolve_public_socket_addrs`]），并把客户端解析器**固定**为该地址，
    /// 判定与建连之间不再有第二次解析。
    ///
    /// 代价是每一跳新建一个客户端（无连接池复用）：ICS / 画廊清单这类单次小
    /// 请求无所谓，下载类大流量路径仍走共享客户端（`pin = false`）。
    pub(crate) pin: bool,
    /// 额外请求头（UA / Referer 等）。
    pub(crate) headers: &'a [(&'a str, &'a str)],
    /// 最多跟随几跳；内部再经 [`hop_budget`] 夹到 MAX_REDIRECTS——只能收紧。
    pub(crate) follow: usize,
}

impl<'a> FetchSpec<'a> {
    /// GET + 跟随到 [`MAX_REDIRECTS`] + 共享客户端（有连接池复用）。
    pub(crate) fn get(timeout: std::time::Duration) -> Self {
        Self {
            post_form: None,
            timeout,
            pin: false,
            headers: &[],
            follow: MAX_REDIRECTS,
        }
    }

    /// 同 [`FetchSpec::get`]，但每跳把 DNS 解析结果钉死在建连目标上
    /// （代价是每跳新建客户端）。
    fn get_pinned(timeout: std::time::Duration) -> Self {
        Self {
            pin: true,
            ..Self::get(timeout)
        }
    }
}

/// 跳数预算：调用方只能收紧，不能放大 [`MAX_REDIRECTS`]。
fn hop_budget(follow: usize) -> usize {
    follow.min(MAX_REDIRECTS)
}

/// [`fetch_guarded`] 的失败分类：只有「跳数用尽」这一支要调用方话术，其余
/// 文案（守卫拒绝 / 网络失败 / Location 畸形）已按业务层口径成形。
#[derive(Debug)]
pub(crate) enum FetchError {
    /// 预算用尽仍是 3xx：按循环重定向拒绝。
    RedirectLimit,
    /// 守卫拒绝 / 请求失败 / Location 缺失或畸形。
    Message(String),
}

impl FetchError {
    /// 展开成字符串：`RedirectLimit` 换成调用方话术，其余原样透出。
    fn into_message(self, redirect_limit: &str) -> String {
        match self {
            FetchError::RedirectLimit => redirect_limit.to_string(),
            FetchError::Message(m) => m,
        }
    }
}

impl From<FetchError> for String {
    fn from(e: FetchError) -> String {
        e.into_message(REDIRECT_LIMIT_MESSAGE)
    }
}

impl From<String> for FetchError {
    fn from(m: String) -> Self {
        FetchError::Message(m)
    }
}

/// 单跳响应之后怎么走（[`next_hop`] 的输出）。
#[derive(Debug)]
enum NextHop {
    /// 非 3xx：这就是终态响应。
    Done,
    /// 3xx 且目标合法：跟随到该地址。
    Follow(String),
}

/// 只解析 http(s) 目标：`file:` / `data:` / `ftp:` 一律不碰——即使将来某个
/// 守卫忘了判 scheme，这一层也拦得住。
fn parse_http_url(raw: &str) -> Result<url::Url, FetchError> {
    let parsed = url::Url::parse(raw).map_err(|_| FetchError::Message("无效 URL".to_string()))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(FetchError::Message("仅支持 http/https 链接".to_string()));
    }
    Ok(parsed)
}

/// 读取 `Location` 头（缺失 / 非可解码 ASCII 时为 `None`）。
pub(crate) fn location_header(resp: &reqwest::blocking::Response) -> Option<&str> {
    resp.headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
}

/// 判定下一跳（纯函数，单测覆盖）。
///
/// Location 缺失 / 畸形 / 跨 scheme 与跳数预算的判据全部集中在这里，调用点
/// 不再各自解释 3xx。判定顺序与旧实现逐条对齐：先缺头（报 HTTP 状态），再
/// 解析 Location（报「重定向地址无效」），最后看预算。
fn next_hop(
    current: &str,
    status: reqwest::StatusCode,
    location: Option<&str>,
    hops_left: usize,
) -> Result<NextHop, FetchError> {
    if !status.is_redirection() {
        return Ok(NextHop::Done);
    }
    let loc = location.ok_or_else(|| FetchError::Message(format!("HTTP {status}")))?;
    // 相对 Location 以当前跳为基准解析（浏览器语义），三处调用点同一条路径。
    let base = parse_http_url(current)?;
    let next = base
        .join(loc)
        .map_err(|_| FetchError::Message("重定向地址无效".to_string()))?;
    if !matches!(next.scheme(), "http" | "https") {
        return Err(FetchError::Message("仅支持 http/https 链接".to_string()));
    }
    if hops_left == 0 {
        return Err(FetchError::RedirectLimit);
    }
    Ok(NextHop::Follow(next.to_string()))
}

/// 逐跳跟随重定向的唯一实现（此前三处各复制了一份循环）。
///
/// 安全语义（只能收紧，不能放松）：
///  1. 每一跳（含初始 URL）先过 `guard`，任一跳被拒立即终止；
///  2. 每一跳强制执行私网拒绝，不依赖调用方守卫是否记得调 `reject_private_target`；
///  3. 每一跳只允许 http(s)，不跟随到 `file:` / `data:` / `ftp:`；
///  4. 相对 `Location` 一律以当前跳为基准解析；
///  5. 跳数预算上限是 [`MAX_REDIRECTS`]，用尽仍遇 3xx 按循环重定向拒绝；
///  6. `pin` 为真时每跳重新解析 DNS 并钉死建连目标（rebinding 防线）。
pub(crate) fn fetch_guarded(
    start: &str,
    spec: &FetchSpec<'_>,
    guard: &dyn Fn(&str) -> Result<(), String>,
) -> Result<reqwest::blocking::Response, FetchError> {
    let mut hops_left = hop_budget(spec.follow);
    let mut current = start.to_string();
    // 首跳可能带表单体；重定向之后按浏览器语义降级为 GET。
    let mut post = spec.post_form;
    loop {
        guard(&current).map_err(FetchError::Message)?;
        // 私网判定不交给调用方守卫：原语自己每一跳再做一次（当前所有守卫都
        // 调了 `reject_private_target`，这里是结构化兜底——将来新调用点漏写
        // 也拦得住）。DNS 级校验只在 `pin` 时进行，见 `FetchSpec::pin`。
        reject_private_target(&current).map_err(FetchError::Message)?;
        parse_http_url(&current)?;
        let client = if spec.pin {
            pinned_client_for(&current)?
        } else {
            guarded_client().clone()
        };
        let mut req = match post {
            Some((content_type, body)) => client
                .post(&current)
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .body(body.to_string()),
            None => client.get(&current),
        };
        for &(name, value) in spec.headers {
            req = req.header(name, value);
        }
        let resp = req
            .timeout(spec.timeout)
            .send()
            .map_err(|e| FetchError::Message(format!("请求失败：{e}")))?;
        let hop = next_hop(&current, resp.status(), location_header(&resp), hops_left)?;
        match hop {
            NextHop::Done => return Ok(resp),
            NextHop::Follow(next) => {
                current = next;
                hops_left -= 1;
                post = None;
            }
        }
    }
}

/// 响应体超限的统一话术（MB 数由上限常量推导，改上限时文案自动跟随）。
fn body_too_large(max_bytes: usize) -> String {
    format!("响应过大（超过 {}MB）", max_bytes / (1024 * 1024))
}

/// `Content-Length` 快速拒绝：超大资源连读都不读。
fn ensure_content_length(len: Option<u64>, max_bytes: usize) -> Result<(), String> {
    match len {
        Some(len) if len > max_bytes as u64 => Err(body_too_large(max_bytes)),
        _ => Ok(()),
    }
}

/// 流式读取响应体并限额（边读边累计，不把整包读进内存再检查大小）。
fn read_body_capped(reader: &mut impl std::io::Read, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut body: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let n = reader
            .read(&mut chunk)
            .map_err(|e| format!("读取响应失败：{e}"))?;
        if n == 0 {
            return Ok(body);
        }
        if body.len() + n > max_bytes {
            return Err(body_too_large(max_bytes));
        }
        body.extend_from_slice(&chunk[..n]);
    }
}

/// 下载类超限话术（MB 数同样由常量推导）。
fn download_too_large() -> String {
    format!(
        "文件过大（超过 {}MB）",
        MAX_DOWNLOAD_BODY_BYTES / (1024 * 1024)
    )
}

pub(crate) fn host_of(raw: &str) -> Option<String> {
    url::Url::parse(raw).ok()?.host_str().map(str::to_lowercase)
}

/// host 等于 allowed，或是其子域（`x.allowed`）。端口不参与比较（host_str 已去端口）。
pub(crate) fn host_allowed(host: &str, allowed: &str) -> bool {
    host == allowed || host.ends_with(&format!(".{allowed}"))
}

//
pub(crate) fn is_github_official_host(host: &str) -> bool {
    host == "github.com"
        || host == "objects.githubusercontent.com"
        || host == "release-assets.githubusercontent.com"
}
/// S2（审计）：拒绝指向本机/内网的 URL（SSRF 探测面）。
///
/// P1（审计修复）：改用 url::Url 解析 host（手写解析不识别十进制/十六进制/
/// 八进制 IP 字面量，如 `http://2130706433/` == 127.0.0.1，可绕过判定），
/// 并补齐数字字面量的归一化识别。"域名解析到内网 IP"的 rebinding 不在本次
/// 防线内（需解析后二次校验，成本高且本命令仅受信窗口可达）。
pub(crate) fn reject_private_target(url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(url).map_err(|_| "仅支持 http/https 链接".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("仅支持 http/https 链接".into());
    }
    // `host_str()` 对 IPv6 返回带方括号的 "[::1]"，`parse::<IpAddr>()` 必然
    // 失败——此前的 IPv6 判定分支因此从未执行，`http://[::1]/` 与
    // `http://[::ffff:127.0.0.1]/` 全部放行。改用结构化 `host()` 判定。
    let Some(host) = parsed.host() else {
        return Err("禁止访问本机地址".into());
    };
    match host {
        url::Host::Ipv4(v4) => {
            if is_private_v4(v4) {
                return Err("禁止访问内网地址".into());
            }
        }
        url::Host::Ipv6(v6) => {
            if is_private_v6(v6) {
                return Err("禁止访问内网地址".into());
            }
        }
        url::Host::Domain(domain) => {
            let lower = domain.to_ascii_lowercase();
            if lower.is_empty() || lower == "localhost" || lower.ends_with(".localhost") {
                return Err("禁止访问本机地址".into());
            }
            // url crate 已把标准数字写法归一为 Host::Ipv4；这里兜底它不识别的
            // 十进制整数 / 0x 前缀 / 八进制段等变体，命中即按 IPv4 判定。
            if let Some(v4) = parse_ipv4_lenient(domain) {
                if is_private_v4(v4) {
                    return Err("禁止访问内网地址".into());
                }
            }
        }
    }
    Ok(())
}

fn is_private_v4(v4: std::net::Ipv4Addr) -> bool {
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
}

/// RM-03：解析 host 的全部地址并逐个过内网判定，返回**可直接建连**的地址表。
///
/// 只判字面量（`reject_private_target`）挡不住「域名解析到内网」的绕过：
/// `127.0.0.1.nip.io`、内网 DNS 记录、rebinding 都要解析后才露真身。返回的
/// 地址表同时用作建连目标，判定与连接不会发生二次解析（无 TOCTOU 窗口）。
///
/// 注意：本函数做**系统 DNS 查询**，必须在阻塞上下文（spawn_blocking 线程）
/// 里调用，不能直接放在 async 命令体内。
pub(crate) fn resolve_public_socket_addrs(
    host: &str,
    port: u16,
) -> Result<Vec<std::net::SocketAddr>, String> {
    use std::net::ToSocketAddrs;
    let addrs: Vec<std::net::SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("解析服务器地址失败: {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err("无法解析服务器地址".to_string());
    }
    if let Some(bad) = addrs.iter().find(|a| socket_addr_is_private(**a)) {
        return Err(format!("禁止访问内网地址（{bad} 解析到内网）"));
    }
    Ok(addrs)
}

/// 单个解析结果是否指向本机 / 内网（纯函数，单测覆盖）。
pub(crate) fn socket_addr_is_private(addr: std::net::SocketAddr) -> bool {
    match addr {
        std::net::SocketAddr::V4(a) => is_private_v4(*a.ip()),
        std::net::SocketAddr::V6(a) => is_private_v6(*a.ip()),
    }
}

/// 回环 / 未指定 / IPv4-mapped 与 IPv4-compatible 内嵌地址 / 链路本地
/// fe80::/10 / ULA fc00::/7 / 组播 ff00::/8 均视为内网目标。
fn is_private_v6(v6: std::net::Ipv6Addr) -> bool {
    if v6.is_loopback() || v6.is_unspecified() {
        return true;
    }
    if let Some(v4) = v6.to_ipv4_mapped() {
        return is_private_v4(v4);
    }
    if let Some(v4) = v6.to_ipv4() {
        return is_private_v4(v4);
    }
    let first = v6.segments()[0];
    (first & 0xffc0) == 0xfe80 || (first & 0xfe00) == 0xfc00 || (first & 0xff00) == 0xff00
}

/// 解析点分十进制/整数/0x 十六进制/前导零八进制混合写的 IPv4 字面量；
/// 不是 v4 字面量则返回 None（交给后续域名处理）。兼容 `127.1` 这类
/// 省略写法（== 127.0.0.1），与浏览器/系统解析行为对齐。
fn parse_ipv4_lenient(host: &str) -> Option<std::net::Ipv4Addr> {
    if !host.contains('.') {
        let v = parse_u32_radix(host)?;
        return Some(std::net::Ipv4Addr::from(v));
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() > 4 {
        return None;
    }
    let mut value: u32 = 0;
    for (i, p) in parts.iter().enumerate() {
        let last = i + 1 == parts.len();
        let n = parse_u32_radix(p)? as u64;
        if last {
            // 最后一段占据剩余低位字段："127.1" 这类 2 段写法占 24 位
            // （== 127.0.0.1），与系统 inet_aton 语义对齐。
            let shift = 8u64 * (5 - parts.len() as u64);
            if shift == 0 || shift > 24 || n >= (1u128 << shift) as u64 {
                return None;
            }
            // 已累计的高位段整体上移，让出低位给最后一段。
            value = (((value as u64) << shift) | n) as u32;
        } else {
            if n > 255 {
                return None;
            }
            value = (((value as u64) << 8) | n) as u32;
        }
    }
    Some(std::net::Ipv4Addr::from(value))
}

/// 按前缀解析无符号整数：`0x` 十六进制、前导 `0` 八进制、其余十进制。
fn parse_u32_radix(s: &str) -> Option<u32> {
    let s = s.trim();
    let (radix, digits) = if let Some(h) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        (16u32, h)
    } else if s.len() > 1 && s.starts_with('0') {
        (8u32, &s[1..])
    } else {
        (10u32, s)
    };
    if digits.is_empty() {
        return None;
    }
    u32::from_str_radix(digits, radix).ok()
}
//
#[tauri::command]
pub async fn download_gallery_file(
    window: tauri::Window,
    app: tauri::AppHandle,
    url: String,
    expected_sha256: String,
) -> CommandResult<String> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    let want = expected_sha256.trim().to_lowercase();
    if want.len() != 64 || !want.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("画廊清单缺少合法的 sha256 校验值".into());
    }
    reject_private_target(&url)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包本身返回 `Result<_, String>`）。
    blocking_msg(move || -> Result<String, String> {
        // SEC-2：此处有意保留 http://——完整性由必填 sha256（上方 64-hex
        // 校验 + 流式比对、失败删 .part）封死，on-path 篡改最坏只损机密性
        // （预置包是纯读取不解压的样式 JSON，无执行面）；不与更新链同钉
        // https 是为了兼容仅 http 可达的自建源。收紧与否见第七轮报告 SEC-2。
        if !url.starts_with("https://") && !url.starts_with("http://") {
            return Err("仅支持 http/https 链接".into());
        }
        // P2-13：钉死解析结果（rebinding 防线）。与文本代理同法——普通
        // `FetchSpec::get`（共享客户端、pin=false）下 `reject_private_target`
        // 只判字面量，`http://attacker.test/` 在 A 记录指向内网时仍可穿透：
        // 发起 GET 并以字节数 / 耗时做端口探测侧信道。
        let mut resp = fetch_guarded(
            &url,
            &FetchSpec::get_pinned(std::time::Duration::from_secs(60)),
            &reject_private_target,
        )?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status()));
        }
        if resp
            .content_length()
            .is_some_and(|len| len > MAX_DOWNLOAD_BODY_BYTES)
        {
            return Err(download_too_large());
        }
        let dir = crate::vela_data_dir(&app)
            .map_err(|e| format!("数据目录不可用：{e}"))?
            .join("gallery-dl");
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败：{e}"))?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let final_path = dir.join(format!("preset-{stamp}.velapreset"));
        let part_path = dir.join(format!("preset-{stamp}.part"));

        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        let mut file =
            std::fs::File::create(&part_path).map_err(|e| format!("创建临时文件失败：{e}"))?;
        let mut written: u64 = 0;
        let mut chunk = [0u8; 64 * 1024];
        use std::io::{Read, Write};
        loop {
            let n = resp
                .read(&mut chunk)
                .map_err(|e| format!("读取响应失败：{e}"))?;
            if n == 0 {
                break;
            }
            written += n as u64;
            if written > MAX_DOWNLOAD_BODY_BYTES {
                let _ = std::fs::remove_file(&part_path);
                return Err(download_too_large());
            }
            hasher.update(&chunk[..n]);
            file.write_all(&chunk[..n])
                .map_err(|e| format!("写入文件失败：{e}"))?;
        }
        let got = digest_hex(&hasher.finalize());
        if got != want {
            let _ = std::fs::remove_file(&part_path);
            return Err("校验失败（sha256 不匹配），已丢弃下载文件".to_string());
        }
        // RD-07：.part → 正式名的发布属「原子替换」（同一秒重下会撞名），
        // 走统一改名实现（Windows 上 MoveFileExW + WRITE_THROUGH）。
        crate::storage_util::replace_file(&part_path, &final_path)
            .map_err(|e| format!("落盘失败：{e}"))?;
        Ok(final_path.to_string_lossy().into_owned())
    })
    .await
}
/// P1-11：`fetch_url_text` 的固定白名单（与 `tauri.conf.json` 的 `connect-src`
/// 同源，另加节日/画廊 manifest 与 GitHub 家族）。新增一个受信代理数据源时，
/// 必须同时改这里与 CSP——只改一处会让「webview 直连」与「Rust 代理」两种
/// 取数方式的安全边界不一致。
const FETCH_PUBLIC_HOSTS: &[&str] = &[
    "api.open-meteo.com",
    "geocoding-api.open-meteo.com",
    "air-quality-api.open-meteo.com",
    "archive-api.open-meteo.com",
    "lrclib.net",
    "open.er-api.com",
    "api.frankfurter.app",
    "speed.cloudflare.com",
    "www.gstatic.com",
    "ipwho.is",
    "api.ip.sb",
    "www.google.com",
    "icons.duckduckgo.com",
    // 节假日 JSON（holiday-cn）与画廊 manifest（GitHub raw）
    "raw.githubusercontent.com",
    // 更新源 / releases API / GitHub 302 CDN
    "github.com",
    "api.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "codeload.github.com",
];

/// fetch_url_text 的用途分域校验（纯函数，单测覆盖）。
///
/// 返回 Err 表示该 URL 不在本次调用的用途允许范围内。重定向的每一跳也过这里。
pub(crate) fn check_fetch_target(
    raw: &str,
    purpose: &str,
    update_host: Option<&str>,
) -> Result<(), String> {
    let parsed = url::Url::parse(raw).map_err(|_| "仅支持 http/https 链接".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("仅支持 http/https 链接".into());
    }
    // 用户信息（`https://evil.com@real.com/`）会让「看到的域」与「实际的域」
    // 不一致，代理层一律拒绝。
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("链接不得包含用户名或密码".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "链接缺少主机名".to_string())?
        .to_ascii_lowercase();

    match purpose {
        // ICS 订阅源由用户自填，无法穷举：保留任意主机，但要求形如订阅源。
        "calendar" => {
            let path = parsed.path().to_ascii_lowercase();
            let looks_like_ics = path.ends_with(".ics") || path.contains("ical");
            if !looks_like_ics {
                return Err("日历订阅链接必须指向 .ics / ical 资源".into());
            }
            if parsed.query().map(|q| q.len()).unwrap_or(0) > 512 {
                return Err("日历订阅链接的查询串过长".into());
            }
            Ok(())
        }
        // 画廊源可由用户填任意直链，保留任意 https 主机，但只允许设置窗调用。
        "gallery" => Ok(()),
        // 更新源：用户配置的域（含子域）+ GitHub 官方域。
        "update" => {
            if let Some(allowed) = update_host {
                if host_allowed(&host, allowed) {
                    return Ok(());
                }
            }
            if is_github_official_host(&host) || host == "api.github.com" {
                return Ok(());
            }
            Err(format!("更新地址域名 {host} 不在已配置更新源的允许范围内"))
        }
        _ => {
            if FETCH_PUBLIC_HOSTS
                .iter()
                .any(|allowed| host_allowed(&host, allowed))
            {
                Ok(())
            } else {
                Err(format!("代理拉取不允许访问 {host}（不在白名单内）"))
            }
        }
    }
}

/// W-016/W-018 通用文本拉取：ICS 日历订阅与节假日 JSON 在 webview 里会被
/// CORS 拦截（Google/Outlook 不发 Access-Control-Allow-Origin），因此由 Rust
/// 侧代理拉取。async + spawn_blocking，避免阻塞 IPC 线程；限制 2MB 与
/// http/https scheme，防止被当作任意文件读取通道。
///
/// P1-11（深度审查修复）：本命令此前是**任意公网出口**——CSP 的 `connect-src`
/// 白名单只约束 webview 直连，管不到 Rust 代理；与 `read_text_preview` 组合
/// 可把备份/便签/剪贴板片段 base64 后外带。现在按 `purpose` 分域：
///  - 缺省 / `"public"`：只允许 CSP 同源白名单（天气/歌词/汇率/IP/节假日/
///    画廊 manifest）与 GitHub 家族域；
///  - `"update"`：额外允许用户配置的更新源域（GitHub 302 兜底同 `is_github_official_host`）；
///  - `"calendar"`：ICS 订阅源由用户自行填写（Google/Outlook/自建），无法穷举，
///    故保留任意 https 主机，但要求路径形如 ICS（`.ics` / 含 `ical`）且查询串
///    ≤512 字符——把「拿来当通用外带通道」的成本抬高，同时不影响真实订阅。
#[tauri::command]
pub async fn fetch_url_text(
    window: tauri::Window,
    app: tauri::AppHandle,
    url: String,
    purpose: Option<String>,
) -> CommandResult<String> {
    // S1/S2（审计）：拒绝内网目标；P2 收窄（require_cap 收口）：调用方是
    // 设置页（画廊 / 更新）与 widget（天气 / 日历），定档 Cap::Ui——snip /
    // taskbar-net 没有代理拉取需求，不该因在 trusted 名单里顺带获得公网
    // 出口能力（零交互/可注入面越小越好）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    reject_private_target(&url)?;
    let purpose = purpose.unwrap_or_else(|| "public".to_string());
    // 画廊源是用户自填直链（可能是任意主机），只允许设置窗使用——设置窗
    // 本就是完整受信面，不给 widget / snip / taskbar-net 开这个口。
    if purpose == "gallery" {
        crate::require_settings_window(&window)?;
    }
    let update_host = if purpose == "update" {
        configured_update_host(&app)
    } else {
        None
    };
    check_fetch_target(&url, &purpose, update_host.as_deref())?;
    let update_host = update_host.clone();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        if !url.starts_with("https://") && !url.starts_with("http://") {
            return Err("仅支持 http/https 链接".to_string());
        }
        // P1（审计修复）：每一跳重定向都重新执行内网拒绝校验；P1-11 追加同域
        // 校验——受信源上的开放重定向不能把代理带到白名单之外。
        let guard = move |u: &str| -> Result<(), String> {
            reject_private_target(u)?;
            check_fetch_target(u, &purpose, update_host.as_deref())
        };
        // P2-12：钉死解析结果（rebinding 防线）。
        let mut resp = fetch_guarded(
            &url,
            &FetchSpec::get_pinned(std::time::Duration::from_secs(30)),
            &guard,
        )?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status()));
        }
        // 流式读取并边读边限额（此前 `resp.bytes()` 先整包缓冲再检查大小，
        // 指向超大资源即可打爆内存）；上限与话术见 MAX_TEXT_BODY_BYTES。
        ensure_content_length(resp.content_length(), MAX_TEXT_BODY_BYTES)?;
        let body = read_body_capped(&mut resp, MAX_TEXT_BODY_BYTES)?;
        String::from_utf8(body).map_err(|_| "响应不是 UTF-8 文本".to_string())
    })
    .await
}
/**/
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricPage {
    pub status: u16,
    pub body: String,
}

//
const LYRIC_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
/// 歌词引擎域名白名单（https + 精确主机）：子域伪装 / 明文 http / 内网
/// 一律不在名单内——重定向跳到这些目标时由每跳校验拦下。
fn is_lyric_host(url: &str) -> bool {
    let Ok(u) = url::Url::parse(url) else {
        return false;
    };
    if u.scheme() != "https" {
        return false;
    }
    match u.host_str() {
        Some(h) => h == "c.y.qq.com" || h == "y.qq.com" || h == "music.163.com",
        None => false,
    }
}

#[tauri::command]
pub async fn fetch_lyric_page(
    window: tauri::Window,
    url: String,
    referer: Option<String>,
    post_body: Option<String>,
) -> CommandResult<LyricPage> {
    // S1/S2（审计）：同 fetch_url_text —— 内网目标拒绝，另加域名白名单。
    // P2 收窄：调用方是设置页与 widget 音乐组件的歌词面板（本地承载），
    // 定档 Cap::Ui；snip / taskbar-net 不拉歌词。
    crate::require_cap(&window, crate::Cap::Ui)?;
    if !url.starts_with("https://") {
        return Err("仅支持 https 链接".to_string().into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        // 每一跳重定向都重新校验：域名白名单 + 内网拒绝。302 后按浏览器语义
        // 降级为 GET（POST 体不跨跳保留，由 `fetch_guarded` 统一处理）。
        let mut headers: Vec<(&str, &str)> = vec![("user-agent", LYRIC_UA)];
        if let Some(r) = referer.as_deref() {
            headers.push(("referer", r));
        }
        let spec = FetchSpec {
            post_form: post_body
                .as_deref()
                .map(|b| ("application/x-www-form-urlencoded", b)),
            headers: &headers,
            ..FetchSpec::get(std::time::Duration::from_secs(8))
        };
        let guard = |u: &str| -> Result<(), String> {
            if !is_lyric_host(u) {
                return Err("歌词代理仅放行歌词引擎域名".to_string());
            }
            reject_private_target(u)
        };
        let mut resp =
            fetch_guarded(&url, &spec, &guard).map_err(|e| e.into_message("重定向次数超限"))?;
        let status = resp.status().as_u16();
        // 流式限额读取（与 fetch_url_text 同一套上限与话术）。
        ensure_content_length(resp.content_length(), MAX_TEXT_BODY_BYTES)?;
        let body = read_body_capped(&mut resp, MAX_TEXT_BODY_BYTES)?;
        Ok(LyricPage {
            status,
            body: String::from_utf8_lossy(&body).into_owned(),
        })
    })
    .await
}
/// 网速探测兜底：webview 里测速会被 CORS / 企业代理 / 证书拦截导致"测不出
/// 来"，此命令由 Rust 侧直连流式下载已知负载，返回 (实际字节, 耗时毫秒)。
/// async + spawn_blocking；限制 32MB 与 http/https scheme。
#[tauri::command]
pub async fn net_speed_probe(
    window: tauri::Window,
    url: String,
    max_bytes: u64,
) -> CommandResult<(u64, u64)> {
    // S1/S2（审计）：同 fetch_url_text —— 内网目标拒绝。P2 收窄：调用方是
    // 设置页测速与 widget 网络状态兜底探测（lib/network.ts），定档 Cap::Ui；
    // taskbar-net 网速条的数据走 sys:stats 广播订阅（Cap::TaskbarNet），
    // 不经本命令。
    crate::require_cap(&window, crate::Cap::Ui)?;
    reject_private_target(&url)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        if !url.starts_with("https://") && !url.starts_with("http://") {
            return Err("仅支持 http/https 链接".to_string());
        }
        let max_bytes = max_bytes.clamp(1, MAX_DOWNLOAD_BODY_BYTES);
        let started = std::time::Instant::now();
        // P1（审计修复）：每一跳重定向都重新执行内网拒绝校验。
        // P2-13：钉死解析结果（rebinding 防线）——测速只看字节数 / 耗时，
        // rebinding 后足以当内网端口探针用。
        let mut resp = fetch_guarded(
            &url,
            &FetchSpec::get_pinned(std::time::Duration::from_secs(30)),
            &reject_private_target,
        )?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status()));
        }
        let mut total: u64 = 0;
        let mut buffer = [0u8; 64 * 1024];
        use std::io::Read;
        while total < max_bytes {
            let want = std::cmp::min(buffer.len() as u64, max_bytes - total) as usize;
            match resp.read(&mut buffer[..want]) {
                Ok(0) => break,
                Ok(n) => total += n as u64,
                Err(e) => return Err(format!("读取响应失败：{e}")),
            }
        }
        Ok((total, started.elapsed().as_millis() as u64))
    })
    .await
}
/// 网速探测兜底（上行）：webview 里 XHR 上传会被 CORS / 代理拦截导致"测不出
/// 来"，此命令由 Rust 侧直连 POST 不可压缩伪随机体到测速端点，返回
/// (发送字节, 耗时毫秒)。与 net_speed_probe 同一安全约束（受信窗口 +
/// 内网目标拒绝 + 8MB 上限）。耗时含建连与完整请求体送出，是单窗口均值。
#[tauri::command]
pub async fn net_upload_probe(
    window: tauri::Window,
    url: String,
    bytes: u64,
) -> CommandResult<(u64, u64)> {
    // S1/S2（审计）：同 net_speed_probe —— 内网目标拒绝。P2 收窄：唯一
    // 调用方是设置页 ConnectionPage 的上行测速，定档 Cap::Settings（上传
    // 8MB 请求体是四条代理命令里出口能力最强的，只留给设置窗）。
    crate::require_cap(&window, crate::Cap::Settings)?;
    reject_private_target(&url)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        if !url.starts_with("https://") && !url.starts_with("http://") {
            return Err("仅支持 http/https 链接".to_string());
        }
        let size = bytes.clamp(1, 8 * 1024 * 1024) as usize;
        // LCG 伪随机体：不可压缩，防中间层透明压缩把负载压小、虚高速率。
        let mut body = Vec::with_capacity(size);
        let mut x: u32 = 0x1234_5678;
        while body.len() < size {
            x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            body.extend_from_slice(&x.to_le_bytes());
        }
        body.truncate(size);
        let started = std::time::Instant::now();
        // P2-13：同 `FetchSpec::get_pinned` 的建连口径——先把 host 解析结果
        // 整表过内网判定，再把客户端解析器钉死在该地址上，判定与建连之间不再
        // 有第二次 DNS（rebinding 窗口关闭）。这里不复用 `fetch_guarded`：它
        // 的 POST 体是 `&str` 表单，而本端点要发 8MB 二进制随机体；
        // __up 端点不重定向，客户端已禁自动跟随，故无需逐跳循环。
        let client = pinned_client_for(&url)?;
        let resp = client
            .post(&url)
            .timeout(std::time::Duration::from_secs(30))
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .body(body)
            .send()
            .map_err(|e| format!("上传失败：{e}"))?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status()));
        }
        Ok((size as u64, started.elapsed().as_millis() as u64))
    })
    .await
}
/// [WEB-PREVIEW] 内网拒绝校验的公开包装（windows.rs 网页浮层复用同一门槛）。
pub(crate) fn reject_private_target_pub(url: &str) -> Result<(), String> {
    reject_private_target(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lyric_proxy_allowlists_only_lyric_engine_hosts() {
        // 白名单：QQ（搜索 / 歌词）与网易云（搜索 / 歌词）的四个接口域。
        for ok in [
            "https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=x",
            "https://y.qq.com/",
            "https://music.163.com/api/search/get/web",
            "https://music.163.com/api/song/lyric?id=1",
        ] {
            assert!(is_lyric_host(ok), "应放行：{ok}");
        }
        // 其余域名（含子域伪装、http 明文、内网、畸形）一律拒绝——代理不是开放面。
        for bad in [
            "https://evil.example.com/",
            "https://c.y.qq.com.evil.example.com/",
            "http://music.163.com/",
            "https://127.0.0.1/api",
            "not a url",
        ] {
            assert!(!is_lyric_host(bad), "应拒绝：{bad}");
        }
    }
    /// RM-03：解析结果逐个过内网判定——域名解析到回环 / 内网同样拒绝
    /// （字面量守卫挡不住 `127.0.0.1.nip.io` 这类写法，只有解析后才露真身）。
    #[test]
    fn resolved_socket_addrs_are_screened_for_private_targets() {
        use std::net::SocketAddr;
        let parse = |s: &str| s.parse::<SocketAddr>().unwrap();
        for bad in [
            "127.0.0.1:993",
            "0.0.0.0:993",
            "10.1.2.3:993",
            "192.168.0.9:993",
            "172.16.5.4:993",
            "169.254.1.1:993",
            "[::1]:993",
            "[fe80::1]:993",
            "[fd00::1]:993",
            "[::ffff:127.0.0.1]:993",
        ] {
            assert!(socket_addr_is_private(parse(bad)), "应判内网：{bad}");
        }
        for ok in [
            "8.8.8.8:993",
            "93.184.216.34:143",
            "[2001:4860:4860::8888]:993",
        ] {
            assert!(!socket_addr_is_private(parse(ok)), "应判公网：{ok}");
        }
        // 走真实解析路径：回环字面量与 localhost 必须在解析阶段就被拒绝。
        // 不依赖外网 DNS——解析本身失败同样返回 Err，断言恒定成立。
        assert!(
            resolve_public_socket_addrs("127.0.0.1", 993).is_err(),
            "回环字面量应拒绝"
        );
        assert!(
            resolve_public_socket_addrs("localhost", 993).is_err(),
            "localhost 应拒绝"
        );
        assert!(
            resolve_public_socket_addrs("", 993).is_err(),
            "空 host 不放行"
        );
    }
    #[test]
    fn host_of_parses_host_and_lowercases() {
        assert_eq!(
            host_of("https://Vela.Example.com/a/b.exe"),
            Some("vela.example.com".into())
        );
        // 端口应被 host_str 剥离。
        assert_eq!(
            host_of("https://example.com:8443/x"),
            Some("example.com".into())
        );
        assert_eq!(host_of("not a url"), None);
    }
    #[test]
    fn host_allowed_accepts_self_and_subdomains_only() {
        assert!(host_allowed("vela.example.com", "vela.example.com"));
        assert!(host_allowed("cdn.vela.example.com", "vela.example.com"));
        assert!(host_allowed("a.b.vela.example.com", "vela.example.com"));
        assert!(!host_allowed("evil-vela.example.com", "vela.example.com"));
        assert!(!host_allowed("example.com.attacker.com", "example.com"));
        assert!(!host_allowed("example.com", "evil.com"));
    }
    //
    #[test]
    fn github_official_host_list_is_closed() {
        assert!(is_github_official_host("github.com"));
        assert!(is_github_official_host("objects.githubusercontent.com"));
        assert!(is_github_official_host(
            "release-assets.githubusercontent.com"
        ));
        assert!(!is_github_official_host("evil.github.com.attacker.com"));
        assert!(!is_github_official_host(
            "objects.githubusercontent.com.evil.io"
        ));
        assert!(!is_github_official_host("codeload.github.com"));
    }
    // P1（审计修复回归）：手写字符串解析识别不了的数字 IP 字面量必须被拒绝。
    #[test]
    fn reject_private_target_blocks_numeric_ip_forms() {
        // 十进制整数形式（此前可绕过）。
        assert!(reject_private_target("http://2130706433/x").is_err()); // 127.0.0.1
        assert!(reject_private_target("http://0x7f000001/").is_err());
        assert!(reject_private_target("http://0177.0.0.1/").is_err());
        // 省略写法。
        assert!(reject_private_target("http://127.1/").is_err());
        // 常规内网形态保持拦截。
        assert!(reject_private_target("http://127.0.0.1:8080/").is_err());
        assert!(reject_private_target("http://10.0.0.1/").is_err());
        assert!(reject_private_target("http://192.168.1.1/").is_err());
        assert!(reject_private_target("http://169.254.1.1/").is_err());
        assert!(reject_private_target("http://localhost/").is_err());
        assert!(reject_private_target("ftp://example.com/").is_err());
        assert!(reject_private_target("not a url").is_err());
        // 公网地址不受影响。
        assert!(reject_private_target("https://api.open-meteo.com/v1/x").is_ok());
        assert!(reject_private_target("http://8.8.8.8/").is_ok());
    }
    // 回归：`host_str()` 对 IPv6 带方括号，旧实现的 IPv6 分支从未执行过。
    #[test]
    fn reject_private_target_blocks_ipv6_forms() {
        assert!(reject_private_target("http://[::1]/").is_err());
        assert!(reject_private_target("http://[::]/").is_err());
        // IPv4-mapped / IPv4-compatible 内嵌形式。
        assert!(reject_private_target("http://[::ffff:127.0.0.1]/").is_err());
        assert!(reject_private_target("http://[::ffff:10.0.0.5]:8080/").is_err());
        assert!(reject_private_target("http://[::ffff:7f00:1]/").is_err());
        assert!(reject_private_target("http://[::127.0.0.1]/").is_err());
        // 链路本地 / ULA / 组播。
        assert!(reject_private_target("http://[fe80::1]/").is_err());
        assert!(reject_private_target("http://[fd00::1]/").is_err());
        assert!(reject_private_target("http://[fc00::1]/").is_err());
        assert!(reject_private_target("http://[ff02::1]/").is_err());
        // 带 zone id 的写法解析失败即拒绝（fail closed）。
        assert!(reject_private_target("http://[fe80::1%2512]/").is_err());
        // 公网 IPv6 不受影响。
        assert!(reject_private_target("http://[2001:4860:4860::8888]/").is_ok());
        assert!(reject_private_target("https://[2606:4700:4700::1111]/dns-query").is_ok());
    }
    /// P2-13：钉死解析结果的建连口径（rebinding 防线）。
    ///
    /// 只测错误/纯路径（不发起任何网络请求）：
    ///  - `localhost` 解析到回环 → `resolve_public_socket_addrs` 必须拒绝，
    ///    客户端根本不建；
    ///  - 字面量公网 IP 不走 DNS（判定表就是建连表），客户端可建成——
    ///    证明 pin 路径对正常目标不误伤；
    ///  - 无 host / 非法 URL 一律 Err（fail closed）。
    #[test]
    fn pinned_client_pins_resolved_target_and_rejects_private() {
        assert!(
            pinned_client_for("http://localhost:47310/up").is_err(),
            "解析到回环的主机必须被拒绝（不建连）"
        );
        assert!(pinned_client_for("http://127.0.0.1:47310/up").is_err());
        assert!(pinned_client_for("http://192.168.1.10/up").is_err());
        assert!(pinned_client_for("http://8.8.8.8:81/up").is_ok());
        assert!(pinned_client_for("https://8.8.8.8:8443/x").is_ok());
        assert!(pinned_client_for("file:///etc/passwd").is_err());
        assert!(pinned_client_for("not a url").is_err());
    }
    #[test]
    fn parse_ipv4_lenient_matches_inet_aton() {
        assert_eq!(
            parse_ipv4_lenient("2130706433"),
            Some(std::net::Ipv4Addr::new(127, 0, 0, 1))
        );
        assert_eq!(
            parse_ipv4_lenient("127.1"),
            Some(std::net::Ipv4Addr::new(127, 0, 0, 1))
        );
        assert_eq!(
            parse_ipv4_lenient("0x7f.0x0.0x0.0x1"),
            Some(std::net::Ipv4Addr::new(127, 0, 0, 1))
        );
        assert_eq!(
            parse_ipv4_lenient("192.168.1.10"),
            Some(std::net::Ipv4Addr::new(192, 168, 1, 10))
        );
        // 非 v4 字面量（域名 / 越界段）返回 None。
        assert_eq!(parse_ipv4_lenient("example.com"), None);
        assert_eq!(parse_ipv4_lenient("256.1.1.1"), None);
        assert_eq!(parse_ipv4_lenient("1.2.3.4.5"), None);
        assert_eq!(parse_ipv4_lenient(""), None);
    }
    // ------------------------------------------------- 重定向原语（fetch_guarded）

    /// 取「跟随到下一跳」的地址；其它结果一律失败（让断言自己说明问题）。
    fn followed(next: Result<NextHop, FetchError>) -> String {
        match next {
            Ok(NextHop::Follow(url)) => url,
            Ok(NextHop::Done) => panic!("3xx 不应被当作终态"),
            Err(e) => panic!("3xx 应继续跟随，实得错误：{e:?}"),
        }
    }

    /// 跳数预算：调用方给多少都不能超过 MAX_REDIRECTS（只能收紧）。
    #[test]
    fn redirect_budget_is_clamped_to_max() {
        assert_eq!(hop_budget(0), 0, "0 表示只做首跳（resolve_latest_tag）");
        assert_eq!(hop_budget(1), 1);
        assert_eq!(hop_budget(MAX_REDIRECTS), MAX_REDIRECTS);
        assert_eq!(hop_budget(MAX_REDIRECTS + 1), MAX_REDIRECTS, "不能放大");
        assert_eq!(hop_budget(usize::MAX), MAX_REDIRECTS, "不能放大");
        // 默认形状就是上限。
        assert_eq!(
            FetchSpec::get(std::time::Duration::from_secs(1)).follow,
            MAX_REDIRECTS
        );
    }

    /// 跳数上限：恰好 MAX_REDIRECTS 跳可跟随，第 MAX_REDIRECTS+1 次 3xx 按
    /// 循环重定向拒绝（旧实现 `for _ in 0..=MAX_REDIRECTS` 同口径）。
    #[test]
    fn redirect_chain_allows_exactly_max_hops_then_rejects() {
        let mut current = "https://example.com/0".to_string();
        let mut hops_left = hop_budget(usize::MAX);
        let mut hops_followed = 0usize;
        loop {
            match next_hop(
                &current,
                reqwest::StatusCode::FOUND,
                Some("/next"),
                hops_left,
            ) {
                Ok(NextHop::Follow(next)) => {
                    current = next;
                    hops_left -= 1;
                    hops_followed += 1;
                }
                Err(FetchError::RedirectLimit) => break,
                other => panic!("应跟随或判定超限，实得：{other:?}"),
            }
        }
        assert_eq!(hops_followed, MAX_REDIRECTS, "预算应恰为 MAX_REDIRECTS 跳");
        assert_eq!(current, "https://example.com/next", "末跳不应再前进");
    }

    /// 相对 Location 一律以当前跳为基准解析（三个调用点同一条路径）。
    #[test]
    fn relative_location_resolves_against_current_hop() {
        // 根相对。
        assert_eq!(
            followed(next_hop(
                "https://api.example.com/a/b?q=1",
                reqwest::StatusCode::FOUND,
                Some("/x/y"),
                MAX_REDIRECTS
            )),
            "https://api.example.com/x/y"
        );
        // 路径相对（保留目录）。
        assert_eq!(
            followed(next_hop(
                "https://api.example.com/a/b",
                reqwest::StatusCode::FOUND,
                Some("c"),
                MAX_REDIRECTS
            )),
            "https://api.example.com/a/c"
        );
        assert_eq!(
            followed(next_hop(
                "https://api.example.com/a/b",
                reqwest::StatusCode::FOUND,
                Some("../up"),
                MAX_REDIRECTS
            )),
            "https://api.example.com/up"
        );
        // 协议相对。
        assert_eq!(
            followed(next_hop(
                "https://api.example.com/a/b",
                reqwest::StatusCode::FOUND,
                Some("//cdn.example.com/p"),
                MAX_REDIRECTS
            )),
            "https://cdn.example.com/p"
        );
        // 绝对地址原样跟随。
        assert_eq!(
            followed(next_hop(
                "https://api.example.com/a",
                reqwest::StatusCode::FOUND,
                Some("https://other.example.com/z"),
                MAX_REDIRECTS
            )),
            "https://other.example.com/z"
        );
    }

    /// 跨 scheme 一律不跟随（只有 http(s) 内部跳转放行）。
    #[test]
    fn cross_scheme_redirects_are_rejected() {
        for loc in [
            "file:///etc/passwd",
            "ftp://example.com/x",
            "data:text/plain,hi",
            "javascript:alert(1)",
        ] {
            assert!(
                next_hop(
                    "https://example.com/a",
                    reqwest::StatusCode::FOUND,
                    Some(loc),
                    MAX_REDIRECTS
                )
                .is_err(),
                "应拒绝跨 scheme：{loc}"
            );
        }
        // http ↔ https 属同一协议族，放行（含降级）。
        assert_eq!(
            followed(next_hop(
                "http://example.com/a",
                reqwest::StatusCode::FOUND,
                Some("https://example.com/b"),
                MAX_REDIRECTS
            )),
            "https://example.com/b"
        );
        assert_eq!(
            followed(next_hop(
                "https://example.com/a",
                reqwest::StatusCode::FOUND,
                Some("http://example.com/b"),
                MAX_REDIRECTS
            )),
            "http://example.com/b"
        );
    }

    /// 非 3xx 即终态（正常单跳）：不再解析 Location，也不消耗预算。
    #[test]
    fn non_redirect_response_is_terminal() {
        for status in [
            reqwest::StatusCode::OK,
            reqwest::StatusCode::PARTIAL_CONTENT,
            reqwest::StatusCode::NOT_FOUND,
            reqwest::StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            assert!(
                matches!(
                    next_hop("https://example.com/a", status, None, MAX_REDIRECTS),
                    Ok(NextHop::Done)
                ),
                "{status} 应视为终态"
            );
            // 预算为 0 也不影响终态判定。
            assert!(matches!(
                next_hop("https://example.com/a", status, None, 0),
                Ok(NextHop::Done)
            ));
        }
    }

    /// 3xx 缺 Location：报 HTTP 状态（与旧实现同一条话术）。
    #[test]
    fn redirect_without_location_reports_status() {
        let err = next_hop(
            "https://example.com/a",
            reqwest::StatusCode::FOUND,
            None,
            MAX_REDIRECTS,
        )
        .unwrap_err();
        assert_eq!(err.into_message(REDIRECT_LIMIT_MESSAGE), "HTTP 302 Found");
        // 畸形 Location 报「重定向地址无效」。
        let err = next_hop(
            "https://example.com/a",
            reqwest::StatusCode::FOUND,
            Some("http://[::1"),
            MAX_REDIRECTS,
        )
        .unwrap_err();
        assert_eq!(err.into_message(REDIRECT_LIMIT_MESSAGE), "重定向地址无效");
    }

    /// 私网目标在**发请求之前**就被守卫拒绝（原语不建连，测试无需网络）。
    #[test]
    fn fetch_guarded_rejects_private_target_before_any_request() {
        let spec = FetchSpec::get_pinned(std::time::Duration::from_secs(1));
        for (bad, want) in [
            ("http://127.0.0.1:47310/up", "禁止访问内网地址"),
            ("http://10.1.2.3/x", "禁止访问内网地址"),
            ("http://2130706433/x", "禁止访问内网地址"),
            ("http://localhost/x", "禁止访问本机地址"),
        ] {
            let err = fetch_guarded(bad, &spec, &reject_private_target).unwrap_err();
            assert_eq!(
                err.into_message(REDIRECT_LIMIT_MESSAGE),
                want,
                "{bad} 应被守卫拒绝"
            );
        }
        // 非 http(s) 起点同样在守卫处即终止。
        let err = fetch_guarded("file:///etc/passwd", &spec, &reject_private_target).unwrap_err();
        assert_eq!(
            err.into_message(REDIRECT_LIMIT_MESSAGE),
            "仅支持 http/https 链接"
        );
        // 守卫是原语唯一的安全入口：业务守卫的话术原样透出。
        let deny = |_: &str| -> Result<(), String> {
            Err("歌词代理仅放行歌词引擎域名".into())
        };
        let err = fetch_guarded("https://evil.example.com/", &spec, &deny).unwrap_err();
        assert_eq!(
            err.into_message(REDIRECT_LIMIT_MESSAGE),
            "歌词代理仅放行歌词引擎域名"
        );
    }

    /// 私网判定不依赖调用方守卫：即使守卫放行，原语自身每一跳仍然拦。
    #[test]
    fn fetch_guarded_screens_private_targets_without_guard_help() {
        let allow_all = |_: &str| -> Result<(), String> { Ok(()) };
        let spec = FetchSpec::get(std::time::Duration::from_secs(1));
        let err = fetch_guarded("http://127.0.0.1:47310/x", &spec, &allow_all).unwrap_err();
        assert_eq!(err.into_message(REDIRECT_LIMIT_MESSAGE), "禁止访问内网地址");
    }

    /// body 上限：恰好等于上限放行，超一字节报错（Content-Length 与流式两条
    /// 路径同一条话术）。
    #[test]
    fn body_reader_enforces_text_cap() {
        use std::io::Cursor;
        let at_limit = vec![b'a'; MAX_TEXT_BODY_BYTES];
        let got = read_body_capped(&mut Cursor::new(at_limit), MAX_TEXT_BODY_BYTES).unwrap();
        assert_eq!(got.len(), MAX_TEXT_BODY_BYTES, "等于上限应放行");

        let over = vec![b'a'; MAX_TEXT_BODY_BYTES + 1];
        let err = read_body_capped(&mut Cursor::new(over), MAX_TEXT_BODY_BYTES).unwrap_err();
        assert_eq!(err, "响应过大（超过 2MB）");

        assert_eq!(
            ensure_content_length(Some(MAX_TEXT_BODY_BYTES as u64 + 1), MAX_TEXT_BODY_BYTES),
            Err("响应过大（超过 2MB）".to_string())
        );
        assert!(
            ensure_content_length(Some(MAX_TEXT_BODY_BYTES as u64), MAX_TEXT_BODY_BYTES).is_ok()
        );
        assert!(
            ensure_content_length(None, MAX_TEXT_BODY_BYTES).is_ok(),
            "缺省头不预判"
        );
        // 空响应体是合法输入（歌词接口会返回空串）。
        assert!(
            read_body_capped(&mut Cursor::new(Vec::new()), MAX_TEXT_BODY_BYTES)
                .unwrap()
                .is_empty()
        );
    }
}
