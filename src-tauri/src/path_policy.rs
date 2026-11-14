//! C11：路径准入的**唯一**实现——一个归一化 + 四种用途的判定。
//!
//! 此前「这条路径安不安全」有四份独立实现：files.rs 的私有围栏
//! （`CRITICAL_DIR_TAILS` + 受保护目录 OnceLock + verbatim / 8.3 / 尾点
//! 形态判定）、live_folder 自己的系统目录表与 `canonical_norm` 归一、
//! update_admission 的文件名形态，以及 system_integration 下载落点的
//! `dest.parent()` 复检。`auto_organize` 还会连着调两份（`reject_unc_path`
//! 与 `validate_live_path`）；四份口径里任何一份漂移，都意味着某条写入 /
//! 删除 / 监视路径少了一道闸。
//!
//! 现在只有这里：
//! - 一个归一化（[`lex`]：组件展开 + 小写 + 形态拒绝；[`resolve`]：真实路径）；
//! - 一个判定入口 [`check`]`(path, Use)`，受保护根由 [`set_protected_roots`]
//!   注入（测试传合成列表，不依赖运行环境的 `%APPDATA%`）；
//! - 四种用途各自的规则集（[`Use`]），拒绝原因见 [`Denial`]。
//!
//! 不尝试枚举一切危险路径（不可能完备）；目标是把「路径拼接错误 / 状态串台
//! 把裸根送进删除命令」「junction 指向数据目录」「把 PNG 铺进系统目录」这类
//! 事故拦在边界上，并让**口径只有一份**。

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::OnceLock;

/// 路径的用途（规则集的选择器）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Use {
    /// 删除 / 删源：系统关键目录按**本体**匹配（`C:\Windows\notepad.exe`
    /// 是「系统目录里的具体文件」，该放行）。
    Delete,
    /// 写入落点（搬移/新建/改名的目标，另含 snip「另存为」）：系统关键目录
    /// 按**祖先**匹配（其下任何位置都拒绝）。
    WriteLanding,
    /// 绑定实时监视目录：拒绝网络位置、盘根、系统目录、回收站、符号链接、
    /// 不存在的路径；必须是目录。
    WatchBind,
    /// 下载落点（更新包）：只判文件名形态 + 必须直系于给定目录
    /// （见 [`check_in_dir`]）；**不**判受保护目录（安装包正当落在用户的
    /// 「下载」目录里）。
    DownloadDest,
}

/// 拒绝原因。`reason()` 给面向用户的文案（删除 / 写入两种措辞），
/// 监视绑定由调用方映射成自己的话术。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Denial {
    /// 空路径 / 纯空白。
    EmptyPath,
    /// 网络位置（UNC / 管理共享 / `//server/share`）。
    NetworkPath,
    /// 设备命名空间（`\\?\`、`\\.\`、卷 GUID）。
    DevicePath,
    /// 含 `..` 分量。
    ParentComponent,
    /// 含 `.` 分量。
    CurComponent,
    /// 名称以点或空格结尾（Win32 静默剥离，`C:\Windows.` 就是 `C:\Windows`）。
    TrailingDotOrSpace,
    /// 8.3 短名（`WINDOW~1`、`PROGRA~2`）。
    ShortName,
    /// 没有普通名称分量（盘根 `C:\`、`\`）。
    NoName,
    /// 落点不在给定根目录下。
    NotUnderRoot,
    /// 落在 Vela 自己的数据目录（备份 / 撤销栈 / 画廊 / 日志）。
    ProtectedData,
    /// 落在系统关键目录。
    CriticalSystemDir,
    /// 落在回收站。
    RecycleBin,
    /// 路径不存在。
    Missing,
    /// 不是目录（绑定监视时）。
    NotADirectory,
    /// 是符号链接 / junction（绑定监视时：会形成递归环）。
    Symlink,
    /// 无法解析真实位置（相对路径、不存在的盘符）——写入侧 fail-closed。
    Unresolvable,
}

