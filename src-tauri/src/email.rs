//! IMAP 邮件检查：TLS 直连拉取未读数与最近邮件列表，凭据存系统凭据库。
use std::collections::HashMap;
use std::net::TcpStream;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::command_result::{blocking_msg, CommandResult};
use crate::db::lock_db;
use crate::settings_keys::{EMAIL_ACCOUNTS_KEY, EMAIL_ACCOUNT_KEY};
use crate::AppState;

/// 单次 socket 读/写上限。IMAP 服务器不响应（网络半开、防火墙静默丢包）
/// 时让 read 挂起会永久吃死一个 async worker，本应用的小组件又按分钟级
/// 轮询邮箱，必须让每一步都能失败返回。
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// C-20：每账户进程内缓存的「最近 UID」快照。首次拉全量 SEARCH 取尾窗，
/// 之后每轮只 SEARCH 新增 UID（`UID <last+1>:*`）并与缓存合并，避免大邮箱
/// （数万封）分钟级轮询每次都做 O(n) 全量 UID 列表传输与解析。
/// RM-12：窗口宽度固定为 `SNAPSHOT_CAP`，不再随单次 `limit` 变化。
#[derive(Clone, Default)]
struct MailboxSnapshot {
    /// 最近 SNAPSHOT_CAP 封邮件的 UID（升序）；其末位即增量 SEARCH 的起点。
    recent_uids: Vec<u32>,
    /// SELECT 返回的 UIDVALIDITY。邮箱重建/迁移后 UID 会整体重排，此时缓存的
    /// 大 UID 会把真正的新邮件挤出尾窗且增量起点失效——值变化即丢弃缓存重拉。
    uid_validity: Option<u32>,
}

/// UID 快照缓存键：`(邮箱, 服务器, 端口)`（P1-11）。
///
/// 端口是凭据匹配键的一部分（见 [`account_key`]），也必须是缓存键的一部分：
/// 同一 email/server 下的 993（隐式 TLS）与 143（明文）是两个不同的邮箱
/// 连接上下文，共用一份 UID 窗口会让增量 SEARCH 的起点串台。
type MailboxCacheKey = (String, String, u16);

fn mailbox_cache() -> &'static Mutex<HashMap<MailboxCacheKey, MailboxSnapshot>> {
    static CACHE: OnceLock<Mutex<HashMap<MailboxCacheKey, MailboxSnapshot>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// SEC-4：日志用邮箱脱敏——保留首字符与域名（`a***@example.com`），滚动
/// 日志不再留档完整 PII。仅用于 log；返回给用户的错误文案不脱敏（用户
/// 自己输入的地址）。
fn mask_email(email: &str) -> String {
    match email.split_once('@') {
        Some((user, domain)) if !user.is_empty() => {
            format!("{}***@{}", user.chars().next().unwrap_or('*'), domain)
        }
        _ => "***".to_string(),
    }
}

/// 进程内（非持久）缓存读写；锁中毒时回退为空快照，最坏退化为全量 SEARCH。
fn read_snapshot(key: &MailboxCacheKey) -> MailboxSnapshot {
    mailbox_cache()
        .lock()
        .map(|m| m.get(key).cloned().unwrap_or_default())
        .unwrap_or_default()
}

fn write_snapshot(key: MailboxCacheKey, snap: MailboxSnapshot) {
    if let Ok(mut m) = mailbox_cache().lock() {
        m.insert(key, snap);
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, ts_rs::TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct EmailAccount {
    pub server: String,
    pub port: u16,
    pub email: String,
    pub password: String,
    pub use_tls: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, ts_rs::TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct EmailMessage {
    /// IMAP UID（字符串化）。UID 在邮箱内稳定，序列号会随 EXPUNGE 重排，
    /// 回写已读/删除必须用 UID 才能命中正确的邮件。
    pub id: String,
    pub from: String,
    pub subject: String,
    pub preview: String,
    pub date: String,
    pub unread: bool,
}

/* ── MIME 解码（P1：此前 subject/from/正文只 from_utf8_lossy，中文邮件是
一片 =?utf-8?B?…?= / =E4=BD=A0 编码串）。encoding_rs + base64 已是依赖。 ── */

/// RFC 2047 Q 编码：`=_`→空格、`=XX`→字节，`=` 行尾软换行丢弃。
fn decode_qp_bytes(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |c: u8| -> Option<u8> {
            match c {
                b'0'..=b'9' => Some(c - b'0'),
                b'a'..=b'f' => Some(c - b'a' + 10),
                b'A'..=b'F' => Some(c - b'A' + 10),
                _ => None,
            }
        };
        if b[i] == b'=' && i + 2 < b.len() {
            let hi = b.get(i + 1).copied().and_then(hex);
            let lo = b.get(i + 2).copied().and_then(hex);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
            // 软换行（=\r\n / =\n）或非法序列：跳过 '='，后续字符照常处理。
            if b[i + 1] == b'\r' || b[i + 1] == b'\n' {
                i += if b[i + 1] == b'\r' && b.get(i + 2) == Some(&b'\n') {
                    3
                } else {
                    2
                };
                continue;
            }
            out.push(b[i]);
            i += 1;
        } else if b[i] == b'_' {
            out.push(b' ');
            i += 1;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    out
}

fn decode_base64_lenient(s: &str) -> Vec<u8> {
    use base64::Engine;
    let cleaned: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(cleaned.as_bytes())
        .unwrap_or_else(|_| Vec::new())
}

/// 按 charset 标签把字节转成 String；未知/失败按有损 UTF-8 兜底。
fn decode_charset(bytes: &[u8], charset: &str) -> String {
    if let Some(enc) = encoding_rs::Encoding::for_label(charset.as_bytes()) {
        let (cow, _, _) = enc.decode(bytes);
        return cow.into_owned();
    }
    String::from_utf8_lossy(bytes).into_owned()
}

/// 解码单个 encoded-word `=?charset?B|Q?text?=`；非法返回 None（原样保留）。
fn decode_encoded_word(w: &str) -> Option<String> {
    let inner = w.strip_prefix("=?")?.strip_suffix("?=")?;
    // charset?encoding?text：encoding 单字符；text 里可能含 '?'（稀少），用
    // splitn(3) 保留。
    let mut parts = inner.splitn(3, '?');
    let charset = parts.next()?;
    let enc = parts.next()?;
    let text = parts.next()?;
    if charset.is_empty() || enc.is_empty() {
        return None;
    }
    let bytes = match enc {
        "B" | "b" => decode_base64_lenient(text),
        "Q" | "q" => decode_qp_bytes(text),
        _ => return None,
    };
    Some(decode_charset(&bytes, charset))
}

/// 解码整段 header 值：相邻 encoded-word 之间的线性空白按 RFC 2047 忽略，
/// 普通文本段原样保留（与编码段拼接）。
fn decode_rfc2047(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    let mut last_was_word = false;
    while let Some(start) = rest.find("=?") {
        // 找配对的 "?="；encoded-word 内不允许出现空格（RFC），遇到空白即止。
        let after = &rest[start + 2..];
        let word_end = after
            .char_indices()
            .find(|(_, c)| *c == ' ' || *c == '\t' || *c == '\r' || *c == '\n')
            .map(|(i, _)| start + 2 + i)
            .unwrap_or(rest.len());
        let candidate = &rest[start..word_end.max(start + 2)];
        match decode_encoded_word(candidate) {
            Some(decoded) => {
                let prefix = &rest[..start];
                // 前一段也是 encoded-word 且中间只有空白 → 按规范丢弃该空白。
                if !(last_was_word && prefix.trim().is_empty()) {
                    out.push_str(prefix);
                }
                out.push_str(&decoded);
                rest = &rest[word_end.min(rest.len())..];
                last_was_word = true;
            }
            None => {
                out.push_str(&rest[..word_end.max(start + 2)]);
                rest = &rest[word_end.max(start + 2).min(rest.len())..];
                last_was_word = false;
            }
        }
    }
    out.push_str(rest);
    out
}

/// 从 `key: value; a=b; c="d"` 形式的 header 值里取参数（大小写不敏感）。
fn mime_param(value: &str, key: &str) -> Option<String> {
    for seg in value.split(';').skip(1) {
        let mut kv = seg.splitn(2, '=');
        let k = kv.next()?.trim().to_ascii_lowercase();
        if k == key {
            let v = kv.next().unwrap_or("").trim();
            return Some(v.trim_matches('"').to_string());
        }
    }
    None
}

/// 极简 HTML → 文本（预览用）：剥标签、解常见实体、压空白。
fn strip_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    for (ent, ch) in [
        ("&amp;", '&'),
        ("&lt;", '<'),
        ("&gt;", '>'),
        ("&quot;", '"'),
        ("&#39;", '\''),
        ("&nbsp;", ' '),
        ("&mdash;", '—'),
        ("&hellip;", '…'),
    ] {
        out = out.replace(ent, &ch.to_string());
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 解码一段 MIME part（已有头块）：按 CTE 解传输编码，再按 charset 转码；
/// text/html 剥标签。头块与正文由调用方切好。
fn decode_part_body(body: &[u8], headers: &[(String, String)]) -> String {
    let header = |name: &str| -> Option<String> {
        headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.clone())
    };
    let cte = header("Content-Transfer-Encoding")
        .map(|v| v.to_ascii_lowercase())
        .unwrap_or_default();
    let decoded: Vec<u8> = match cte.as_str() {
        "quoted-printable" => decode_qp_bytes(&String::from_utf8_lossy(body)),
        "base64" => decode_base64_lenient(&String::from_utf8_lossy(body)),
        _ => body.to_vec(),
    };
    let charset = header("Content-Type")
        .and_then(|v| mime_param(&v, "charset"))
        .unwrap_or_else(|| "utf-8".to_string());
    let text = decode_charset(&decoded, &charset);
    let is_html = header("Content-Type")
        .map(|v| v.to_ascii_lowercase().contains("text/html"))
        .unwrap_or(false);
    if is_html {
        strip_html(&text)
    } else {
        text
    }
}

/// 预览兜底文案（服务器没回 `BODY[TEXT]` 时）。
const NO_PREVIEW: &str = "(无预览)";

/// P1-06：`BODY.PEEK[TEXT]<0.200>` 的读取接线——预览**只能**从
/// [`imap::types::Fetch::text`] 取，不能用 `body()`。
///
/// 请求串带 section + partial（`<0.200>`）时，imap-proto 把它解析成
/// `BodySection { section: Some(SectionPath::Full(MessageSection::Text)),
/// index: Some(0) }`；而 `Fetch::body()` 只匹配 `section: None`
/// （即 `BODY[]` / `RFC822`），对 `[TEXT]` **恒返回 None** ——旧实现在
/// 请求侧用 `[TEXT]`、读取侧用 `body()`，于是预览永远是 `(无预览)`，
/// 本文件整套预览解码在生产路径上是死代码。`Fetch::text()` 正是匹配
/// `Some(Full(Text))` 的访问器，请求侧与读取侧必须成对。
fn preview_from_text(text: Option<&[u8]>) -> String {
    text.map(decode_body_preview)
        .unwrap_or_else(|| NO_PREVIEW.to_string())
}

/// 把 BODY[TEXT] 原始字节解码成可读预览：multipart（边界由 TEXT 内嵌 part 头
/// 给出）取第一个 text/plain 叶子（退化 text/html）；单 part 按其头解码；
/// 无头的裸正文原样。最后取前 3 个非空行、共 200 字符。
fn decode_body_preview(raw: &[u8]) -> String {
    let lossy = String::from_utf8_lossy(raw).into_owned();

    // 头块切分：开头连续的 `Key: Value` 行；空行后即正文。返回 None 表示
    // 开头不是头块（裸正文）。
    fn split_headers(text: &str) -> Option<(Vec<(String, String)>, &str)> {
        let mut headers: Vec<(String, String)> = Vec::new();
        let mut consumed = 0usize;
        // R4-14：按**原始**行（含行尾 `\n` / `\r\n`）累计偏移。此前用
        // `text.lines()` + `trimmed.len() + 1`，对 CRLF 每行少算 1 字节，
        // 正文起点提前 (N+1) 字节（N = 头部行数）：N≥4 时切片混入头部字符，
        // base64 part 会整段错位。旧实现被 `body()` 恒 None 掩蔽，修好
        // `text()` 后即上线，故一并修正。
        for raw_line in text.split_inclusive('\n') {
            let trimmed = raw_line.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                let body_start = (consumed + raw_line.len()).min(text.len());
                if headers.is_empty() {
                    return None;
                }
                return Some((headers, &text[body_start..]));
            }
            let (k, v) = trimmed.split_once(':')?;
            if k.is_empty() || k.chars().any(|c| c.is_whitespace()) {
                return None;
            }
            headers.push((k.trim().to_string(), v.trim().to_string()));
            consumed += raw_line.len();
        }
        None
    }

    let mut fallback: Option<String> = None; // text/html 退路
    let mut plain: Option<String> = None; // text/plain 首选
    let (top_headers, _) = split_headers(&lossy).unwrap_or_default();
    let boundary = top_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("Content-Type"))
        .and_then(|(_, v)| {
            if v.to_ascii_lowercase().contains("multipart") {
                mime_param(v, "boundary")
            } else {
                None
            }
        });

    if let Some(b) = boundary {
        let delim = format!("--{}", b);
        for section in lossy.split(delim.as_str()) {
            let section = section.trim_start_matches("\r\n").trim_start_matches('\n');
            if section.starts_with("--") || section.is_empty() {
                continue; // 终止边界 / 空段
            }
            if let Some((ph, pb)) = split_headers(section) {
                let ct = ph
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("Content-Type"))
                    .map(|(_, v)| v.to_ascii_lowercase())
                    .unwrap_or_default();
                if ct.starts_with("multipart") {
                    continue; // 嵌套 multipart：浅层处理，取兄弟叶子
                }
                let decoded = decode_part_body(pb.as_bytes(), &ph);
                if ct.is_empty() || ct.starts_with("text/plain") {
                    if plain.is_none() {
                        plain = Some(decoded);
                    }
                } else if ct.starts_with("text/html") && fallback.is_none() {
                    fallback = Some(decoded);
                }
            }
        }
    } else if let Some((ph, pb)) = split_headers(&lossy) {
        let decoded = decode_part_body(pb.as_bytes(), &ph);
        let ct = ph
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("Content-Type"))
            .map(|(_, v)| v.to_ascii_lowercase())
            .unwrap_or_default();
        if ct.starts_with("text/html") {
            fallback = Some(decoded);
        } else {
            plain = Some(decoded);
        }
    }

    let text = plain.or(fallback).unwrap_or_else(|| lossy.clone());
    let clean = text
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ");
    clean.chars().take(200).collect()
}