impl Denial {
    /// 面向用户的拒绝理由。
    pub(crate) fn reason(self, usage: Use) -> &'static str {
        match self {
            Denial::EmptyPath => "路径为空",
            Denial::NetworkPath => "不支持网络位置（UNC）",
            Denial::DevicePath => "拒绝设备或 verbatim 路径",
            Denial::ParentComponent => "拒绝含上级目录引用的路径",
            Denial::CurComponent => "拒绝含相对路径分量的路径",
            Denial::TrailingDotOrSpace => "拒绝名称以点或空格结尾的路径",
            Denial::ShortName => "拒绝使用 8.3 短名的路径",
            Denial::NoName => "拒绝盘根或根目录",
            Denial::NotUnderRoot => "落点不在目标目录内",
            Denial::ProtectedData => match usage {
                Use::WriteLanding => "拒绝写入 Vela 的数据目录（备份与撤销记录）",
                _ => "拒绝删除 Vela 的数据目录（备份与撤销记录）",
            },
            Denial::CriticalSystemDir => match usage {
                Use::WriteLanding => "拒绝写入系统关键目录（或其子目录）",
                _ => "拒绝删除系统关键目录",
            },
            Denial::RecycleBin => "回收站不可作为目标",
            Denial::Missing => "路径不存在",
            Denial::NotADirectory => "不是目录",
            Denial::Symlink => "不支持符号链接目录",
            Denial::Unresolvable => "无法解析路径的真实位置",
        }
    }
}

/// 系统关键目录（从根算起的相对段，**整体**或按祖先匹配，见 [`Use`]）。
///
/// `D:\资料\Windows` 这类普通子目录不命中——比较的是「从盘根起的段序列」。
const CRITICAL_DIR_TAILS: &[&[&str]] = &[
    &["windows"],
    &["windows", "system32"],
    &["windows", "syswow64"],
    &["program files"],
    &["program files (x86)"],
    &["programdata"],
    &["users", "all users"],
];

/* ────────────────────────── 受保护根（注入缝） ────────────────────────── */

/// 应用自身数据目录（备份 / 撤销栈 / 画廊 / 日志）。
///
/// 进程级登记：`lib.rs` 启动时把 `vela_data_dir(app)` 的实路径（release 与
/// debug 两个变体）注入；未注入（单测、早期调用）时按平台约定推导，保证
/// 围栏在任何调用顺序下都不放行。
static PROTECTED_ROOTS: OnceLock<Vec<PathBuf>> = OnceLock::new();

/// 启动时登记需要保护的应用数据目录（幂等：只认第一次）。
pub(crate) fn set_protected_roots(dirs: Vec<PathBuf>) {
    let _ = PROTECTED_ROOTS.set(dirs);
}

/// 当前生效的受保护根。
pub(crate) fn protected_roots() -> &'static [PathBuf] {
    PROTECTED_ROOTS.get_or_init(|| {
        // identifier 必须与 tauri.conf.json 一致（与 lib.rs::early_log_dir 同源约定）。
        const IDENT: &str = "com.cleanroom.focusdesk";
        let mut out = Vec::new();
        if let Ok(appdata) = std::env::var("APPDATA") {
            let base = PathBuf::from(appdata).join(IDENT);
            out.push(base.clone());
            out.push(PathBuf::from(format!("{}-dev", base.to_string_lossy())));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            // 少数环境下 app_data_dir 落在 Local（非 Roaming）；一并保护。
            out.push(PathBuf::from(local).join(IDENT));
        }
        out
    })
}

/* ────────────────────────────── 归一化 ────────────────────────────── */

/// 词法归一结果：小写化的普通名称分量 + 是否为网络位置。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Lexed {
    /// 只含 `Component::Normal` 的名称（小写），不含盘符 / 根标记。
    pub parts: Vec<String>,
    /// 是否 UNC / 管理共享（`\\server\share`）。
    pub network: bool,
}

/// 词法归一：只吃路径字符串本身的分量，**不触盘**。
///
/// 拒绝的形态（都是 Win32 会「静默等价」到别处的写法）：
/// - `..` / `.` 分量（正常调用方传的都是已解析的绝对路径）；
/// - 设备 / verbatim 前缀（`\\?\`、`\\.\`、卷 GUID）——绕过 Win32 归一化；
/// - 尾点 / 尾空格（`C:\Windows.` 就是 `C:\Windows`）；
/// - 8.3 短名（`WINDOW~1`）；
/// - 没有普通名称分量（盘根 `C:\`、`\`）。
pub(crate) fn lex(p: &Path) -> Result<Lexed, Denial> {
    let mut parts: Vec<String> = Vec::new();
    let mut network = false;
    for c in p.components() {
        match c {
            Component::ParentDir => return Err(Denial::ParentComponent),
            Component::CurDir => return Err(Denial::CurComponent),
            Component::Prefix(pre) => match pre.kind() {
                // 管理共享（`\\localhost\C$\Windows`）的词法形态与普通 UNC
                // 相同，server/share 已收进 Prefix，后面的段照常参与比较——
                // 不会因前缀不同就整体放行。
                Prefix::UNC(_, _) => network = true,
                // verbatim UNC 与设备前缀一样会绕过 Win32 归一化：整体拒绝，
                // 不把它降级成普通 UNC 放行（C11 口径与旧围栏一致）。
                Prefix::VerbatimUNC(_, _)
                | Prefix::Verbatim(_)
                | Prefix::VerbatimDisk(_)
                | Prefix::DeviceNS(_) => return Err(Denial::DevicePath),
                Prefix::Disk(_) => {}
            },
            Component::RootDir => {}
            Component::Normal(s) => {
                let name = s.to_string_lossy().to_string();
                if name.is_empty() {
                    return Err(Denial::NoName);
                }
                if name.ends_with('.') || name.ends_with(' ') {
                    return Err(Denial::TrailingDotOrSpace);
                }
                if looks_like_8_3_component(&name) {
                    return Err(Denial::ShortName);
                }
                parts.push(name.to_ascii_lowercase());
            }
        }
    }
    // `Path::components()` 会把 `.` 分量吃掉（Windows 上 `C:\a\.\b` 直接
    // 归一成 `C:\a\b`），必须在设备 / verbatim 判定之后、返回前用字符串层
    // 补一遍——否则词法围栏看不见这种写法。
    if p.as_os_str()
        .to_string_lossy()
        .split(['\\', '/'])
        .any(|seg| seg == ".")
    {
        return Err(Denial::CurComponent);
    }
    if parts.is_empty() {
        return Err(Denial::NoName);
    }
    Ok(Lexed { parts, network })
}

/// 8.3 短名形态（`WINDOW~1`、`PROGRA~2`）：Win32 会把它们展开成长名，
/// 词法比较看不出来，故在边界直接拒绝。命中面极窄（正常用户目录名不会带
/// `~数字` 结尾），误伤可接受。
fn looks_like_8_3_component(name: &str) -> bool {
    let (stem, ext) = match name.split_once('.') {
        Some((s, e)) => (s, Some(e)),
        None => (name, None),
    };
    let Some(tilde) = stem.rfind('~') else {
        return false;
    };
    if stem[..tilde].is_empty() || stem[..tilde].chars().count() > 8 {
        return false;
    }
    let digits = &stem[tilde + 1..];
    if digits.is_empty() || digits.len() > 2 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    ext.map(|e| e.len() <= 3).unwrap_or(true)
}

/// 真实路径解析结果。
#[derive(Debug)]
pub(crate) enum Resolve {
    /// 解析成功（不存在的末段由最近存在的祖先拼回）。
    Real(PathBuf),
    /// 网络 / 设备命名空间：没有「本地真实路径」可比，且 `canonicalize` 会
    /// 立刻发起 SMB 认证（外泄 NetNTLMv2）。
    Opaque,
    /// 解析不出（相对路径、不存在的盘符、尾段是 `..`）。
    Unresolvable,
}

/// 网络 / 设备命名空间前缀（`\\server\share`、`\\?\UNC\...`、`\\?\C:\...`）。
fn is_opaque_prefix(p: &Path) -> bool {
    matches!(
        p.components().next(),
        Some(Component::Prefix(pre))
            if matches!(
                pre.kind(),
                Prefix::UNC(_, _)
                    | Prefix::VerbatimUNC(_, _)
                    | Prefix::Verbatim(_)
                    | Prefix::DeviceNS(_)
            )
    )
}

/// 解析真实路径：目标存在 → `canonicalize`（junction / 符号链接 / 8.3 短名 /
/// 大小写全部展开）；目标不存在 → 向上找最近存在的祖先，`canonicalize` 后
/// 把余段原样拼回——保留用户「另存为」时想新建的中间目录，同时仍能看出它
/// 落在哪个真实目录下。
pub(crate) fn resolve(p: &Path) -> Resolve {
    if is_opaque_prefix(p) {
        return Resolve::Opaque;
    }
    if let Ok(real) = std::fs::canonicalize(p) {
        return Resolve::Real(real);
    }
    let mut missing: Vec<&OsStr> = Vec::new();
    let mut cur = p;
    loop {
        let Some(name) = cur.file_name() else {
            return Resolve::Unresolvable;
        };
        missing.push(name);
        let Some(parent) = cur.parent() else {
            return Resolve::Unresolvable;
        };
        cur = parent;
        if let Ok(real) = std::fs::canonicalize(cur) {
            let mut out = real;
            for seg in missing.iter().rev() {
                out.push(seg);
            }
            return Resolve::Real(out);
        }
    }
}