/// 打开一个已登录、选中 INBOX 的 IMAP 会话。
///
/// 不用 `ClientBuilder::connect()`：它内部依次做无超时的 `TcpStream::connect`、
/// TLS 握手与 greeting 读取，服务器不响应时整条调用链永久挂起。这里
/// 手工建流（connect_timeout + 读/写超时）再交给 `imap::Client`，让连接
/// 建立阶段也有界。
fn open_session(account: &EmailAccount) -> Result<imap::Session<imap::Connection>, String> {
    open_session_with_validity(account).map(|(s, _)| s)
}

/// 同 open_session，并带回 SELECT INBOX 返回的 UIDVALIDITY（服务器未返回则 None）。
fn open_session_with_validity(
    account: &EmailAccount,
) -> Result<(imap::Session<imap::Connection>, Option<u32>), String> {
    // RM-03：解析 + 逐个结果过内网判定（`reject_private_email_server` 只判
    // 字面量，域名解析到内网可绕过）。返回的地址表即随后的建连目标——判定
    // 与连接用同一份结果，不存在二次解析（DNS rebinding）窗口。
    // 本函数只在 spawn_blocking 线程上跑，DNS 查询不占 async worker。
    let host = email_server_host(&account.server);
    let addrs = crate::system_integration::resolve_public_socket_addrs(&host, account.port)?;

    let mut last_err = String::from("IMAP 连接失败: 无可用地址");
    let mut tcp = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => last_err = format!("IMAP 连接失败: {e}"),
        }
    }
    let tcp = tcp.ok_or(last_err)?;
    tcp.set_read_timeout(Some(IO_TIMEOUT))
        .map_err(|e| format!("设置读超时失败: {e}"))?;
    tcp.set_write_timeout(Some(IO_TIMEOUT))
        .map_err(|e| format!("设置写超时失败: {e}"))?;

    // P2-12：加密方式只由端口推导（见 [`port_implies_tls`]），不再读调用方
    // 传入的 `use_tls`——否则被注入的渲染层可用 `{port: 143, use_tls: false}`
    // 让后端替已存账户做明文登录，把口令明文送过网络。
    let mut client = if port_implies_tls(account.port) {
        let connector =
            native_tls::TlsConnector::new().map_err(|e| format!("TLS 初始化失败: {e}"))?;
        // SNI / 证书校验用 host（已剥掉 `:port` 与 IPv6 方括号）——直接把
        // `server` 原串交给 native_tls 时，写成 `imap.example.com:993` 的账户
        // 会拿带端口的域名去校验证书。
        let stream = connector
            .connect(&host, tcp)
            .map_err(|e| format!("IMAP 连接失败: {e}"))?;
        imap::Client::new(Box::new(stream) as imap::Connection)
    } else {
        // D-11：明文 IMAP——口令以明文过网，只有端口本身表示明文（143 /
        // 1430）时才会到达这里。
        // 升级路径备注：imap 3.0-alpha 的 STARTTLS 只在 ClientBuilder 形态提供
        // （与本处手工建流加超时的封装冲突），待其 API 稳定后迁移实现。
        // SEC-4：日志不落完整邮箱（PII，随按天滚动日志明文留档）——只留首
        // 字符 + 域名，定位账号足够、脱敏到位。
        log::warn!(
            "email: 账号 {} 走明文 IMAP（端口 {} 无隐式 TLS）——口令将明文经过网络，仅建议在可信内网使用",
            mask_email(&account.email),
            account.port
        );
        imap::Client::new(Box::new(tcp) as imap::Connection)
    };
    client
        .read_greeting()
        .map_err(|e| format!("IMAP 连接失败: {e}"))?;

    let mut session = client
        .login(&account.email, &account.password)
        .map_err(|(e, _)| format!("登录失败: {e}"))?;

    let mailbox = session
        .select("INBOX")
        .map_err(|e| format!("无法选择收件箱: {e}"))?;
    Ok((session, mailbox.uid_validity))
}

/* ── P3-04 + 架构评审第 10 项：MailSession 适配器 ──

P3-04 的缓存动机不变：fetch / mark / delete 每条命令若都重走
TCP+TLS+LOGIN+SELECT，握手与登录往往比命令本身贵一个数量级。但旧实现把
「复用 / 过期 / 失败丢弃」三条规则只写在 `with_cached_session` 的散文注释里，
三条命令各自重复「门禁 → 私网拒绝 → UID → 阻塞池 → 凭据 → 会话 → 操作」，
且 187 行的 fetch 主体（增量 SEARCH / 尾窗 / 解码 / 兜底）零测试覆盖——
规则一旦被改坏，只有真连 IMAP 服务器才会暴露。

现在的切分：
* 命令体仍是**安全边界**：窗口闸门、私网拒绝、UID 校验、spawn_blocking、
  凭据解密全部留在那里，语义一字不改；
* [`MailSession`] 拥有编排与 transport seam（[`MailLink`] / [`MailConnector`]）；
* 会话生命周期（复用 / TTL / 失败丢弃）是 [`SessionSlot`] 的实现，不再靠注释；
* 测试用假 transport（`tests::FakeNet`）覆盖上述规则与 fetch 主体。 ── */

/// 缓存会话的存活上限：超过即视为失效（远端可能已单方面断开）。
const SESSION_TTL: Duration = Duration::from_secs(30);
/// fetch 的整体截止时间：SEARCH + 多 UID FETCH 合计上限，超时返回中文错误
/// 并丢弃会话（避免大邮箱 / 半开连接把一次拉取拖到分钟级）。
const FETCH_DEADLINE: Duration = Duration::from_secs(60);

/// transport 层错误：只承载底层库的错误文本，给用户看的中文前缀由
/// [`MailSession`] 补。这样 seam 上不需要构造 `imap::Error`（fake transport
/// 才可能实现），错误文案形状又与重构前逐字一致。
#[derive(Debug, Clone, PartialEq, Eq)]
struct LinkError(String);

impl std::fmt::Display for LinkError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// 把任意底层错误包成 [`LinkError`]（保留其 Display 文案）。
fn link_err(e: impl std::fmt::Display) -> LinkError {
    LinkError(e.to_string())
}

/// ENVELOPE From 的第一个地址（原始字节，可能仍是 RFC 2047 encoded-word）。
#[derive(Debug, Clone)]
struct RawAddress {
    name: Option<Vec<u8>>,
    mailbox: Option<Vec<u8>>,
}

/// ENVELOPE 里会话层真正会用到的三个字段。
#[derive(Debug, Clone)]
struct RawEnvelope {
    from: Option<RawAddress>,
    subject: Option<Vec<u8>>,
    date: Option<Vec<u8>>,
}

/// 一封邮件的原始摘要：seam 上就摊平成字节，解码与兜底留给会话层。
///
/// 为什么不直接把 `imap::types::Fetch` 当 seam 类型：那样 fetch 主体的解码 /
/// 尾窗 / 跳删逻辑就只能靠真服务器验证（正是本次要修的覆盖空洞）。
#[derive(Debug, Clone, Default)]
struct RawMessage {
    uid: Option<u32>,
    /// `None` = 服务器没回 ENVELOPE（原实现跳过这类 FETCH 结果）。
    envelope: Option<RawEnvelope>,
    seen: bool,
    deleted: bool,
    /// `BODY.PEEK[TEXT]<0.200>` 的原始字节。
    text: Option<Vec<u8>>,
}

/// transport seam：**一条已登录 IMAP 连接**上会话适配器需要的全部动作。
///
/// 收窄到这一层，是为了让连接生命周期可以被进程内 fake 驱动。`Send` 是硬
/// 要求——连接被缓存在 `static Mutex` 里，会跨线程（spawn_blocking 池）流动。
trait MailLink: Send {
    /// 重新 SELECT INBOX，带回其 UIDVALIDITY（服务器不回则 None）。
    fn select_inbox(&mut self) -> Result<Option<u32>, LinkError>;
    /// UID SEARCH，返回 UID 集合（无序——排序去重由会话层负责）。
    fn search(&mut self, query: &str) -> Result<Vec<u32>, LinkError>;
    /// UID FETCH 摘要（`FLAGS ENVELOPE BODY.PEEK[TEXT]<0.200>`）。
    fn fetch(&mut self, uid_set: &str) -> Result<Vec<RawMessage>, LinkError>;
    /// UID STORE `+FLAGS.SILENT`（flags 形如 `\Seen`）。
    fn store(&mut self, uid: &str, flags: &str) -> Result<(), LinkError>;
    /// UID EXPUNGE 单封（RFC 4315 UIDPLUS；不支持的服务器返回 Err）。
    fn expunge(&mut self, uid: &str) -> Result<(), LinkError>;
}

/// 真实 transport：唯一职责是把 `imap` 类型翻译到 seam 的 [`RawMessage`]。
/// 这一层刻意不承载语义（解码、兜底、尾窗、跳删都在会话层），因此会话层的
/// 全部行为都能被 fake transport 覆盖。
struct LiveLink {
    session: imap::Session<imap::Connection>,
}

impl MailLink for LiveLink {
    fn select_inbox(&mut self) -> Result<Option<u32>, LinkError> {
        let mailbox = self.session.select("INBOX").map_err(link_err)?;
        Ok(mailbox.uid_validity)
    }

    fn search(&mut self, query: &str) -> Result<Vec<u32>, LinkError> {
        Ok(self
            .session
            .uid_search(query)
            .map_err(link_err)?
            .into_iter()
            .collect())
    }

    fn fetch(&mut self, uid_set: &str) -> Result<Vec<RawMessage>, LinkError> {
        // PEEK: a plain BODY[...] fetch implicitly sets \Seen on the server, so a
        // read-only widget polling the inbox would mark the newest mail as read
        // for every other device.
        let fetches = self
            .session
            .uid_fetch(uid_set, "(FLAGS ENVELOPE BODY.PEEK[TEXT]<0.200>)")
            .map_err(link_err)?;
        Ok(fetches.iter().map(raw_from_fetch).collect())
    }

    fn store(&mut self, uid: &str, flags: &str) -> Result<(), LinkError> {
        self.session
            .uid_store(uid, format!("+FLAGS.SILENT ({flags})"))
            .map_err(link_err)
            .map(|_| ())
    }

    fn expunge(&mut self, uid: &str) -> Result<(), LinkError> {
        self.session.uid_expunge(uid).map_err(link_err).map(|_| ())
    }
}

/// `imap::types::Fetch` → [`RawMessage`]：纯翻译，不补任何默认值。
fn raw_from_fetch(fetch: &imap::types::Fetch) -> RawMessage {
    let envelope = fetch.envelope();
    let flags = fetch.flags();
    RawMessage {
        uid: fetch.uid,
        envelope: envelope.map(|e| RawEnvelope {
            // 只取第一个 From 地址：小组件的单行展示从来只用它。
            from: e
                .from
                .as_ref()
                .and_then(|addrs| addrs.first())
                .map(|a| RawAddress {
                    name: a.name.as_ref().map(|n| n.to_vec()),
                    mailbox: a.mailbox.as_ref().map(|m| m.to_vec()),
                }),
            subject: e.subject.as_ref().map(|s| s.to_vec()),
            date: e.date.as_ref().map(|d| d.to_vec()),
        }),
        seen: flags.iter().any(|f| f == &imap::types::Flag::Seen),
        deleted: flags.iter().any(|f| f == &imap::types::Flag::Deleted),
        text: fetch.text().map(|t| t.to_vec()),
    }
}

/// 新建连接的结果：`(连接, SELECT INBOX 得到的 UIDVALIDITY)`。单独起别名
/// 是因为元组嵌在 `Result` 里直接写可读性太差。
type OpenedLink = Result<(Box<dyn MailLink>, Option<u32>), String>;

/// transport seam 的另一半：**怎么建连接**（DNS → TCP → TLS → LOGIN →
/// SELECT）。与 [`MailLink`] 拆开是因为「该不该建」是会话层的决策，「怎么建」
/// 才是网络层的事；fake 只要替掉这两者就能驱动整条编排。
trait MailConnector {
    fn connect(&self, account: &EmailAccount) -> OpenedLink;
}

/// 真实连接器：直通 [`open_session_with_validity`]——内网解析拒绝、端口推导
/// TLS、socket 超时全部仍在原处，安全语义不变。
struct LiveConnector;

impl MailConnector for LiveConnector {
    fn connect(&self, account: &EmailAccount) -> OpenedLink {
        let (session, uid_validity) = open_session_with_validity(account)?;
        Ok((Box::new(LiveLink { session }), uid_validity))
    }
}

/// 生产路径唯一的连接器实例（无状态，可安全共享）。
static LIVE_CONNECTOR: LiveConnector = LiveConnector;

/// 一条缓存的连接。`opened_at` 记录**首次建立**时刻（复用时沿用，不刷新），
/// 使 TTL 约束的是会话总寿命而非「距上次使用」——远端空闲超时按总时长计，
/// 按「上次使用」续期会让会话活过服务器侧的断开点，首个操作就撞半开连接。
struct CachedLink {
    key: String,
    opened_at: Instant,
    link: Box<dyn MailLink>,
}

/// 单槽会话缓存：**复用 / 过期 / 丢弃三条规则的唯一实现**。
///
/// 这三条规则此前只写在注释里、没有任何测试保护；现在它们是本类型的方法体，
/// 由 `tests::mail_session_*` 用 fake transport 直接断言。
struct SessionSlot {
    ttl: Duration,
    cached: Option<CachedLink>,
}

impl SessionSlot {
    /// 取走可复用的连接：key 一致且未过期才复用；否则把旧连接就地丢弃
    /// （drop 即断开 TCP）——换账户 / 改口令不能串用，过期连接远端多半
    /// 已经单方面断开，继续用只会撞半开连接再赔一次超时。
    fn take_reusable(&mut self, key: &str, now: Instant) -> Option<CachedLink> {
        let reusable = matches!(
            self.cached.as_ref(),
            Some(c) if c.key == key && !session_expired(c.opened_at, now, self.ttl)
        );
        if !reusable {
            self.cached = None;
            return None;
        }
        self.cached.take()
    }

    /// 操作成功后放回槽位（沿用原 `opened_at`，TTL 仍约束总寿命）。
    fn put_back(&mut self, cached: CachedLink) {
        self.cached = Some(cached);
    }

    /// 操作失败：不放回。连接随作用域结束被 drop = 丢弃重建；**不做原地重试**
    /// ——半开连接上的第二次命令只会再失败一次，还多赔一次 IO_TIMEOUT。
    fn discard(&mut self) {
        self.cached = None;
    }
}

/// 进程内唯一的会话槽（生产实例见 [`mail_session_store`]）。用 `Mutex` 而非
/// `RwLock`：每个操作都会写（取走 / 放回）。
struct MailStore {
    slot: Mutex<SessionSlot>,
}

impl MailStore {
    fn new(ttl: Duration) -> Self {
        Self {
            slot: Mutex::new(SessionSlot { ttl, cached: None }),
        }
    }

    /// 取槽锁。中毒只说明上一次持锁线程 panic 过，槽里没有跨调用的不变式
    /// （最坏是那条可能半死的连接被当成可用 → 该次操作失败并丢弃它），因此
    /// 恢复内层数据，而不是让邮件功能永久不可用。
    fn lock(&self) -> std::sync::MutexGuard<'_, SessionSlot> {
        self.slot.lock().unwrap_or_else(|p| p.into_inner())
    }
}

fn mail_session_store() -> &'static MailStore {
    static STORE: OnceLock<MailStore> = OnceLock::new();
    STORE.get_or_init(|| MailStore::new(SESSION_TTL))
}

/// 缓存 key：server/port/email/password 的 SHA-256 十六进制摘要。口令只参与
/// 摘要、不单独留档，日志里永不出现明文（SEC-4 纪律的延续）。每个字段先喂
/// 长度再喂内容（length-prefix）：裸分隔符拼接会让 ("a@b.c", "x|y") 与
/// ("a@b.c|x", "y") 撞出同一 key，改口令可能命中旧口令的会话。
fn session_key_digest(account: &EmailAccount) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    for part in [
        account.server.as_str(),
        &account.port.to_string(),
        account.email.as_str(),
        account.password.as_str(),
    ] {
        h.update((part.len() as u64).to_le_bytes());
        h.update(part.as_bytes());
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// 会话是否已过期（纯函数，单测覆盖）。`opened_at` 距今 ≥ ttl 即失效。
fn session_expired(opened_at: Instant, now: Instant, ttl: Duration) -> bool {
    now.duration_since(opened_at) >= ttl
}

/// 整体截止时间是否已到（纯函数，单测覆盖）。
fn deadline_exceeded(now: Instant, deadline: Instant) -> bool {
    now >= deadline
}

/// 邮件会话适配器：fetch / mark_seen / delete 共用的**唯一编排**。
///
/// 职责边界（与命令体的分工就是安全边界）：
/// * 命令体：窗口闸门（`Cap::Email`）、私网拒绝、UID 校验、spawn_blocking、
///   凭据解密——全部留在命令里，语义不变；
/// * 本类型：连接生命周期（复用 / TTL / 失败丢弃）与命令语义（增量 SEARCH、
///   尾窗、解码兜底、已读/删除回写）。
struct MailSession<'a> {
    account: &'a EmailAccount,
    connector: &'a dyn MailConnector,
    store: &'a MailStore,
}

impl<'a> MailSession<'a> {
    /// 生产构造：真实 IMAP transport + 进程内会话槽。走的是同一个
    /// [`MailSession::new`]，注入点只有参数不同。
    fn live(account: &'a EmailAccount) -> Self {
        Self::new(account, &LIVE_CONNECTOR, mail_session_store())
    }

    /// 可注入构造：测试用 fake transport / 自定义 TTL 的独立会话槽驱动整条
    /// 编排（不与生产槽、也不与其它测试共享状态）。
    fn new(
        account: &'a EmailAccount,
        connector: &'a dyn MailConnector,
        store: &'a MailStore,
    ) -> Self {
        Self {
            account,
            connector,
            store,
        }
    }

    /// 拉取最近 `limit` 封邮件（整体预算见 [`FETCH_DEADLINE`]）。
    fn fetch(&self, limit: Option<u32>) -> Result<Vec<EmailMessage>, String> {
        // P3-04：单条命令仍有 IO_TIMEOUT 的 socket 超时，但 SEARCH + FETCH 多步
        // 叠加此前没有总预算，慢速服务器能把一次拉取拖到分钟级并占住
        // spawn_blocking worker。
        self.fetch_until(limit, Instant::now() + FETCH_DEADLINE)
    }

    /// 带显式截止时间的 fetch。抽出来是为了让「预算耗尽 → 报错并丢弃会话」
    /// 能被单测直接触发（否则要等 60 秒真实时间）。
    fn fetch_until(
        &self,
        limit: Option<u32>,
        deadline: Instant,
    ) -> Result<Vec<EmailMessage>, String> {
        // P1-11：端口并入缓存键（见 MailboxCacheKey）。
        let cache_key = (
            self.account.email.clone(),
            self.account.server.clone(),
            self.account.port,
        );
        self.run(|link, uid_validity| {
            // 每步网络调用前核对剩余预算；超时即 Err（会话随之丢弃，见 run）。
            let budget = |phase: &str| -> Result<(), String> {
                if deadline_exceeded(Instant::now(), deadline) {
                    return Err(format!(
                        "拉取邮件超时：{phase}前已用完 {} 秒整体时限，已断开会话，请稍后重试",
                        FETCH_DEADLINE.as_secs()
                    ));
                }
                Ok(())
            };

            // C-20：增量拉取。首次无缓存时全量 SEARCH 取尾窗；之后只 SEARCH 上次
            // 最大 UID 之后的增量，再与缓存窗口合并去重，仍取尾窗。这样既能保持
            // 每轮返回最近若干封，又避免大邮箱每轮传输/解析全量 UID 列表。
            // RM-12：尾窗宽度见 uid_windows——返回窗口由单次 limit 决定，缓存窗口
            // 固定为 SNAPSHOT_CAP。
            let mut snapshot = read_snapshot(&cache_key);
            // UIDVALIDITY 变化（邮箱重建/迁移）意味着 UID 整体重排：缓存的 UID 既不能做
            // 增量起点，也会把真正的新邮件挤出尾窗——丢弃缓存回到全量 SEARCH。
            // 服务器未返回 UIDVALIDITY 时无法校验，沿用缓存（旧行为）。
            if let (Some(cached), Some(now)) = (snapshot.uid_validity, uid_validity) {
                if cached != now {
                    snapshot.recent_uids.clear();
                }
            }
            let last_uid = snapshot.recent_uids.last().copied();
            let mut ids: Vec<u32> = snapshot.recent_uids;
            budget("增量 SEARCH")?;
            match last_uid {
                Some(last) => {
                    let query = format!("UID {}:*", last.saturating_add(1));
                    ids.extend(
                        link.search(&query)
                            .map_err(|e| format!("搜索新邮件失败: {e}"))?,
                    );
                }
                None => ids.extend(
                    link.search("ALL")
                        .map_err(|e| format!("搜索邮件失败: {e}"))?,
                ),
            }

            // UIDs are an unordered set; sort ascending so the trailing slice really is
            // the most recent messages.
            ids.sort_unstable();
            ids.dedup();
            // RM-12：返回窗口受单次 limit 约束，缓存窗口固定保留 SNAPSHOT_CAP 条——
            // 两者此前共用 `cap`，小组件以 5 条拉取后缓存只剩 5 个 UID，设置页要 20
            // 条也只能看到那 5 条（表现为「少了几封邮件」）。
            let (recent, snapshot_uids) = uid_windows(&ids, limit);

            if recent.is_empty() {
                // 空邮箱也记下本轮 UIDVALIDITY，避免下一轮再次误判为"变化"。
                write_snapshot(
                    cache_key,
                    MailboxSnapshot {
                        recent_uids: Vec::new(),
                        uid_validity,
                    },
                );
                return Ok(Vec::new());
            }

            // Exact comma-joined UID set（而非 min:max 区间）：区间端点超过现存最大
            // UID 时部分服务器会报错，精确列表无此问题。
            let range = recent
                .iter()
                .map(|u| u.to_string())
                .collect::<Vec<_>>()
                .join(",");

            budget("批量 FETCH")?;
            let fetches = link
                .fetch(&range)
                .map_err(|e| format!("获取邮件失败: {e}"))?;
            let messages: Vec<EmailMessage> = fetches.iter().filter_map(to_message).collect();

            // C-20 + RM-12：落盘**缓存窗口**（固定最近 SNAPSHOT_CAP 条），作为下一轮
            // 增量 SEARCH 起点；它不再等于本次返回条数，小组件的小 limit 不会把缓存
            // 窗口缩到 5 条、拖累随后设置页的大 limit 调用。
            write_snapshot(
                cache_key,
                MailboxSnapshot {
                    recent_uids: snapshot_uids,
                    uid_validity,
                },
            );
            Ok(messages)
        })
    }

    /// W-135 已读回写：服务器侧给邮件打上 \Seen（SILENT 免回包）。
    ///
    /// `uid` 已是校验过的 u32（[`parse_uid`] 在命令体里先跑）——会话适配器
    /// 不接受字符串，`1:*` 之类的 sequence-set 注入在这里进不来。
    fn mark_seen(&self, uid: u32) -> Result<(), String> {
        self.run(|link, _| {
            link.store(&uid.to_string(), "\\Seen")
                .map_err(|e| format!("标记已读失败: {e}"))
        })
    }

    /// W-135 删除回写：打 \Deleted 标记并 EXPUNGE 单封。
    fn delete(&self, uid: u32) -> Result<(), String> {
        self.run(|link, _| {
            let uid = uid.to_string();
            link.store(&uid, "\\Deleted")
                .map_err(|e| format!("标记删除失败: {e}"))?;
            // P2：UID EXPUNGE（RFC 4315 UIDPLUS）只清除本封——无参 expunge() 会
            // 连带永久删除**其它客户端**此前打了 \Deleted 待清理的邮件（手机/网页
            // 端回收站语义被击穿）。服务器不支持 UIDPLUS 时回退为不解删（保留
            // \Deleted 标记，由用户自己的客户端清理），仅留一条 warn。
            if link.expunge(&uid).is_err() {
                log::warn!("email: UID EXPUNGE unsupported; \\Deleted flag kept for uid {uid}");
            }
            Ok(())
        })
    }

    /// 会话编排：取/建连接 → 执行 `op` → 成功放回缓存、失败丢弃。
    ///
    /// 锁在整个 `op` 期间持有：阻塞 IMAP 调用全在 spawn_blocking 线程内（不跨
    /// await），持锁保证同一条连接不会被两个操作并发使用——IMAP 一条连接上
    /// 不允许命令流交错。
    fn run<R>(
        &self,
        op: impl FnOnce(&mut dyn MailLink, Option<u32>) -> Result<R, String>,
    ) -> Result<R, String> {
        let key = session_key_digest(self.account);
        let mut slot = self.store.lock();
        let now = Instant::now();
        let (mut link, uid_validity, opened_at) = match slot.take_reusable(&key, now) {
            Some(cached) => {
                let mut link = cached.link;
                // 复用前重新选中 INBOX：上一条命令可能停在别的 mailbox，或选中态已
                // 随远端变更失效，不重新 select 会用陈旧的邮箱视图——也拿不到当前
                // uid_validity（增量 SEARCH 的失效依据）。
                let uid_validity = link
                    .select_inbox()
                    .map_err(|e| format!("无法选择收件箱: {e}"))?;
                (link, uid_validity, cached.opened_at)
            }
            None => {
                let (link, uid_validity) = self.connector.connect(self.account)?;
                (link, uid_validity, now)
            }
        };
        match op(&mut *link, uid_validity) {
            Ok(value) => {
                slot.put_back(CachedLink {
                    key,
                    opened_at,
                    link,
                });
                Ok(value)
            }
            Err(e) => {
                // 失败丢弃：连接随 drop 断开，下一次调用重建（不原地重试）。
                slot.discard();
                Err(e)
            }
        }
    }
}

/// 原始摘要 → 前端 [`EmailMessage`]：解码 RFC 2047、补兜底文案、跳过已打
/// `\Deleted` 的邮件。这几十行原本埋在一段 187 行的闭包里、零测试覆盖，
/// 抽成纯函数后由 fake transport 完整驱动。
fn to_message(raw: &RawMessage) -> Option<EmailMessage> {
    // R4-15：服务器不支持 UIDPLUS 时 delete_email 只能打 `\Deleted` 标记
    // （不能安全 UID EXPUNGE），邮件仍留在 INBOX 里；此前列表不判该标记，
    // 用户会看到「删了又回来」。这里把已打 `\Deleted` 的邮件视同已删除
    // （跳过），真正清理留给支持 UIDPLUS 的客户端 / 服务器。
    if raw.deleted {
        return None;
    }
    // 服务器没回 ENVELOPE 的 FETCH 结果没有任何可用字段，原实现直接跳过。
    let envelope = raw.envelope.as_ref()?;

    let from = match envelope.from.as_ref() {
        Some(addr) => {
            // RFC 2047 encoded-word 解码（=?utf-8?B?…?= 的中文显示名）。
            let name = addr
                .name
                .as_ref()
                .map(|n| decode_rfc2047(&String::from_utf8_lossy(n)));
            let mailbox = addr
                .mailbox
                .as_ref()
                .map(|m| String::from_utf8_lossy(m).into_owned())
                .unwrap_or_default();
            name.filter(|n| !n.is_empty()).unwrap_or(mailbox)
        }
        None => "未知".to_string(),
    };

    let subject = envelope
        .subject
        .as_ref()
        .map(|s| decode_rfc2047(&String::from_utf8_lossy(s)))
        .unwrap_or_default();
    let subject = if subject.trim().is_empty() {
        "(无主题)".to_string()
    } else {
        subject
    };

    let date = envelope
        .date
        .as_ref()
        .map(|d| String::from_utf8_lossy(d).into_owned())
        .unwrap_or_default();
    let date = if date.is_empty() {
        "未知日期".to_string()
    } else {
        date
    };

    Some(EmailMessage {
        // P1-06：请求的是 `BODY.PEEK[TEXT]<0.200>`，读取必须走 `text()`
        // （`body()` 只匹配 `BODY[]`，对 `[TEXT]` 恒 None——见
        // `preview_from_text` 的说明与 `fetch_call_site_uses_text_accessor`）。
        id: raw.uid.map(|u| u.to_string()).unwrap_or_default(),
        from,
        subject,
        preview: preview_from_text(raw.text.as_deref()),
        date,
        unread: !raw.seen,
    })
}

/// IMAP 连接测试（设置页「测试连接」按钮）：open_session 覆盖 DNS 解析 →
/// TCP 建连 → TLS 握手 → 登录 → SELECT INBOX 全链路，任一阶段失败带回
/// 具体错误文案。用户配完账户当场验证，不用等下一次轮询才发现密码错。
/// 阻塞网络 I/O 下沉 spawn_blocking（同 fetch_emails）。
#[tauri::command]
pub async fn test_email_account(
    window: tauri::Window,
    account: EmailAccount,
) -> CommandResult<String> {
    // R4-03：闸门收口到 `Cap::Settings`——唯一消费者是设置页的连接表单
    // （connect.tsx）。此前用布尔 `trusted_window`，会把 snip / taskbar-net
    // 一起放进来（任意 host:port 的「测试连接」+ 错误串差异），与同族
    // fetch/mark/delete 的档位也不一致。
    crate::require_cap(&window, crate::Cap::Settings)?;
    // P1-10：与 fetch_emails / mark_email_seen / delete_email 同口径过内网
    // 守卫。此前只挂窗口闸门，受信窗被注入后可对 127.0.0.1:6379、内网主机
    // 循环「测试连接」，按错误串区分 DNS 失败/拒绝/超时/登录失败做端口与
    // 服务探测——同族三条命令都有守卫，唯独这条漏了。
    if let Err(e) = reject_private_email_server(&account) {
        return Err(format!("邮件服务器地址被拒绝：{e}").into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let mut session = open_session(&account)?;
        // 礼貌退出；logout 失败不影响「连接可用」的判定结论。
        let _ = session.logout();
        Ok("OK".to_string())
    })
    .await
}