/// 路径 → 从根算起的相对段（小写）。盘符 / UNC 共享 / 根分隔符都不进结果。
fn segments(p: &Path) -> Option<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for c in p.components() {
        match c {
            Component::Prefix(pre) => match pre.kind() {
                Prefix::Disk(d) | Prefix::VerbatimDisk(d) => {
                    out.push(format!("{}:", (d as char).to_ascii_lowercase()))
                }
                Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
                    out.push(format!(
                        "\\\\{}\\{}",
                        server.to_string_lossy().to_ascii_lowercase(),
                        share.to_string_lossy().to_ascii_lowercase()
                    ))
                }
                Prefix::Verbatim(s) | Prefix::DeviceNS(s) => {
                    out.push(s.to_string_lossy().to_ascii_lowercase())
                }
            },
            Component::RootDir => out.push("\\".to_string()),
            Component::Normal(s) => {
                if s.is_empty() {
                    return None;
                }
                out.push(s.to_string_lossy().to_ascii_lowercase());
            }
            Component::CurDir | Component::ParentDir => return None,
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// 根标记（盘符 `c:` / UNC 共享 `\\s\h` / 根分隔符 `\`）：比较只关心
/// 「从根算起的相对段」，故先跳过前两个组件里的这些标记。
fn is_root_marker(c: &str) -> bool {
    c == "\\" || c.ends_with(':') || c.starts_with("\\\\")
}

fn relative(comps: &[String]) -> &[String] {
    let skip = comps
        .iter()
        .take(2)
        .take_while(|c| is_root_marker(c))
        .count();
    &comps[skip..]
}

/* ────────────────────────────── 判定 ────────────────────────────── */

/// 判定入口：受保护根取进程登记（[`set_protected_roots`]）。
pub(crate) fn check(path: &Path, usage: Use) -> Result<(), Denial> {
    check_with(path, usage, protected_roots())
}

/// 判定入口（受保护根由调用方注入——单测传合成列表）。
pub(crate) fn check_with(path: &Path, usage: Use, protected: &[PathBuf]) -> Result<(), Denial> {
    if path.as_os_str().to_string_lossy().trim().is_empty() {
        return Err(Denial::EmptyPath);
    }
    match usage {
        Use::Delete | Use::WriteLanding => fence(path, usage, protected),
        Use::WatchBind => watch_bind(path, protected),
        Use::DownloadDest => download_dest(path),
    }
}

/// 落点必须**直系**于 `root`（更新包：`root.join(filename)`）。
///
/// 形态判定走 [`Use::DownloadDest`]，随后要求 `path` 的父目录与 `root` 的
/// 组件序列逐段相同——`filename` 里夹带分隔符 / 盘符 / `..` 时一定不等。
pub(crate) fn check_in_dir(path: &Path, root: &Path, usage: Use) -> Result<(), Denial> {
    check(path, usage)?;
    let Some(parent) = path.parent() else {
        return Err(Denial::NoName);
    };
    let (Some(a), Some(b)) = (segments(parent), segments(root)) else {
        return Err(Denial::Unresolvable);
    };
    if a != b {
        return Err(Denial::NotUnderRoot);
    }
    Ok(())
}

/// 删除 / 写入落点围栏：词法判定 → 受保护目录与系统关键目录 → 真实路径复检。
fn fence(path: &Path, usage: Use, protected: &[PathBuf]) -> Result<(), Denial> {
    let lexed = lex(path)?;
    component_rules(&lexed.parts, protected, usage)?;
    match resolve(path) {
        Resolve::Real(real) => {
            let Some(comps) = segments(&real) else {
                return Err(Denial::Unresolvable);
            };
            component_rules(relative(&comps), protected, usage)
        }
        // 网络共享与本地保护目录不相交，且判它要发起 SMB 认证：放行
        // （用户删/写自己的共享是正当操作）。
        Resolve::Opaque => Ok(()),
        // 词法层已经放行但真实位置解析不出：
        // - 删除侧维持词法结论（既有口径：不能因为卷不存在就一律拒删）；
        // - 写入侧 fail-closed（P2-06：别把 PNG/搬移目标铺到说不清的地方）。
        Resolve::Unresolvable => match usage {
            Use::WriteLanding => Err(Denial::Unresolvable),
            _ => Ok(()),
        },
    }
}

/// 受保护目录（组件前缀）+ 系统关键目录（`Delete` 整体 / `WriteLanding` 与
/// `WatchBind` 祖先）。
fn component_rules(parts: &[String], protected: &[PathBuf], usage: Use) -> Result<(), Denial> {
    for dir in protected {
        let Some(comps) = segments(dir) else {
            // 保护目录自身解析不了（异常环境变量）也按命中处理：宁可多拒一次。
            return Err(Denial::ProtectedData);
        };
        let want = relative(&comps);
        if !want.is_empty() && parts.len() >= want.len() && parts[..want.len()] == *want {
            return Err(Denial::ProtectedData);
        }
    }
    let hit = match usage {
        // 删除：只拦目录本体（系统目录里的具体文件仍可删）。
        Use::Delete => CRITICAL_DIR_TAILS.iter().any(|seq| {
            parts.len() == seq.len() && parts.iter().zip(seq.iter()).all(|(a, b)| a == b)
        }),
        // 写入落点 / 监视绑定：任一祖先命中即拒绝
        // （`C:\Windows\a.txt` → ["windows", "a.txt"]）。
        Use::WriteLanding | Use::WatchBind => CRITICAL_DIR_TAILS.iter().any(|seq| {
            parts.len() >= seq.len() && parts.iter().zip(seq.iter()).all(|(a, b)| a == b)
        }),
        Use::DownloadDest => false,
    };
    if hit {
        return Err(Denial::CriticalSystemDir);
    }
    Ok(())
}

/// 监视绑定：网络 / 盘根 / 系统目录 / 回收站 / 符号链接 / 非目录一律拒绝
/// （防递归环与误绑高危位置）。
fn watch_bind(path: &Path, protected: &[PathBuf]) -> Result<(), Denial> {
    let lexed = lex(path)?;
    if lexed.network {
        return Err(Denial::NetworkPath);
    }
    if lexed.parts.iter().any(|p| p == "$recycle.bin") {
        return Err(Denial::RecycleBin);
    }
    component_rules(&lexed.parts, protected, Use::WatchBind)?;
    let meta = std::fs::symlink_metadata(path).map_err(|_| Denial::Missing)?;
    if meta.file_type().is_symlink() {
        return Err(Denial::Symlink);
    }
    if !meta.is_dir() {
        return Err(Denial::NotADirectory);
    }
    Ok(())
}

/// 下载落点：只判形态（网络 / 设备 / `..`、`.` / 尾点空格 / 8.3 / 盘根），
/// 不判受保护目录——安装包正当落在用户的「下载」目录里。
fn download_dest(path: &Path) -> Result<(), Denial> {
    let lexed = lex(path)?;
    if lexed.network {
        return Err(Denial::NetworkPath);
    }
    Ok(())
}

/* ─────────────────────── 给旧调用形态的薄封装 ─────────────────────── */

/// 删除围栏：`Some(理由)` = 拒绝。
pub(crate) fn deny_reason(path: &Path, usage: Use) -> Option<&'static str> {
    check(path, usage).err().map(|d| d.reason(usage))
}