/// Fetch recent emails from an IMAP server. Returns up to `limit` (5–50,
/// default 20) recent messages, identified by IMAP UID.
/// 阻塞网络 I/O 必须 spawn_blocking：async 命令体内直接阻塞会占住一个
/// async worker，多个慢 IMAP 源叠加即可饿死整个 async 运行时。
#[tauri::command]
pub async fn fetch_emails(
    window: tauri::Window,
    app: tauri::AppHandle,
    account: EmailAccount,
    limit: Option<u32>,
) -> CommandResult<Vec<EmailMessage>> {
    // P1（审计修复）：server/port 由前端任意指定，无闸门时被注入的
    // quick-note 页可让本进程向任意内网 host:port 发起 TCP 连接（错误信息
    // 可区分 DNS/拒绝/超时，构成内网端口扫描时序侧信道）。
    // P1-03：与 load_email_accounts 一致收口（布尔 trusted_window 会把
    // snip / taskbar-net 一起放进来，它们能用空口令账户借 resolve_account
    // 补出真实口令并读回最近邮件）。
    // P1-11：进一步从 Cap::Ui 收窄到 Cap::Email（settings + widget-*）——
    // launcher / super-panel 没有邮件入口，不该拿到「用已存口令拉信」的能力。
    crate::require_cap(&window, crate::Cap::Email)?;
    // M4：server 字段本身也过内网守卫——受信的 widget 窗被注入时仍可用
    // 任意 host:port 借 IMAP 连接错误做内网探测。把 host 包成 URL 形式复用
    // reject_private_target 的结构化判定（数字 IP / IPv6 / localhost / 内网段）。
    if let Err(e) = reject_private_email_server(&account) {
        return Err(format!("邮件服务器地址被拒绝：{e}").into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        // C-5：前端只回传掩码（空）密码，这里按 (email, server) 从密文库找回
        // 真实口令；明文仅在本后端闭包内存在，永不回传 webview。
        let account = resolve_account(&app, &account)?;
        // 门禁之后的编排（会话复用 / 增量 SEARCH / 尾窗 / 解码）全在
        // MailSession 里，本命令只剩安全边界。
        MailSession::live(&account).fetch(limit)
    })
    .await
}

/// RM-03：IMAP 端口白名单。此前 `account.port` 不受任何限制——受信窗被注入
/// 后可用 `host:445` 之类穿透地址守卫，借连接错误文案探测本机/内网端口。
/// 放行标准 IMAP 端口 993（IMAPS）/ 143（IMAP），P2-12 补上同族的两个常见
/// 自定义端口 1993（隐式 TLS）/ 1430（明文）——此前它们被硬拒，用户没有
/// 任何自救入口。其余端口仍拒绝，前端同口径给出可见提示。
const ALLOWED_IMAP_PORTS: [u16; 4] = [993, 143, 1993, 1430];

/// 端口是否在 IMAP 白名单内（纯函数，单测覆盖）。0 视为「未配置」，同样拒绝。
pub fn imap_port_allowed(port: u16) -> bool {
    ALLOWED_IMAP_PORTS.contains(&port)
}

/// P2-12：端口 → 加密方式（**唯一事实源**）。993 / 1993 是隐式 TLS；143 /
/// 1430 是明文 IMAP（本版无 STARTTLS 实现）。白名单外的端口按隐式 TLS
/// 兜底——守卫会在建连前拒绝它们，这里只保证函数有确定的返回值。
///
/// 调用方传入的 `use_tls` 一律被本函数覆盖（入口与落库/加载都归一），
/// 因为端口是用户唯一可见、可信的选择；让两条独立事实并存只会产出
/// 「143 + TLS」「993 + 明文」这类永远连不上的组合。
fn port_implies_tls(port: u16) -> bool {
    !matches!(port, 143 | 1430)
}

/// 按端口归一账户的 `use_tls`（见 [`port_implies_tls`]）。存量里
/// 「143 + use_tls:true」这类升级前存下的账户在加载/落库时被纠正为明文，
/// 升级后即可连上；纠正时留一条 warn 便于排查。
fn normalize_account_tls(mut account: EmailAccount) -> EmailAccount {
    let derived = port_implies_tls(account.port);
    if account.use_tls != derived {
        log::warn!(
            "email: 账户 {} 端口 {} 与存储的 use_tls={} 不一致，按端口归一为 use_tls={}",
            mask_email(&account.email),
            account.port,
            account.use_tls,
            derived
        );
    }
    account.use_tls = derived;
    account
}

/// 从 `account.server` 提取主机名：去掉 `:port` 与 IPv6 方括号，裸 IPv6
/// （无方括号、含多个冒号）整串作 host。
///
/// N-7(P3)：IPv6 字面量——`[2001:db8::1]:993` 取方括号内为 host；裸 IPv6
/// 进 probe URL 时必须重新带上方括号（裸 `http://2001:db8::1/` 解析失败会被
/// 误报为「仅支持 http/https 链接」，合法公网 IPv6 服务器被无端拒绝）。
/// P3-3（第三轮审查修复）：裸 IPv6（多个冒号）整串作 host——此前
/// `split(':').next()` 只取第一段，`fe80::1` 被截成 `fe80`、包成
/// `http://fe80/` 后按数字 IP（0.0.251.128）判为公网放行，链路本地 IPv6
/// 服务器绕过了内网拒绝。`host:port` 只含一个冒号，仍走首段提取。
fn email_server_host(server: &str) -> String {
    let s = server.trim();
    if let Some(rest) = s.strip_prefix('[') {
        rest.split(']').next().unwrap_or(rest).to_string()
    } else if s.matches(':').count() > 1 {
        s.to_string()
    } else {
        s.split(':').next().unwrap_or("").to_string()
    }
}

/// M4 内网守卫（fetch/mark/delete 三条连接命令共用，P2 补齐对称性）：端口
/// 白名单 + 把 server host 包成 URL 形式复用 `reject_private_target` 的结构化
/// 判定。
///
/// RM-03：本函数只做**字面量**判定（必须够快、且不能阻塞 async 命令体）。
/// 「域名解析到内网」的绕过由 `open_session_with_validity` 里的
/// `resolve_public_socket_addrs` 兜住——那里在阻塞线程上解析、逐个结果过
/// `is_private_v4/v6`，并用同一份地址建连。
fn reject_private_email_server(account: &EmailAccount) -> Result<(), String> {
    if !imap_port_allowed(account.port) {
        return Err(format!(
            "IMAP 端口 {} 不在允许范围（仅支持 993 / 143 / 1993 / 1430）",
            account.port
        ));
    }
    let host_raw = email_server_host(&account.server);
    if host_raw.is_empty() {
        return Err("邮件服务器地址为空".into());
    }
    let host = if host_raw.contains(':') {
        format!("[{host_raw}]")
    } else {
        host_raw
    };
    let probe = format!("http://{host}/");
    crate::system_integration::reject_private_target(&probe)
}

/// 单次返回条数上限（limit 的合法区间与默认值）。
const FETCH_LIMIT_DEFAULT: u32 = 20;
const FETCH_LIMIT_MIN: u32 = 5;
const FETCH_LIMIT_MAX: u32 = 50;
/// RM-12：缓存窗口固定保留的 UID 条数，**独立于单次 limit**。
const SNAPSHOT_CAP: usize = FETCH_LIMIT_MAX as usize;

/// 把一次调用的 limit 归一为返回条数（5–50，默认 20）。
fn fetch_limit(limit: Option<u32>) -> usize {
    limit
        .unwrap_or(FETCH_LIMIT_DEFAULT)
        .clamp(FETCH_LIMIT_MIN, FETCH_LIMIT_MAX) as usize
}

/// RM-12：从「已升序去重的 UID 列表」算出两个窗口——`(本次返回, 缓存保留)`。
/// 返回窗口受单次 limit 约束；缓存窗口固定取尾 SNAPSHOT_CAP 条，与本次
/// 调用无关。此前两者共用 `limit.unwrap_or(20).clamp(5,50)`，小组件先以 5 条
/// 拉取后，设置页以 20 条调用只能看到 5 条旧 UID（纯函数，单测覆盖）。
fn uid_windows(ids: &[u32], limit: Option<u32>) -> (Vec<u32>, Vec<u32>) {
    let tail = |n: usize| -> Vec<u32> { ids[ids.len().saturating_sub(n)..].to_vec() };
    (tail(fetch_limit(limit)), tail(SNAPSHOT_CAP))
}

/// C-4：UID 必须是单个非空 32 位整数，拒绝 `,` `*` `:` 等 sequence-set 注入，
/// 防止被篡改的渲染层把 `1:*` 这类区间送入 UID STORE 误删全邮箱。
fn parse_uid(uid: &str) -> Result<u32, String> {
    if uid.is_empty() || !uid.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("无效的邮件 UID: {uid}"));
    }
    uid.parse::<u32>()
        .map_err(|_| format!("无效的邮件 UID: {uid}"))
}

/// W-135 已读回写：服务器侧给邮件打上 \Seen（SILENT 免回包）。
#[tauri::command]
pub async fn mark_email_seen(
    window: tauri::Window,
    app: tauri::AppHandle,
    account: EmailAccount,
    uid: String,
) -> CommandResult<()> {
    // P1-03 + P1-11：`Cap::Email`（settings + widget-*）——snip / taskbar-net /
    // launcher / super-panel 都不再能用已存口令回写服务器状态。
    crate::require_cap(&window, crate::Cap::Email)?;
    // M4（P2 补齐与 fetch 的对称性）：连接前同样过内网守卫，堵住借
    // mark/delete 的连接错误差异做内网探测的侧信道。
    if let Err(e) = reject_private_email_server(&account) {
        return Err(format!("邮件服务器地址被拒绝：{e}").into());
    }
    // C-4：UID 校验仍在命令体里先跑（在阻塞池与凭据解密之前就拒绝），会话
    // 适配器只接受已校验的 u32——`1:*` 这类 sequence-set 注入走不到 STORE。
    let uid = parse_uid(&uid)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        // C-5：同上，明文仅在后端按需解密。
        let account = resolve_account(&app, &account)?;
        // P3-04：复用缓存会话（命中免 TCP+TLS+LOGIN+重选 INBOX）；socket 仍带
        // 30s 读写超时（IO_TIMEOUT），命令出错即丢弃会话。
        MailSession::live(&account).mark_seen(uid)
    })
    .await
}

/// W-135 删除回写：打 \Deleted 标记并 EXPUNGE，真实删除服务器邮件。
#[tauri::command]
pub async fn delete_email(
    window: tauri::Window,
    app: tauri::AppHandle,
    account: EmailAccount,
    uid: String,
) -> CommandResult<()> {
    // P1-03 + P1-11：`Cap::Email`（settings + widget-*）——低信任窗（snip /
    // taskbar-net）与非邮件宿主（launcher / super-panel）都不能走
    // `\Deleted + UID EXPUNGE` 永久删服务器邮件。
    crate::require_cap(&window, crate::Cap::Email)?;
    // M4（P2 补齐与 fetch 的对称性）：同上。
    if let Err(e) = reject_private_email_server(&account) {
        return Err(format!("邮件服务器地址被拒绝：{e}").into());
    }
    let uid = parse_uid(&uid)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        // C-5：同上，明文仅在后端按需解密。
        let account = resolve_account(&app, &account)?;
        // P3-04：复用缓存会话（socket 仍带 30s 读写超时）。\Deleted 标记与
        // UID EXPUNGE 的顺序、UIDPLUS 退化处理都在适配器里。
        MailSession::live(&account).delete(uid)
    })
    .await
}

/// W-134 多账户：保存账户列表（整体覆盖写，SQLite settings 表）。
///
/// 密码经 DPAPI（CryptProtectData，当前用户 scope）加密后才入库：settings
/// 表会随 export_all 进备份文件，明文密码等于随备份到处复制。加密值带
/// `dpapi:` 前缀（base64），读取时按前缀识别。
#[tauri::command]
pub async fn save_email_accounts(
    window: tauri::Window,
    app: tauri::AppHandle,
    accounts: Vec<EmailAccount>,
) -> CommandResult<()> {
    /* P1（审计修复）+ P2-14：凭据写入只给**设置窗**（`Cap::Settings`）。
    `trusted_window` 会把 snip / taskbar-net 等低信任窗一起放进来——它们
    覆写邮件账户等于替换收信凭据（并随备份外流）。 */
    crate::require_cap(&window, crate::Cap::Settings)?;
    // 同步命令在 Tauri 主线程上锁库：备份/导入持锁期间会冻结所有窗口并让
    // 低级鼠标钩子超时被摘（R1 规则），与其余 DB 命令一致下沉到阻塞池。
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let state = app.state::<AppState>();
        // C-5：前端对未改动的账户只回传掩码（空）密码；按[`account_key`]
        // （邮箱 + 服务器 + **端口**）找回已加密的存量密码，避免把空密码覆盖
        // 写回导致下次登录失败。
        //
        // P1-11：键里必须带端口——否则「改端口 + 空密码」会把旧口令原样搬到
        // 新端口下（993 隐式 TLS → 143 明文），凭据在用户不知情时降级复用。
        // 键不一致时**故意**不沿用旧密码：落库的是空口令，下一次 resolve 会
        // 明确要求重输，而不是拿旧口令去连一个安全语义不同的端口。
        let stored = read_stored_accounts_encrypted(&state)?;
        let mut password_by_key: HashMap<(String, String, u16), String> = stored
            .iter()
            .map(|a| (account_key(a), a.password.clone()))
            .collect();

        let mut out = Vec::with_capacity(accounts.len());
        for a in accounts {
            // P2-12：落库前按端口归一 use_tls——端口是加密方式的唯一事实源，
            // 前端传入的 use_tls 不再原样存下（避免「143 + TLS」这类死组合）。
            let mut a = normalize_account_tls(a);
            if a.password.is_empty() {
                let key = account_key(&a);
                if let Some(enc) = password_by_key.remove(&key) {
                    a.password = enc;
                } else if stored
                    .iter()
                    .any(|s| {
                        let k = account_key(s);
                        k.0 == key.0 && k.1 == key.1 && k.2 != key.2
                    })
                {
                    // 明确留痕：旧口令存在但连接参数（server/port）变了，本次
                    // 故意不沿用——落库空口令，下次 resolve 明确要求重输。
                    log::warn!(
                        "email: 账户 {} 的连接参数变更（server/port），已存密码不再沿用，需用户重输",
                        mask_email(&a.email)
                    );
                }
            } else {
                a.password = crate::dpapi::protect_secret(&a.password)?;
            }
            out.push(a);
        }
        let json = serde_json::to_string(&out).map_err(|e| format!("序列化失败: {e}"))?;
        // lock_db recovers from a poisoned mutex; a raw .lock() would permanently
        // kill email save/load after any unrelated panic.
        let db = lock_db(&state.db).map_err(|e| format!("数据库锁定失败: {e}"))?;
        // C10：凭据行的唯一写入口（密钥类别由 settings_keys 判定，裸 SQL 在
        // 此已删除——它曾绕过 set/delete/备份三处全部口径）。
        crate::repositories::SettingsRepo::put_credential(&db, EMAIL_ACCOUNTS_KEY, &json)
            .map_err(|e| format!("保存失败: {e}"))?;
        Ok(())
    })
    .await
}

/// C-5：读取 `email:accounts`（仍为 DPAPI 密文），不解密。用于校验已有
/// 账户与按索引找回真实密码 —— 明文只在后端按需解密、永不下发 webview。
fn read_stored_accounts_encrypted(state: &AppState) -> Result<Vec<EmailAccount>, String> {
    let db = lock_db(&state.db).map_err(|e| format!("数据库锁定失败: {e}"))?;
    read_stored_accounts_from_db(&db)
}

/// N-1：按已持锁连接读账户列表（供 load_email_accounts 在同一锁内完成
/// 「读列表 + 探测新键行是否存在」，避免二次加锁）。
fn read_stored_accounts_from_db(db: &rusqlite::Connection) -> Result<Vec<EmailAccount>, String> {
    let result: Result<String, _> = db.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        rusqlite::params![EMAIL_ACCOUNTS_KEY],
        |row| row.get(0),
    );
    match result {
        Ok(json) => serde_json::from_str(&json).map_err(|e| format!("反序列化失败: {e}")),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(Vec::new()),
        Err(e) => Err(format!("加载失败: {e}")),
    }
}

/// 凭据匹配键（P1-11）：`(邮箱, 规范化服务器, 端口)`。
///
/// 此前只匹配 `(email, server)`，而 **TLS 由调用方传入的 `port` 推导**——
/// 受信窗（当时的闸门是 `Cap::Ui`，含 launcher / super-panel）被注入后，
/// 拿一条已存账户 + `port=143` 就能让后端用**已存的真实口令**去走明文 IMAP：
/// 凭据被复用在一个完全不同的安全语义下，用户毫无感知。把端口并入键之后，
/// 「连接安全参数」变了就匹配不上，后端拒绝复用旧口令。
///
/// 服务器名归一为 trim + 小写（IMAP 主机名大小写不敏感）；邮箱保持原样
/// （IMAP 用户名部分可能区分大小写，规范化反而会让合法账户匹配失败）。
fn account_key(a: &EmailAccount) -> (String, String, u16) {
    (
        a.email.trim().to_string(),
        a.server.trim().to_ascii_lowercase(),
        a.port,
    )
}

/// 从已存账户里挑出可复用的密文口令（P1-11）。
#[derive(Debug, PartialEq)]
enum StoredPassword {
    /// 键完全一致：返回存储的密文。
    Found(String),
    /// 同一邮箱存在，但服务器或端口不同——「连接参数已变更」。
    ParamsChanged,
    /// 没有这个账户。
    Missing,
}

/// 纯函数形式的凭据解析（便于单测；`resolve_account` 只负责解密与报错）。
fn pick_stored_password(stored: &[EmailAccount], want: &EmailAccount) -> StoredPassword {
    let key = account_key(want);
    if let Some(hit) = stored.iter().find(|s| account_key(s) == key) {
        return StoredPassword::Found(hit.password.clone());
    }
    // 同邮箱、但服务器或端口不同 = 连接参数被改过。单独一档，让错误文案能
    // 明确指向「重新输入密码」，而不是笼统的「未配置密码」。
    let params_changed = stored.iter().any(|s| {
        let k = account_key(s);
        k.0 == key.0 && (k.1 != key.1 || k.2 != key.2)
    });
    if params_changed {
        StoredPassword::ParamsChanged
    } else {
        StoredPassword::Missing
    }
}

/// C-5：前端只持有掩码（空）密码；按 [`account_key`] 从密文库找回真实
/// 解密密码填回账户。前端传入的账户密码为空时表示「沿用已存密码」。
fn resolve_account(app: &tauri::AppHandle, account: &EmailAccount) -> Result<EmailAccount, String> {
    if !account.password.is_empty() {
        return Ok(account.clone());
    }
    let state = app.state::<AppState>();
    let stored = read_stored_accounts_encrypted(&state)?;
    match pick_stored_password(&stored, account) {
        StoredPassword::Found(enc) => {
            let mut resolved = account.clone();
            resolved.password = crate::dpapi::unprotect_secret(&enc);
            // N-3(P3)：存储密文解不出（DPAPI 失败 / 旧明文被 E-3 丢弃）时空
            // 口令并入「未配置密码」明确报错——原样放行会以空密码登录 IMAP，
            // 得到晦涩的服务器报错且无从排查。
            if resolved.password.is_empty() {
                return Err(format!(
                    "账户 {} 的已存密码无法解密（旧版本明文或异机恢复数据），请在设置中重新填写",
                    mask_email(&account.email)
                ));
            }
            Ok(resolved)
        }
        /* P1-11：端口变了就不复用旧口令。这不是「配置错误」而是安全边界：
        143 是明文 IMAP，993 是隐式 TLS——同一份口令在两者下泄露风险
        完全不同。文案要能指导用户（重输密码），且不得回显口令。 */
        StoredPassword::ParamsChanged => Err(format!(
            "账户 {} 的连接参数（服务器/端口）已变更，请重新输入密码",
            mask_email(&account.email)
        )),
        // P3（空密码静默登录）：新账户/键不匹配时原样放行空口令，IMAP 登录只会
        // 给出晦涩的服务器报错——明确指出未配置密码。
        StoredPassword::Missing => Err(format!(
            "账户 {} 未配置密码，请先在设置中填写",
            mask_email(&account.email)
        )),
    }
}

/// W-134 多账户：读取账户列表；旧版单账户键（email:account）自动迁移为
/// 单元素列表，读后不删旧键（保留回滚能力，保存时写新键）。
///
/// C-5：返回前一律把密码掩码为空串 —— DPAPI 解密后的明文绝不回传任何
/// webview（含 widget-* / quick-note），凭据仅在 fetch/mark/delete 时由后端
/// 按需解密。
/// C-19 + P1-03 + P1-11：账户元数据（邮箱/服务器/IMAP 配置）仍属敏感信息，
/// 闸门为 `Cap::Email`——只给设置窗与桌面小组件层（EmailWidget 在 widget-*）；
/// snip / taskbar-net / launcher / super-panel 都不可读。
/// P2-12：返回前按端口归一 `use_tls`（升级前存下的「143 + use_tls:true」
/// 账户在此被纠正为明文，避免升级后永远连不上）。
#[tauri::command]
pub async fn load_email_accounts(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<Vec<EmailAccount>> {
    crate::require_cap(&window, crate::Cap::Email)?;
    // 与 save_email_accounts 同理：不在主线程上锁库。
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let state = app.state::<AppState>();
        let db = lock_db(&state.db).map_err(|e| format!("数据库锁定失败: {e}"))?;
        let accounts = read_stored_accounts_from_db(&db)?;
        /* N-1：迁移触发条件 = 新键「行不存在」，而非「列表为空」——用户把
        账户清空保存后新键值为 "[]"（save 对空列表照写），按空列表触发会让
        每次加载都从旧键重新搬回密文，被显式删除的账户复活并自动拉信。
        首次迁移成功与用户主动清空之后，新键行始终存在，旧键路径不再
        进入（旧键本身保留，回滚能力不变）。 */
        let new_row_exists = db
            .query_row(
                "SELECT 1 FROM settings WHERE key = ?1",
                rusqlite::params![EMAIL_ACCOUNTS_KEY],
                |_| Ok(()),
            )
            .is_ok();
        if new_row_exists {
            let accounts = accounts
                .into_iter()
                .map(|mut a| {
                    a.password = String::new();
                    normalize_account_tls(a)
                })
                .collect();
            return Ok(accounts);
        }

        // 旧版迁移：单账户 → 单元素列表。R-2：此处只展示不落新键会让
        // resolve_account（只查 email:accounts）永远找不到旧密文，fetch/
        // mark/delete 全部报「未配置密码」——改为幂等搬运：把旧键里的
        // DPAPI 密文原样写入新键，旧键保留（回滚能力不变）。
        let old: Result<String, _> = db.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            rusqlite::params![EMAIL_ACCOUNT_KEY],
            |row| row.get(0),
        );
        match old {
            Ok(json) => {
                // P2-12：迁移落库前先按端口归一 use_tls，旧键里的
                // 「143 + use_tls:true」不会再被原样搬进新键。
                let mut account = normalize_account_tls(
                    serde_json::from_str(&json).map_err(|e| format!("旧账户迁移失败: {e}"))?,
                );
                let migrated = vec![account.clone()];
                let new_json =
                    serde_json::to_string(&migrated).map_err(|e| format!("序列化失败: {e}"))?;
                // C10：迁移落库同样走凭据写入口（不得回退到裸 SQL）。
                crate::repositories::SettingsRepo::put_credential(
                    &db,
                    EMAIL_ACCOUNTS_KEY,
                    &new_json,
                )
                .map_err(|e| format!("旧账户迁移落库失败: {e}"))?;
                account.password = String::new();
                Ok(vec![account])
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(Vec::new()),
            Err(e) => Err(format!("加载失败: {e}")),
        }
    })
    .await
}