/// 拒绝网络位置 / 设备路径（打开类命令的第一道闸；字符串形态入参）。
pub(crate) fn reject_network_path(raw: &str) -> Result<(), String> {
    // 先做字符串级前缀判定：UNC 根（`\\server\share`）没有普通名称分量，
    // `lex` 会以 NoName 结束；混合分隔符拼写（`\/`、`/\`）也可能被 Path
    // 归一成别的形态。两个连续分隔符开头一律视为网络 / 设备入口。
    let trimmed = raw.trim_start();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && matches!(bytes[0], b'\\' | b'/') && matches!(bytes[1], b'\\' | b'/') {
        return Err("不支持网络位置 / 设备路径（UNC）".into());
    }
    match lex(Path::new(trimmed)) {
        Ok(lexed) if lexed.network => Err("不支持网络位置 / 设备路径（UNC）".into()),
        Err(Denial::DevicePath) => Err("不支持网络位置 / 设备路径（UNC）".into()),
        _ => Ok(()),
    }
}

/// `target` 是否落在 `root` 内（含 root 自身）。两侧解析真实路径后比较，
/// `..` / 符号链接 / junction / 大小写差异都归一掉；任一侧解析失败即
/// **fail-closed**（不存在/不可解析的路径不给「在根内」的结论）。
pub(crate) fn is_within(root: &Path, target: &Path) -> bool {
    let (Ok(r), Ok(t)) = (std::fs::canonicalize(root), std::fs::canonicalize(target)) else {
        return false;
    };
    let (Some(r), Some(t)) = (segments(&r), segments(&t)) else {
        return false;
    };
    !r.is_empty() && t.len() >= r.len() && t[..r.len()] == r[..]
}