/* ── R-7 ①：RFC 2047 解码族测试。这些函数解析完全不可信的邮件头（任意
服务器 / 任意转发链都可能塞进畸形 encoded-word），核心断言是「坏输入不
panic、兜底行为可预期」。样本中的 base64/QP 串优先用依赖库在测试内构造
（往返自验证），少量手写经典样本（=?utf-8?B?5L2g5aW9?=）双重锁定。 ── */
#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    // fake transport 的共享状态：`MailLink` 要求 `Send`，故用 `Arc<Mutex<..>>`
    // 而不是 `Rc<RefCell<..>>`（真实连接确实会跨 spawn_blocking 线程流动）。
    use std::sync::Arc;

    /// 测试内构造样本用：字节 → standard base64。
    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    /// 测试内构造样本用：字符串 → RFC 2047 Q 编码（=XX / `_` 空格）。
    fn q_encode(s: &str) -> String {
        s.bytes()
            .map(|b| match b {
                b' ' => "_".to_string(),
                b'=' | b'?' | b'_' => format!("={b:02X}"),
                0x21..=0x7e => (b as char).to_string(),
                _ => format!("={b:02X}"),
            })
            .collect()
    }

    #[test]
    fn decode_qp_bytes_table() {
        // (输入, 期望字节, 说明)
        let cases: Vec<(&str, Vec<u8>, &str)> = vec![
            ("Hello_World", b"Hello World".to_vec(), "Q 编码 `_` → 空格"),
            ("=E4=BD=A0", vec![0xE4, 0xBD, 0xA0], "=XX 大写十六进制"),
            ("=e4=bd=a0", vec![0xE4, 0xBD, 0xA0], "=xx 小写同样接受"),
            ("a=\r\nb", b"ab".to_vec(), "软换行 =\\r\\n 丢弃"),
            ("a=\nb", b"ab".to_vec(), "软换行 =\\n 丢弃"),
            ("=ZZ", b"=ZZ".to_vec(), "非法 = 序列原样保留（不 panic）"),
            ("=4", b"=4".to_vec(), "行尾孤立 =4 原样保留"),
            ("A?B_C", b"A?B C".to_vec(), "其余字符原样"),
        ];
        for (raw, want, why) in cases {
            assert_eq!(decode_qp_bytes(raw), want, "{why}: {raw:?}");
        }
    }

    #[test]
    fn decode_base64_lenient_variants() {
        // 标准字母表 + 内嵌空白剔除。
        assert_eq!(decode_base64_lenient("5L2g"), "你".as_bytes().to_vec());
        assert_eq!(
            decode_base64_lenient("5L2g\r\n5aW9"),
            "你好".as_bytes().to_vec()
        );
        // 坏 base64 → 空字节兜底（不 panic、不返回半截数据）。
        assert!(decode_base64_lenient("####").is_empty());
        assert!(decode_base64_lenient("").is_empty());
        // URL-safe 字母表（-/_）不属于 STANDARD 引擎 → 空兜底。
        assert!(decode_base64_lenient("-__-").is_empty());
    }

    #[test]
    fn decode_charset_known_labels_and_lossy_fallback() {
        let utf8 = "你好".as_bytes();
        assert_eq!(decode_charset(utf8, "utf-8"), "你好");
        // WHATWG label 别名（大小写 / 连字符变体）都应命中 encoding_rs。
        assert_eq!(decode_charset(utf8, "UTF8"), "你好");
        let (gbk, _, _) = encoding_rs::GBK.encode("你好");
        assert_eq!(decode_charset(gbk.as_ref(), "gbk"), "你好");
        assert_eq!(
            decode_charset(gbk.as_ref(), "gb2312"),
            "你好",
            "gb2312 是 gbk 的别名 label"
        );
        // 未知 charset：有损 UTF-8 兜底（出现替换符但不 panic）。
        let out = decode_charset(gbk.as_ref(), "x-no-such-charset");
        assert!(out.contains('\u{FFFD}'), "未知 charset 应有损兜底: {out:?}");
    }

    #[test]
    fn decode_encoded_word_valid_and_illegal() {
        assert_eq!(
            decode_encoded_word("=?utf-8?B?5L2g5aW9?="),
            Some("你好".to_string())
        );
        // 大小写编码字母都接受（RFC 2047 语义）。
        assert_eq!(
            decode_encoded_word("=?utf-8?b?5L2g5aW9?="),
            Some("你好".to_string())
        );
        assert_eq!(
            decode_encoded_word("=?utf-8?Q?=E4=BD=A0?="),
            Some("你".to_string())
        );
        // 非法输入一律 None（由上层决定兜底），绝不 panic。
        assert_eq!(decode_encoded_word("plain"), None, "无 =? 前缀");
        assert_eq!(decode_encoded_word("=?utf-8?B?abc"), None, "未闭合 ?=");
        assert_eq!(decode_encoded_word("=?utf-8?Z?abc?="), None, "未知编码字母");
        assert_eq!(decode_encoded_word("=??B?abc?="), None, "空 charset");
        assert_eq!(decode_encoded_word("=?B?abc?="), None, "缺 charset 段");
    }

    /// 整头解码主入口的表驱动覆盖：标准词 / 多段拼接空白消除 / 折叠长头 /
    /// 非法兜底 / GBK 真实样本。GBK 段在测试内用依赖库构造（自验证）。
    #[test]
    fn decode_rfc2047_table() {
        let gbk_nihao = b64(encoding_rs::GBK.encode("你好").0.as_ref());
        let gbk_ni = b64(encoding_rs::GBK.encode("你").0.as_ref());
        let gbk_zhangsan = b64(encoding_rs::GBK.encode("张三").0.as_ref());
        // (输入, 期望, 说明)
        let cases: Vec<(String, &str, &str)> = vec![
            // ① 标准 B/Q 编码词
            (
                "=?utf-8?B?5L2g5aW9?=".into(),
                "你好",
                "B 编码 UTF-8（经典手写样本）",
            ),
            (
                format!("=?gbk?B?{gbk_nihao}?="),
                "你好",
                "B 编码 GBK charset",
            ),
            (
                "=?utf-8?Q?Hello_World?=".into(),
                "Hello World",
                "Q 编码 `_` → 空格",
            ),
            (
                "=?utf-8?Q?=E4=BD=A0=E5=A5=BD?=".into(),
                "你好",
                "Q 编码 =XX 中文",
            ),
            (
                "=?utf-8?q?hello_world?=".into(),
                "hello world",
                "小写 q 同样生效",
            ),
            // ② 多段拼接：相邻 encoded-word 之间的空白按 RFC 2047 消除
            (
                "=?utf-8?B?5L2g?= =?utf-8?B?5aW9?=".into(),
                "你好",
                "相邻两段：中间空格消除",
            ),
            (
                "=?utf-8?B?5L2g?=\r\n =?utf-8?B?5aW9?=".into(),
                "你好",
                "折叠长头（CRLF+空格）unfolding 后仍消除",
            ),
            (
                "=?utf-8?B?5L2g?=\r\n\t=?utf-8?B?5aW9?=".into(),
                "你好",
                "折叠（CRLF+TAB）",
            ),
            (
                "Re: =?utf-8?B?5L2g?= =?utf-8?B?5aW9?=".into(),
                "Re: 你好",
                "普通文本前缀保留",
            ),
            (
                "=?utf-8?B?5L2g?= 与 =?utf-8?B?5aW9?=".into(),
                "你 与 好",
                "两段之间夹非空白文本 → 保留",
            ),
            (
                format!("=?gbk?B?{gbk_ni}?= =?utf-8?Q?=E5=A5=BD?="),
                "你好",
                "跨 charset / 跨 B-Q 编码的相邻拼接",
            ),
            // ③ 非法输入兜底（重点：不 panic，行为可预期）
            (
                "=?utf-8?B?!!!!?=".into(),
                "",
                "坏 base64 → lenient 空字节 → 空串",
            ),
            (
                "=?utf-8?B?5L2g".into(),
                "=?utf-8?B?5L2g",
                "未闭合 ?= → 原样保留",
            ),
            (
                "=?utf-8?X?5L2g?=".into(),
                "=?utf-8?X?5L2g?=",
                "未知编码字母 → 原样保留",
            ),
            ("=??B?5L2g?=".into(), "=??B?5L2g?=", "空 charset → 原样保留"),
            ("a=?x".into(), "a=?x", "裸 =? 疑似词 → 原样保留"),
            (
                "=?utf-8?B?5L2g?=尾缀".into(),
                "=?utf-8?B?5L2g?=尾缀",
                "无空白分隔的尾缀使整词不闭合 → 原样",
            ),
            (
                "=?x-nonexistent?B?5L2g5aW9?=".into(),
                "你好",
                "未知 charset → 有损 UTF-8 兜底（字节恰为合法 UTF-8）",
            ),
            // ⑤ 真实样本形态（发件人显示名 + 地址）
            (
                format!("=?gbk?B?{gbk_zhangsan}?= <zhangsan@example.com>"),
                "张三 <zhangsan@example.com>",
                "中文显示名 + 裸地址段保留",
            ),
            // 纯文本直通
            ("plain subject".into(), "plain subject", "无编码词直通"),
        ];
        for (raw, want, why) in cases {
            assert_eq!(decode_rfc2047(&raw), want, "{why}: {raw:?}");
        }
    }

    /// ⑤ 中文主题/发件人的真实样本往返：测试内编码 → decode_rfc2047 还原。
    #[test]
    fn decode_rfc2047_roundtrip_real_samples() {
        let samples = [
            "会议纪要：Q3 复盘",
            "【系统通知】服务器将于 00:00-06:00 维护",
            "关于《2026 年度预算方案（修订版）》的确认",
            "张三",
            "Re: 你好世界 Hello",
        ];
        for s in samples {
            let b = b64(s.as_bytes());
            assert_eq!(
                decode_rfc2047(&format!("=?utf-8?B?{b}?=")),
                s,
                "B 往返: {s}"
            );
            let q = q_encode(s);
            assert_eq!(
                decode_rfc2047(&format!("=?utf-8?Q?{q}?=")),
                s,
                "Q 往返: {s}"
            );
            // 长头按 RFC 2047 规范在**字符边界**对半切成两段相邻 encoded-word
            // （规范禁止把多字节字符切进两个词——词各自按 charset 独立解码，
            // 切坏边界只能有损兜底），unfolding 后拼回原文。
            let chars: Vec<char> = s.chars().collect();
            let mid = chars.len() / 2;
            let (l, r) = (
                chars[..mid].iter().collect::<String>(),
                chars[mid..].iter().collect::<String>(),
            );
            let folded = format!(
                "=?utf-8?B?{}?= =?utf-8?B?{}?=",
                b64(l.as_bytes()),
                b64(r.as_bytes())
            );
            assert_eq!(decode_rfc2047(&folded), s, "折叠两段往返: {s}");
        }
    }

    /// 头参数解析：`Key: value; a="b"; c=d` 形式，键大小写不敏感。
    #[test]
    fn mime_param_extracts_quoted_and_bare() {
        assert_eq!(
            mime_param("text/plain; charset=\"gbk\"", "charset"),
            Some("gbk".to_string())
        );
        assert_eq!(
            mime_param("multipart/mixed; boundary=abc123", "boundary"),
            Some("abc123".to_string())
        );
        assert_eq!(
            mime_param("text/html; CHARSET=utf-8", "charset"),
            Some("utf-8".to_string()),
            "键大小写不敏感"
        );
        assert_eq!(mime_param("text/plain", "charset"), None, "无参数");
        assert_eq!(
            mime_param("text/plain; name=x", "charset"),
            None,
            "键不存在"
        );
    }

    /// 预览用 HTML 剥离：标签、常见实体、空白压缩。
    #[test]
    fn strip_html_strips_tags_and_entities() {
        assert_eq!(strip_html("<p>Hello <b>World</b></p>"), "Hello World");
        assert_eq!(strip_html("&lt;a&amp;b&gt;"), "<a&b>");
        // 实体替换后无真实空格可压：`&nbsp;` 已是空格，`—` `…` 直接相邻。
        assert_eq!(strip_html("a&nbsp;&mdash;&hellip;b"), "a —…b");
        assert_eq!(strip_html("a\n\n  b\tc"), "a b c");
        assert_eq!(strip_html("<"), "", "未闭合标签不 panic");
    }

    /// 单 part 正文两级解码（CTE → charset）；HTML part 再剥标签。
    #[test]
    fn decode_part_body_cte_then_charset() {
        // QP + GBK：=C4=E3=BA=C3 → GBK 字节 → 你好
        let headers = vec![
            (
                "Content-Transfer-Encoding".to_string(),
                "quoted-printable".to_string(),
            ),
            (
                "Content-Type".to_string(),
                "text/plain; charset=gbk".to_string(),
            ),
        ];
        assert_eq!(decode_part_body(b"=C4=E3=BA=C3", &headers), "你好");
        // base64 + UTF-8 + HTML：解传输编码后剥标签
        let headers = vec![
            (
                "Content-Transfer-Encoding".to_string(),
                "base64".to_string(),
            ),
            (
                "Content-Type".to_string(),
                "text/html; charset=utf-8".to_string(),
            ),
        ];
        let body = b64("<p>你好</p>".as_bytes());
        assert_eq!(decode_part_body(body.as_bytes(), &headers), "你好");
        // 无 CTE 头：按原文 + 默认 utf-8
        let headers = vec![];
        assert_eq!(decode_part_body("原文".as_bytes(), &headers), "原文");
    }

    /// 正文预览：multipart 优先 text/plain 叶子（html 只做退路）、裸正文直通、
    /// 非空行取前 3 行。
    #[test]
    fn decode_body_preview_prefers_plain_part() {
        let raw = concat!(
            "Content-Type: multipart/alternative; boundary=\"XYZ\"\r\n",
            "\r\n",
            "--XYZ\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "\r\n",
            "第一行\r\n",
            "第二行\r\n",
            "第三行\r\n",
            "--XYZ\r\n",
            "Content-Type: text/html; charset=utf-8\r\n",
            "\r\n",
            "<p>HTML 分支</p>\r\n",
            "--XYZ--\r\n",
        );
        assert_eq!(decode_body_preview(raw.as_bytes()), "第一行 第二行 第三行");

        // 裸正文（无头块）直通，行数裁剪。
        assert_eq!(decode_body_preview("裸正文".as_bytes()), "裸正文");
        let five_lines = "1\n2\n3\n4\n5";
        assert_eq!(
            decode_body_preview(five_lines.as_bytes()),
            "1 2 3",
            "只取前 3 个非空行"
        );
    }

    /// P1-06（R4-01）：预览只认 `BODY[TEXT]` 这条读取通道。
    ///
    /// 依赖侧事实（registry 源码 `imap-3.0.0-alpha.15/src/types/fetch.rs`）：
    /// `Fetch::body()` 只匹配 `section: None`，`Fetch::text()` 才匹配
    /// `Some(SectionPath::Full(MessageSection::Text))`，而
    /// `BODY.PEEK[TEXT]<0.200>` 必被解析成后者。`Fetch` 的 `fetch/flags` 字段是
    /// `pub(crate)`，测试里无法构造，故这里钉住「拿到字节 → 预览」这一段，
    /// 上游访问器由下面的接线用例硬性约束。
    #[test]
    fn preview_from_text_requires_body_text_channel() {
        assert_eq!(
            preview_from_text(None),
            "(无预览)",
            "配错访问器（`body()` 对 [TEXT] 恒 None）就是这个结果"
        );
        assert_eq!(preview_from_text(Some("裸正文".as_bytes())), "裸正文");
        let multipart = concat!(
            "Content-Type: multipart/alternative; boundary=\"XYZ\"\r\n",
            "\r\n",
            "--XYZ\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "\r\n",
            "第一行\r\n",
            "--XYZ--\r\n",
        );
        assert_eq!(
            preview_from_text(Some(multipart.as_bytes())),
            "第一行",
            "multipart 预览也要走同一通道"
        );
    }

    /// P1-06 接线用例：transport 层取预览的调用点必须是 `Fetch::text()`，
    /// 会话层只从 seam 的 `text` 字段取。请求侧是 `BODY.PEEK[TEXT]`，读取侧
    /// 改回 `.body()` 就等于预览恒空——单测层拦不住这种「两边不配对」，故直接
    /// 对源码做断言（`include_str!` 取本文件；匹配串在运行时拼装，避免本测试
    /// 自身的源码把断言喂成恒真）。
    #[test]
    fn fetch_call_site_uses_text_accessor() {
        let src = include_str!("email.rs");
        // 重构后读取点搬进 `raw_from_fetch`（transport 翻译层），预览点搬进
        // `to_message`（会话层纯函数）：两段接线都必须保持 [TEXT] 语义。
        let read = ["text: fetch", ".text()"].concat();
        let preview = ["preview_from_text(raw", ".text.as_deref())"].concat();
        let body_call = ["fetch", ".body()"].concat();
        let request = ["BODY.PEEK[TEXT]", "<0.200>"].concat();
        assert!(src.contains(&read), "预览必须从 Fetch::text() 取");
        assert!(
            src.contains(&preview),
            "会话层的预览输入必须来自 seam 的 text 字段"
        );
        assert!(!src.contains(&body_call), "旧的 body() 读取形态不得回归");
        assert!(
            src.contains(&request),
            "请求侧仍是带 section/partial 的 BODY.PEEK[TEXT]，两边必须同为 [TEXT] 语义"
        );
    }

    /// R4-14：CRLF 头块的正文起点按**原始行**字节累计。旧实现每行少算 1 字节，
    /// 正文起点提前 (N+1) 字节：4 个头部时切片混入最后一个头部的尾字符，
    /// base64 part 整段错位（该缺陷此前被 `body()` 恒 None 掩蔽）。
    #[test]
    fn decode_body_preview_crlf_header_offset_exact() {
        let body = b64("多头部正文".as_bytes());
        let raw = format!(
            concat!(
                "Content-Type: text/plain; charset=utf-8\r\n",
                "Content-Transfer-Encoding: base64\r\n",
                "Content-Disposition: inline\r\n",
                "MIME-Version: 1.0\r\n",
                "\r\n",
                "{}\r\n",
            ),
            body
        );
        assert_eq!(
            decode_body_preview(raw.as_bytes()),
            "多头部正文",
            "头部越多越会暴露偏移错（此前混入末个头部尾字符导致 base64 乱码）"
        );
    }

    /// C-4：UID 必须是单个非空 32 位整数，拒绝 sequence-set 注入。
    #[test]
    fn parse_uid_rejects_injection() {
        assert_eq!(parse_uid("1234"), Ok(1234));
        for bad in ["", "1:*", "1,2", "abc", "-1", "4294967296"] {
            assert!(parse_uid(bad).is_err(), "{bad:?} 应被拒绝");
        }
    }

    /// P3-3（第三轮审查修复）：server host 的 IPv6 提取——裸 IPv6（无方括号、
    /// 多冒号）整串作 host 进 probe；`host:port` / 方括号形态不受影响。
    #[test]
    fn email_server_guard_bare_ipv6_is_whole_host() {
        let acc = |server: &str| EmailAccount {
            server: server.into(),
            port: 993,
            email: "a@b.c".into(),
            password: String::new(),
            use_tls: true,
        };
        // 公网目标照常放行：域名 / 域名+端口 / 方括号 IPv6 / 裸 IPv6。
        assert!(reject_private_email_server(&acc("imap.example.com")).is_ok());
        assert!(reject_private_email_server(&acc("imap.example.com:993")).is_ok());
        assert!(
            reject_private_email_server(&acc("[2001:4860:4860::8888]")).is_ok(),
            "方括号公网 IPv6 应放行"
        );
        assert!(
            reject_private_email_server(&acc("2001:4860:4860::8888")).is_ok(),
            "裸公网 IPv6 应放行（整串作 host 重包方括号）"
        );
        // 内网目标一律拒绝——P3-3 修复点：裸 IPv6 此前被 split(':') 截成
        // 首段（如 "fe80"），按数字 IP 误判公网放行。
        for bad in [
            "::1",
            "fe80::1",
            "fd00::1",
            "fc00::1",
            "127.0.0.1",
            "192.168.1.2:993",
            "10.0.0.5",
            "localhost",
        ] {
            assert!(
                reject_private_email_server(&acc(bad)).is_err(),
                "应拒绝内网目标：{bad}"
            );
        }
    }

    /// RM-03 / P2-12：端口白名单——993 / 143 与同族的 1993 / 1430 放行，
    /// 其余端口仍拒绝（防受信窗被注入后借连接错误差异探测本机/内网端口）。
    #[test]
    fn email_guard_restricts_port_to_imap_whitelist() {
        let acc = |port: u16| EmailAccount {
            server: "imap.example.com".into(),
            port,
            email: "a@b.c".into(),
            password: String::new(),
            use_tls: true,
        };
        for ok in [993u16, 143, 1993, 1430] {
            assert!(imap_port_allowed(ok), "{ok} 应在白名单内");
            assert!(
                reject_private_email_server(&acc(ok)).is_ok(),
                "端口 {ok} 应被放行"
            );
        }
        for bad in [0u16, 25, 445, 6379, 8080, 65535] {
            assert!(!imap_port_allowed(bad), "{bad} 不应在白名单内");
            assert!(
                reject_private_email_server(&acc(bad)).is_err(),
                "端口 {bad} 应被拒绝"
            );
        }
    }

    /// P2-12：加密方式由端口唯一推导——993 / 1993 隐式 TLS，143 / 1430 明文；
    /// 存量账户的 `use_tls` 在归一后被端口值覆盖（「143 + use_tls:true」不再
    /// 走 TLS 握手，升级后能连上）。
    #[test]
    fn port_implies_tls_and_normalizes_stored_account() {
        assert!(port_implies_tls(993));
        assert!(port_implies_tls(1993));
        assert!(!port_implies_tls(143));
        assert!(!port_implies_tls(1430));
        let acc = |port: u16, use_tls: bool| EmailAccount {
            server: "imap.example.com".into(),
            port,
            email: "a@b.c".into(),
            password: String::new(),
            use_tls,
        };
        // 升级前的存量组合：143 + TLS 被纠正为明文。
        assert!(!normalize_account_tls(acc(143, true)).use_tls);
        assert!(!normalize_account_tls(acc(1430, true)).use_tls);
        // 反向误配（993 + 明文）同样被纠正为 TLS。
        assert!(normalize_account_tls(acc(993, false)).use_tls);
        assert!(normalize_account_tls(acc(1993, false)).use_tls);
        // 已经一致的不改动其他字段。
        let same = normalize_account_tls(acc(993, true));
        assert!(same.use_tls);
        assert_eq!(same.port, 993);
        assert_eq!(same.email, "a@b.c");
    }

    /// RM-03：解析 / 建连共用的 host 提取——`:port` 剥掉，IPv6 两种写法都对。
    #[test]
    fn email_server_host_strips_port_and_keeps_ipv6() {
        assert_eq!(email_server_host("imap.example.com"), "imap.example.com");
        assert_eq!(
            email_server_host("imap.example.com:993"),
            "imap.example.com"
        );
        assert_eq!(email_server_host(" imap.example.com "), "imap.example.com");
        assert_eq!(email_server_host("[2001:db8::1]:993"), "2001:db8::1");
        assert_eq!(email_server_host("[2001:db8::1]"), "2001:db8::1");
        assert_eq!(email_server_host("2001:db8::1"), "2001:db8::1");
        assert_eq!(email_server_host(""), "");
    }

    /// RM-03：守卫只判字面量——「域名解析到回环 / 内网」必须在建连前的解析
    /// 阶段被拒（`resolve_public_socket_addrs` 逐个结果过 is_private_v4/v6，
    /// 并用同一份结果建连）。这里不依赖外网 DNS：解析本身失败同样是 Err。
    #[test]
    fn resolving_email_server_to_loopback_is_rejected() {
        for host in ["127.0.0.1", "localhost", "[::1]"] {
            assert!(
                crate::system_integration::resolve_public_socket_addrs(host, 993).is_err(),
                "{host} 解析到回环必须拒绝"
            );
        }
    }

    /// RM-12：缓存窗口固定 SNAPSHOT_CAP 条、**独立于单次 limit**。此前缓存窗口
    /// 由首个调用者决定（小组件 5 条 → 设置页 20 条只能看到 5 条旧 UID）。
    #[test]
    fn uid_windows_keep_cache_window_independent_of_limit() {
        let ids: Vec<u32> = (1..=120).collect();
        let (ret5, cache5) = uid_windows(&ids, Some(5));
        assert_eq!(ret5, vec![116, 117, 118, 119, 120]);
        assert_eq!(cache5.len(), SNAPSHOT_CAP, "缓存窗口恒为上限条数");
        assert_eq!(cache5.last().copied(), Some(120));
        // 下一个调用者（大 limit）看得到更早的 UID；缓存窗口大小不变。
        let (ret20, cache20) = uid_windows(&ids, Some(20));
        assert_eq!(ret20.len(), 20);
        assert_eq!(ret20.first().copied(), Some(101));
        assert_eq!(cache20, cache5, "缓存窗口与本次 limit 无关");
        // 默认 20；越界值钳到 5–50。
        assert_eq!(uid_windows(&ids, None).0.len(), 20);
        assert_eq!(uid_windows(&ids, Some(1)).0.len(), 5);
        assert_eq!(uid_windows(&ids, Some(9999)).0.len(), 50);
        // 小邮箱 / 空邮箱：窗口 = 全部，不 panic。
        assert_eq!(uid_windows(&[7, 9], Some(20)).0, vec![7, 9]);
        assert_eq!(uid_windows(&[7, 9], Some(20)).1, vec![7, 9]);
        assert!(uid_windows(&[], Some(20)).0.is_empty());
        assert!(uid_windows(&[], None).1.is_empty());
    }

    /* ── P3-04：IMAP 会话缓存的可单测部分（key 摘要 / TTL / 截止时间均为纯
    函数；网络路径不 mock）。 ── */

    fn acct(server: &str, port: u16, email: &str, password: &str) -> EmailAccount {
        EmailAccount {
            server: server.into(),
            port,
            email: email.into(),
            password: password.into(),
            use_tls: true,
        }
    }

    /// 缓存 key = server/port/email/password 的 SHA-256 摘要：同账户稳定
    /// （否则缓存永不命中）、任一字段变化即换 key（改口令后旧会话必须失效）、
    /// 输出为 64 位 hex 且**不含明文口令**（日志纪律）。
    #[test]
    fn session_key_digest_is_stable_secret_free_and_field_sensitive() {
        let a = acct("imap.example.com", 993, "a@b.c", "s3cret");
        let k = session_key_digest(&a);
        assert_eq!(k, session_key_digest(&a), "同账户摘要必须稳定");
        assert_eq!(k.len(), 64, "SHA-256 hex 固定 64 字符");
        assert!(k.chars().all(|c| c.is_ascii_hexdigit()));
        assert!(!k.contains("s3cret"), "摘要不得含明文口令");
        // 任一字段变化 → 换 key（旧会话作废）。
        assert_ne!(
            k,
            session_key_digest(&acct("imap.example.com", 993, "a@b.c", "other"))
        );
        assert_ne!(
            k,
            session_key_digest(&acct("imap2.example.com", 993, "a@b.c", "s3cret"))
        );
        assert_ne!(
            k,
            session_key_digest(&acct("imap.example.com", 143, "a@b.c", "s3cret"))
        );
        assert_ne!(
            k,
            session_key_digest(&acct("imap.example.com", 993, "x@b.c", "s3cret"))
        );
        // 字段边界歧义：长度前缀式拼接不得让 ("a@b.c", "x|y") 与
        // ("a@b.c|x", "y") 撞出同一 key。
        assert_ne!(
            session_key_digest(&acct("imap.example.com", 993, "a@b.c", "x|y")),
            session_key_digest(&acct("imap.example.com", 993, "a@b.c|x", "y")),
            "跨字段拼接歧义必须被长度前缀消掉"
        );
    }

    /// TTL 判定：距**首次建立** ≥ 30s 即过期（复用时沿用原 opened_at，总寿命
    /// 有界）；单调 Instant 口径不受墙钟回拨影响。
    #[test]
    fn session_ttl_expiry_is_monotonic() {
        let now = Instant::now();
        assert!(!session_expired(now, now, SESSION_TTL), "刚建立 = 可复用");
        assert!(!session_expired(now - (SESSION_TTL / 2), now, SESSION_TTL));
        assert!(
            session_expired(now - SESSION_TTL, now, SESSION_TTL),
            "恰到期即失效（远端可能已断开，宁可重建）"
        );
        assert!(session_expired(now - SESSION_TTL * 10, now, SESSION_TTL));
    }

    /* ── P1-11：凭据匹配键必须覆盖「连接安全参数」（端口）── */

    /// 端口是键的一部分：同一邮箱同一服务器、端口不同 → 拒绝复用旧口令。
    /// 这正是原缺陷——TLS 由 port 推导，改 port 等于改安全语义却仍复用口令。
    #[test]
    fn p1_11_stored_password_is_bound_to_port() {
        let stored = vec![acct("imap.example.com", 993, "a@b.c", "enc-tls")];
        // 一致：复用。
        assert_eq!(
            pick_stored_password(&stored, &acct("imap.example.com", 993, "a@b.c", "")),
            StoredPassword::Found("enc-tls".into())
        );
        // 改端口（993 → 143 明文）：不得复用，且要能与「没有该账户」区分开，
        // 否则用户只会看到「未配置密码」而不知道是自己改了连接参数。
        assert_eq!(
            pick_stored_password(&stored, &acct("imap.example.com", 143, "a@b.c", "")),
            StoredPassword::ParamsChanged
        );
        // 换服务器：同样算连接参数变更（同一邮箱、不同主机）。
        assert_eq!(
            pick_stored_password(&stored, &acct("imap.other.com", 993, "a@b.c", "")),
            StoredPassword::ParamsChanged
        );
        // 完全未知的账户。
        assert_eq!(
            pick_stored_password(&stored, &acct("imap.example.com", 993, "x@b.c", "")),
            StoredPassword::Missing
        );
    }

    /// 服务器名 trim + 小写归一：存储侧大小写/空格漂移不能让合法账户突然要重输
    /// 密码；邮箱本身保持原样（IMAP 用户名可能区分大小写）。
    #[test]
    fn p1_11_account_key_normalizes_server_not_email() {
        assert_eq!(
            account_key(&acct("  IMAP.Example.COM ", 993, "A@B.c", "")),
            ("A@B.c".to_string(), "imap.example.com".to_string(), 993u16)
        );
        let stored = vec![acct("IMAP.Example.com", 993, "a@b.c", "enc")];
        assert_eq!(
            pick_stored_password(&stored, &acct(" imap.example.COM", 993, "a@b.c", "")),
            StoredPassword::Found("enc".into()),
            "大小写/空格差异不应导致凭据失配"
        );
    }

    /// P1-11 配套收窄：四条邮件命令的能力档是 `Cap::Email`（settings +
    /// widget-*）。launcher / super-panel 此前经 `Cap::Ui` 顺带拿到「用已存口令
    /// 拉信、删信」的能力，它们都不是邮件宿主。
    #[test]
    fn p1_11_email_cap_excludes_non_mail_hosts() {
        for label in ["settings", "widget-0", "widget-top-2"] {
            assert!(crate::Cap::Email.allows(label), "{label} 应持有邮件面");
        }
        for label in [
            "launcher",
            "super-panel",
            "snip",
            "taskbar-net",
            "quick-note",
            "web-preview",
            "",
        ] {
            assert!(
                !crate::Cap::Email.allows(label),
                "{label} 不得持有邮件面（P1-11 收窄）"
            );
        }
    }

    /// fetch 整体截止时间判定：到点即超时（调用方回中文错误并丢弃会话）。
    #[test]
    fn fetch_deadline_check() {
        let now = Instant::now();
        let deadline = now + FETCH_DEADLINE;
        assert!(!deadline_exceeded(now, deadline), "预算内照常");
        assert!(deadline_exceeded(deadline, deadline), "恰到期算超时");
        assert!(deadline_exceeded(
            deadline + Duration::from_secs(1),
            deadline
        ));
    }

    /* ── 架构评审第 10 项：MailSession 适配器的 fake transport 覆盖 ──

    旧实现里「会话何时复用 / 何时过期重建 / 失败后怎么处理」只写在
    `with_cached_session` 的散文注释里，唯一的验证方式是连一台真 IMAP 服务器；
    187 行的 fetch 主体（增量 SEARCH / 尾窗 / 解码兜底）同样零覆盖。

    下面用 `FakeNet`（记录连接数与动作流水）+ `FakeLink`（脚本化成功/失败）
    把这三条规则与 fetch 主体钉成断言：规则一旦被改坏，这里立刻红。 ── */

    /// 假 transport 的共享状态（`Arc<Mutex>` 而非 `Rc`：`MailLink` 要求
    /// `Send`——真实连接会跨 spawn_blocking 线程流动）。
    #[derive(Default)]
    struct FakeNet {
        /// 已建立的连接数（每次 connect +1）——「复用」就是它不涨。
        connects: usize,
        /// 动作流水：`connect#1` / `select#1` / `search#1:ALL` /
        /// `store#1:7:\Seen`。`#n` 是连接编号，据此断言「同一连接」。
        ops: Vec<String>,
        /// 下一次 `store` 失败一次（模拟服务器 / 网络错误）。
        fail_store: bool,
        /// SEARCH 返回的 UID 集合（故意可以乱序）。
        search_uids: Vec<u32>,
        /// FETCH 返回的原始摘要。
        fetch_msgs: Vec<RawMessage>,
        /// SELECT 返回的 UIDVALIDITY（None = 服务器不回）。
        uid_validity: Option<u32>,
    }

    struct FakeConnector {
        net: Arc<Mutex<FakeNet>>,
    }

    impl MailConnector for FakeConnector {
        fn connect(&self, _account: &EmailAccount) -> OpenedLink {
            let shared = Arc::clone(&self.net);
            let mut net = shared.lock().unwrap();
            net.connects += 1;
            let id = net.connects;
            net.ops.push(format!("connect#{id}"));
            let uid_validity = net.uid_validity;
            drop(net);
            Ok((Box::new(FakeLink { id, net: shared }), uid_validity))
        }
    }

    struct FakeLink {
        id: usize,
        net: Arc<Mutex<FakeNet>>,
    }

    impl MailLink for FakeLink {
        fn select_inbox(&mut self) -> Result<Option<u32>, LinkError> {
            let mut net = self.net.lock().unwrap();
            net.ops.push(format!("select#{}", self.id));
            Ok(net.uid_validity)
        }

        fn search(&mut self, query: &str) -> Result<Vec<u32>, LinkError> {
            let mut net = self.net.lock().unwrap();
            net.ops.push(format!("search#{}:{query}", self.id));
            Ok(net.search_uids.clone())
        }

        fn fetch(&mut self, uid_set: &str) -> Result<Vec<RawMessage>, LinkError> {
            let mut net = self.net.lock().unwrap();
            net.ops.push(format!("fetch#{}:{uid_set}", self.id));
            Ok(net.fetch_msgs.clone())
        }

        fn store(&mut self, uid: &str, flags: &str) -> Result<(), LinkError> {
            let mut net = self.net.lock().unwrap();
            net.ops.push(format!("store#{}:{uid}:{flags}", self.id));
            if net.fail_store {
                net.fail_store = false;
                return Err(LinkError("模拟 STORE 失败".into()));
            }
            Ok(())
        }

        fn expunge(&mut self, uid: &str) -> Result<(), LinkError> {
            let mut net = self.net.lock().unwrap();
            net.ops.push(format!("expunge#{}:{uid}", self.id));
            Ok(())
        }
    }

    /// 构造一条原始摘要（`text` 模拟 `BODY.PEEK[TEXT]<0.200>` 的返回）。
    fn raw_msg(
        uid: u32,
        subject: &str,
        mailbox: &str,
        text: &str,
        seen: bool,
        deleted: bool,
    ) -> RawMessage {
        RawMessage {
            uid: Some(uid),
            envelope: Some(RawEnvelope {
                from: Some(RawAddress {
                    name: None,
                    mailbox: Some(mailbox.as_bytes().to_vec()),
                }),
                subject: Some(subject.as_bytes().to_vec()),
                date: Some(b"Mon, 5 Jan 2026 09:00:00 +0800".to_vec()),
            }),
            seen,
            deleted,
            text: Some(text.as_bytes().to_vec()),
        }
    }

    /// 复用：TTL 内连续操作命中同一条连接（不重连），且每次复用前都重新
    /// SELECT INBOX——选中态会随远端变更失效，不重选就拿不到当前 UIDVALIDITY。
    #[test]
    fn mail_session_reuses_one_connection_for_consecutive_ops() {
        let account = acct("imap.test.invalid", 993, "reuse@test.invalid", "pw");
        let net = Arc::new(Mutex::new(FakeNet::default()));
        let connector = FakeConnector {
            net: Arc::clone(&net),
        };
        let store = MailStore::new(SESSION_TTL);
        let session = MailSession::new(&account, &connector, &store);

        session.mark_seen(7).unwrap();
        session.delete(9).unwrap();
        session.mark_seen(11).unwrap();

        let net = net.lock().unwrap();
        assert_eq!(net.connects, 1, "TTL 内三次操作必须复用同一条连接");
        assert_eq!(
            net.ops,
            vec![
                // 首次建连时 open_session 内部已 SELECT 过 INBOX，故此处不重选。
                "connect#1",
                "store#1:7:\\Seen",
                "select#1",
                "store#1:9:\\Deleted",
                "expunge#1:9",
                "select#1",
                "store#1:11:\\Seen",
            ],
            "动作必须全部落在连接 #1 上"
        );
    }

    /// 过期重建：TTL 归零等价于「距首次建立 ≥ TTL」（远端多半已单方面断开），
    /// 下一次操作必须新建连接，旧连接上不再有任何动作。
    #[test]
    fn mail_session_rebuilds_after_ttl() {
        let account = acct("imap.test.invalid", 993, "ttl@test.invalid", "pw");
        let net = Arc::new(Mutex::new(FakeNet::default()));
        let connector = FakeConnector {
            net: Arc::clone(&net),
        };
        let store = MailStore::new(Duration::ZERO);
        let session = MailSession::new(&account, &connector, &store);

        session.mark_seen(1).unwrap();
        session.mark_seen(2).unwrap();

        let net = net.lock().unwrap();
        assert_eq!(net.connects, 2, "过期会话必须重建而不是继续用");
        assert_eq!(
            net.ops,
            vec![
                "connect#1",
                "store#1:1:\\Seen",
                "connect#2",
                "store#2:2:\\Seen",
            ],
            "过期连接不得再收到任何动作"
        );
    }

    /// 失败丢弃：操作失败时会话被丢弃（不放回缓存），下一次操作必须重建连接；
    /// 失败的那次**不自动重试**——半开连接上重试只会再赔一次 IO_TIMEOUT。
    #[test]
    fn mail_session_discards_session_after_failed_op() {
        let account = acct("imap.test.invalid", 993, "discard@test.invalid", "pw");
        let net = Arc::new(Mutex::new(FakeNet::default()));
        let connector = FakeConnector {
            net: Arc::clone(&net),
        };
        let store = MailStore::new(SESSION_TTL);
        let session = MailSession::new(&account, &connector, &store);

        net.lock().unwrap().fail_store = true;
        let err = session.mark_seen(5).unwrap_err();
        assert_eq!(err, "标记已读失败: 模拟 STORE 失败", "错误文案形状不变");
        assert_eq!(
            net.lock().unwrap().connects,
            1,
            "失败当场不重试（不新建连接）"
        );

        session.mark_seen(5).expect("下一次操作重建连接后应当成功");

        let net = net.lock().unwrap();
        assert_eq!(net.connects, 2, "失败的会话被丢弃，下一次必须重连");
        assert_eq!(
            net.ops,
            vec![
                "connect#1",
                "store#1:5:\\Seen", // 失败
                "connect#2",
                "store#2:5:\\Seen", // 下一次才成功
            ],
            "失败的那次不重试：旧连接上只出现一次 store"
        );
    }

    /// fetch 主体（原 187 行闭包里零覆盖的部分）：encoded-word 解码、CTE+charset
    /// 解码成预览、兜底文案、跳过 `\Deleted` 与无 ENVELOPE 的结果、按 limit 取尾窗。
    #[test]
    fn mail_session_fetch_decodes_and_filters() {
        let account = acct("imap.test.invalid", 993, "fetchbody@test.invalid", "pw");
        let net = Arc::new(Mutex::new(FakeNet::default()));
        let connector = FakeConnector {
            net: Arc::clone(&net),
        };
        let store = MailStore::new(SESSION_TTL);
        let session = MailSession::new(&account, &connector, &store);
        {
            let mut net = net.lock().unwrap();
            // 乱序 SEARCH 结果：会话层负责排序后取尾窗。
            net.search_uids = vec![5, 3, 2, 1, 4];
            net.fetch_msgs = vec![
                // 1：encoded-word 主题 + base64 text/plain 中文正文（未读）。
                raw_msg(
                    1,
                    "=?utf-8?B?5L2g5aW9?=",
                    "a@example.com",
                    &format!(
                        "Content-Type: text/plain; charset=utf-8\r\n\
                         Content-Transfer-Encoding: base64\r\n\r\n{}",
                        b64("第一行\n第二行".as_bytes())
                    ),
                    false,
                    false,
                ),
                // 2：已被其它客户端打上 \Deleted——列表必须视同已删除。
                raw_msg(2, "gone", "b@example.com", "", true, true),
                // 3：显示名 encoded-word + HTML 正文 + 无日期（已读）。
                RawMessage {
                    uid: Some(3),
                    envelope: Some(RawEnvelope {
                        from: Some(RawAddress {
                            name: Some(b"=?utf-8?Q?Alice?=".to_vec()),
                            mailbox: Some(b"c@example.com".to_vec()),
                        }),
                        subject: Some(Vec::new()),
                        date: None,
                    }),
                    seen: true,
                    deleted: false,
                    text: Some(
                        b"Content-Type: text/html; charset=utf-8\r\n\r\n<p>hi <b>there</b></p>"
                            .to_vec(),
                    ),
                },
                // 4：服务器没回 ENVELOPE——直接跳过。
                RawMessage {
                    uid: Some(4),
                    envelope: None,
                    seen: false,
                    deleted: false,
                    text: None,
                },
                // 5：无 From / 空日期 / 无正文——三项兜底文案。
                RawMessage {
                    uid: Some(5),
                    envelope: Some(RawEnvelope {
                        from: None,
                        subject: Some(Vec::new()),
                        date: Some(Vec::new()),
                    }),
                    seen: true,
                    deleted: false,
                    text: None,
                },
            ];
        }

        let msgs = session.fetch(Some(5)).expect("拉取应成功");

        let net = net.lock().unwrap();
        assert_eq!(
            net.ops[..2],
            ["connect#1".to_string(), "search#1:ALL".to_string()],
            "首轮无快照 → 全量 SEARCH；FETCH 用精确 UID 列表"
        );
        assert_eq!(net.ops[2], "fetch#1:1,2,3,4,5", "{:?}", net.ops);
        drop(net);

        assert_eq!(msgs.len(), 3, "\\Deleted 与无 ENVELOPE 的结果必须被跳过");
        assert_eq!(msgs[0].id, "1");
        assert_eq!(msgs[0].subject, "你好", "RFC 2047 encoded-word 必须解码");
        assert_eq!(msgs[0].from, "a@example.com");
        assert_eq!(
            msgs[0].preview, "第一行 第二行",
            "预览要过 CTE + charset 解码，只留前几行"
        );
        assert!(msgs[0].unread);
        assert_eq!(msgs[0].date, "Mon, 5 Jan 2026 09:00:00 +0800");

        assert_eq!(msgs[1].id, "3");
        assert_eq!(msgs[1].subject, "(无主题)");
        assert_eq!(msgs[1].from, "Alice", "From 显示名同样要解 encoded-word");
        assert_eq!(msgs[1].preview, "hi there", "HTML 预览剥标签后压空白");
        assert_eq!(msgs[1].date, "未知日期");
        assert!(!msgs[1].unread, "已读邮件 unread=false");

        assert_eq!(msgs[2].id, "5");
        assert_eq!(msgs[2].from, "未知");
        assert_eq!(msgs[2].preview, "(无预览)");
        assert_eq!(msgs[2].date, "未知日期");
    }

    /// 增量 SEARCH 与快照失效：第二轮只查 `UID <last+1>:*` 并与缓存窗口合并
    /// （不重传全量 UID 列表）；UIDVALIDITY 变化则丢弃缓存回到全量 `ALL`。
    /// 三次 fetch 全部复用同一条连接。
    #[test]
    fn mail_session_fetch_is_incremental_and_resets_on_uidvalidity_change() {
        let account = acct("imap.test.invalid", 993, "incremental@test.invalid", "pw");
        let net = Arc::new(Mutex::new(FakeNet::default()));
        let connector = FakeConnector {
            net: Arc::clone(&net),
        };
        let store = MailStore::new(SESSION_TTL);
        let session = MailSession::new(&account, &connector, &store);

        // 首轮：空快照 → 全量 SEARCH，UID 1..3。
        {
            let mut net = net.lock().unwrap();
            net.uid_validity = Some(7);
            net.search_uids = vec![1, 2, 3];
            net.fetch_msgs = (1..=3)
                .map(|u| raw_msg(u, "s", "m@example.com", "", false, false))
                .collect();
        }
        assert_eq!(session.fetch(Some(5)).unwrap().len(), 3);

        // 第二轮：服务器只多出 UID 4——增量 SEARCH 起点应为 `UID 4:*`。
        {
            let mut net = net.lock().unwrap();
            net.search_uids = vec![4];
            net.fetch_msgs = (1..=4)
                .map(|u| raw_msg(u, "s", "m@example.com", "", false, false))
                .collect();
        }
        let second = session.fetch(Some(5)).unwrap();
        assert_eq!(
            second.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["1", "2", "3", "4"],
            "缓存窗口 + 增量合并后按 UID 升序，仍取尾窗"
        );
        {
            let net = net.lock().unwrap();
            assert!(
                net.ops.contains(&"search#1:UID 4:*".to_string()),
                "第二轮必须是增量 SEARCH：{:?}",
                net.ops
            );
            assert!(
                net.ops.iter().any(|o| o == "fetch#1:1,2,3,4"),
                "FETCH 必须覆盖整个尾窗：{:?}",
                net.ops
            );
        }

        // UIDVALIDITY 变化 = 邮箱重建，缓存 UID 全部作废 → 回到全量 SEARCH。
        {
            let mut net = net.lock().unwrap();
            net.uid_validity = Some(8);
            net.search_uids = vec![1];
            net.fetch_msgs = vec![raw_msg(1, "s", "m@example.com", "", false, false)];
        }
        let third = session.fetch(Some(5)).unwrap();
        assert_eq!(third.len(), 1);

        let net = net.lock().unwrap();
        assert_eq!(
            net.ops.iter().filter(|o| *o == "search#1:ALL").count(),
            2,
            "UIDVALIDITY 变化必须回到全量 SEARCH：{:?}",
            net.ops
        );
        assert_eq!(net.connects, 1, "三次 fetch 全程复用同一条连接");
    }

    /// 整体截止时间：预算耗尽即报超时（不发 SEARCH），且会话被丢弃——
    /// 下一次操作必须重连。
    #[test]
    fn mail_session_fetch_deadline_drops_session() {
        let account = acct("imap.test.invalid", 993, "deadline@test.invalid", "pw");
        let net = Arc::new(Mutex::new(FakeNet::default()));
        let connector = FakeConnector {
            net: Arc::clone(&net),
        };
        let store = MailStore::new(SESSION_TTL);
        let session = MailSession::new(&account, &connector, &store);

        let err = session
            .fetch_until(Some(5), Instant::now() - Duration::from_secs(1))
            .unwrap_err();
        assert!(err.starts_with("拉取邮件超时：增量 SEARCH"), "{err}");
        assert!(
            err.contains(&format!("已用完 {} 秒", FETCH_DEADLINE.as_secs())),
            "文案里的时限必须来自 FETCH_DEADLINE：{err}"
        );
        {
            let net = net.lock().unwrap();
            assert!(
                !net.ops.iter().any(|o| o.starts_with("search")),
                "预算已耗尽时不该再发 SEARCH：{:?}",
                net.ops
            );
        }

        session.mark_seen(1).unwrap();
        assert_eq!(
            net.lock().unwrap().connects,
            2,
            "超时的会话被丢弃，下一次操作必须重连"
        );
    }
}