/// 真实路径是否落在应用自身的数据目录内（列举/浏览类命令的作用域闸）。
///
/// 与围栏同源：按真实路径判（junction 也挡），受保护根取进程登记。解析不出
/// 真实位置时返回 false（维持既有口径：浏览侧不因解析失败误拒）。
pub(crate) fn is_protected_data(path: &Path) -> bool {
    let Resolve::Real(real) = resolve(path) else {
        return false;
    };
    let Some(comps) = segments(&real) else {
        return false;
    };
    let tail = relative(&comps);
    protected_roots().iter().any(|d| {
        segments(d).is_some_and(|want| {
            let want = relative(&want);
            !want.is_empty() && tail.len() >= want.len() && tail[..want.len()] == *want
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("vela-path-policy-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 词法归一：等价写法必须被拒绝（不触盘）。
    #[test]
    fn lexical_shapes_are_rejected() {
        for (raw, want) in [
            (r"\\?\C:\Users\me\a.txt", Denial::DevicePath),
            (r"\\.\C:\Users\me", Denial::DevicePath),
            (r"\\?\UNC\s\h\a.txt", Denial::DevicePath),
            (r"C:\Users\me\a.txt.", Denial::TrailingDotOrSpace),
            (r"C:\Users\me\a.txt ", Denial::TrailingDotOrSpace),
            (r"C:\Users\me\..\a.txt", Denial::ParentComponent),
            (r"C:\Users\.\a.txt", Denial::CurComponent),
            (r"C:\PROGRA~2\a.txt", Denial::ShortName),
            (r"C:\WINDOW~1", Denial::ShortName),
            (r"C:\", Denial::NoName),
            (r"C:", Denial::NoName),
            ("", Denial::EmptyPath),
            ("   ", Denial::EmptyPath),
        ] {
            assert_eq!(
                check(std::path::Path::new(raw), Use::Delete),
                Err(want),
                "{raw:?}"
            );
        }
        // 正常形态通过词法层。
        assert!(lex(std::path::Path::new(r"C:\Users\me\Desktop\a.txt")).is_ok());
        // 8.3 误伤面：普通名字里的 `~` 不命中。
        for ok in [r"C:\Users\me\my~notes", r"C:\Users\me\2024~2025.txt"] {
            assert!(lex(std::path::Path::new(ok)).is_ok(), "{ok}");
        }
    }

    /// 删除 vs 写入落点：系统关键目录「本体 vs 祖先」的**唯一**语义差异。
    #[test]
    fn delete_is_body_only_while_write_landing_is_ancestor() {
        let win_file = std::path::Path::new(r"C:\Windows\System32\drivers\etc\hosts");
        assert!(
            check(win_file, Use::Delete).is_ok(),
            "系统目录里的具体文件可删"
        );
        assert_eq!(
            check(win_file, Use::WriteLanding),
            Err(Denial::CriticalSystemDir)
        );
        // 目录本体两种用途都拒。
        assert_eq!(
            check(std::path::Path::new(r"C:\Windows"), Use::Delete),
            Err(Denial::CriticalSystemDir)
        );
        // 普通子目录不因含 "windows" 字样误伤。
        assert!(check(std::path::Path::new(r"D:\资料\Windows"), Use::Delete).is_ok());
    }

    /// 受保护根（注入的合成列表）：本体与子目录都拒，同名前缀的兄弟不误伤。
    #[test]
    fn protected_roots_are_prefix_matched() {
        let base = tmp("protected");
        let data = base.join("data");
        std::fs::create_dir_all(data.join("backups")).unwrap();
        let protected = vec![data.clone()];
        for target in [data.clone(), data.join("backups"), data.join("undo/1")] {
            for usage in [Use::Delete, Use::WriteLanding] {
                assert_eq!(
                    check_with(&target, usage, &protected),
                    Err(Denial::ProtectedData),
                    "{target:?} {usage:?}"
                );
            }
        }
        // `data-backup` 不是 `data` 的子目录。
        let sibling = base.join("data-backup").join("backups");
        std::fs::create_dir_all(&sibling).unwrap();
        assert!(check_with(&sibling, Use::Delete, &protected).is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// UNC：删除/写入放行（用户自己的共享），监视绑定与下载落点拒绝。
    #[test]
    fn unc_is_allowed_for_delete_but_not_for_bind_or_download() {
        let unc = std::path::Path::new(r"\\nas\share\资料\a.txt");
        assert!(check(unc, Use::Delete).is_ok());
        assert!(check(unc, Use::WriteLanding).is_ok());
        assert_eq!(check(unc, Use::WatchBind), Err(Denial::NetworkPath));
        assert_eq!(check(unc, Use::DownloadDest), Err(Denial::NetworkPath));
        // 管理共享同样不放行（前缀不同不构成放行）。
        assert_eq!(
            check(
                std::path::Path::new(r"\\localhost\C$\Windows\System32"),
                Use::Delete
            ),
            Err(Denial::CriticalSystemDir)
        );
    }

    /// 真实路径复检：junction 指向受保护根时必须拦下（词法层看不见）。
    #[test]
    fn real_path_recheck_catches_redirects() {
        let base = tmp("junction");
        let data = base.join("data");
        std::fs::create_dir_all(data.join("backups")).unwrap();
        let protected = vec![data.clone()];
        let link = base.join("link");
        if !try_make_junction(&link, &data) {
            eprintln!("跳过 junction 断言：当前环境不支持 mklink /J");
            let _ = std::fs::remove_dir_all(&base);
            return;
        }
        let sneaky = link.join("backups");
        // 词法层认不出 junction（这正是要补真实路径复检的原因）。
        assert!(lex(&sneaky).is_ok());
        assert_eq!(
            check_with(&sneaky, Use::Delete, &protected),
            Err(Denial::ProtectedData)
        );
        // 目标尚不存在的落点形态：父目录解析后仍命中。
        assert_eq!(
            check_with(
                &link.join("operations").join("undo-1"),
                Use::Delete,
                &protected
            ),
            Err(Denial::ProtectedData)
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 写入侧 fail-closed：相对路径 / 不存在的盘符解析不出 → 拒绝；
    /// 删除侧维持词法结论（既有口径）。
    #[test]
    fn unresolvable_paths_fail_closed_on_write_only() {
        let rel = std::path::Path::new("relative-save.png");
        assert_eq!(check(rel, Use::WriteLanding), Err(Denial::Unresolvable));
        assert!(check(rel, Use::Delete).is_ok());
        let ghost_drive = std::path::Path::new(r"Q:\vela-no-such-volume\a.png");
        assert_eq!(
            check(ghost_drive, Use::WriteLanding),
            Err(Denial::Unresolvable)
        );
    }

    /// 临时目录里的正常落点一律放行（含尚不存在的中间目录）。
    #[test]
    fn ordinary_temp_paths_are_allowed() {
        let base = tmp("ordinary");
        for usage in [Use::Delete, Use::WriteLanding] {
            assert!(check(&base.join("shot.png"), usage).is_ok(), "{usage:?}");
            assert!(
                check(&base.join("新建文件夹").join("a.png"), usage).is_ok(),
                "{usage:?}"
            );
        }
        // 监视绑定：临时目录可绑；文件不可绑。
        assert!(check(&base, Use::WatchBind).is_ok());
        let file = base.join("f.txt");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(check(&file, Use::WatchBind), Err(Denial::NotADirectory));
        // 目录含 "windows" 字样不误伤。
        let named = base.join("windows-notes");
        std::fs::create_dir_all(&named).unwrap();
        assert!(check(&named, Use::WatchBind).is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 监视绑定：回收站 / 不存在 / 系统目录。
    #[test]
    fn watch_bind_rejects_high_risk_dirs() {
        assert_eq!(
            check(
                std::path::Path::new(r"D:\$RECYCLE.BIN\S-1-5"),
                Use::WatchBind
            ),
            Err(Denial::RecycleBin)
        );
        assert_eq!(
            check(
                std::path::Path::new(r"C:\definitely-not-here-vela"),
                Use::WatchBind
            ),
            Err(Denial::Missing)
        );
        let sysroot = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        assert_eq!(
            check(&PathBuf::from(&sysroot).join("System32"), Use::WatchBind),
            Err(Denial::CriticalSystemDir)
        );
        // `..` 回环写法：canonicalize 后才等于系统目录，现在词法层直接拒。
        assert_eq!(
            check(
                std::path::Path::new(&format!("{sysroot}\\..\\Windows")),
                Use::WatchBind
            ),
            Err(Denial::ParentComponent)
        );
    }

    /// 下载落点：文件名必须直系于目标目录（夹带分隔符 / `..` / 盘符都不行）。
    #[test]
    fn download_dest_must_be_direct_child() {
        let dir = tmp("download").join("Vela-update");
        std::fs::create_dir_all(&dir).unwrap();
        let ok = dir.join("Vela-0.4.5.exe");
        assert!(check_in_dir(&ok, &dir, Use::DownloadDest).is_ok());
        for bad in [
            dir.join("..").join("evil.exe"),
            dir.join("sub").join("evil.exe"),
            dir.parent().unwrap().join("evil.exe"),
        ] {
            assert!(
                check_in_dir(&bad, &dir, Use::DownloadDest).is_err(),
                "{bad:?}"
            );
        }
        // 形态：8.3 / 尾点 / verbatim 一律拒绝。
        for raw in [r"C:\Users\me\PROGRA~2\a.exe", r"C:\Users\me\a.exe."] {
            assert!(
                check(std::path::Path::new(raw), Use::DownloadDest).is_err(),
                "{raw}"
            );
        }
        // 受保护目录**不**参与 DownloadDest 判定（安装包落在下载目录里）。
        let protected = vec![dir.clone()];
        assert!(check_with(&ok, Use::DownloadDest, &protected).is_ok());
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    /// 拒绝文案：删除 / 写入两种措辞，其余共用。
    #[test]
    fn denial_reasons_are_stable() {
        assert_eq!(
            Denial::ProtectedData.reason(Use::Delete),
            "拒绝删除 Vela 的数据目录（备份与撤销记录）"
        );
        assert_eq!(
            Denial::ProtectedData.reason(Use::WriteLanding),
            "拒绝写入 Vela 的数据目录（备份与撤销记录）"
        );
        assert_eq!(
            Denial::CriticalSystemDir.reason(Use::Delete),
            "拒绝删除系统关键目录"
        );
        assert_eq!(
            Denial::CriticalSystemDir.reason(Use::WriteLanding),
            "拒绝写入系统关键目录（或其子目录）"
        );
        assert_eq!(
            Denial::ShortName.reason(Use::Delete),
            "拒绝使用 8.3 短名的路径"
        );
        assert_eq!(
            Denial::ParentComponent.reason(Use::WriteLanding),
            "拒绝含上级目录引用的路径"
        );
    }

    /// `reject_network_path`：仅拦 UNC / 设备形态（打开类命令的第一道闸）。
    #[test]
    fn network_path_rejection_covers_verbatim_and_slashes() {
        for bad in [
            r"\\server\share",
            "//server/share",
            r"\\?\C:\Users\me",
            "\\\\server\\share\\a.txt",
        ] {
            assert!(reject_network_path(bad).is_err(), "{bad}");
        }
        for ok in [r"C:\Users\me\a.txt", "relative.txt", ""] {
            assert!(reject_network_path(ok).is_ok(), "{ok}");
        }
    }

    /// `is_within`：真实路径比较（预览类读取的作用域校验）。
    #[test]
    fn is_within_uses_real_paths() {
        let base = tmp("within");
        let inner = base.join("a").join("b");
        std::fs::create_dir_all(&inner).unwrap();
        assert!(is_within(&base, &inner));
        assert!(is_within(&base, &base));
        assert!(!is_within(&inner, &base));
        assert!(!is_within(&base, &base.join("nope")));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// mklink /J（junction）——失败即跳过（CI 环境可能禁用）。
    #[cfg(windows)]
    fn try_make_junction(link: &Path, target: &Path) -> bool {
        use std::process::Command;
        let _ = std::fs::remove_dir(link);
        Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    #[cfg(not(windows))]
    fn try_make_junction(_link: &Path, _target: &Path) -> bool {
        false
    }
}
