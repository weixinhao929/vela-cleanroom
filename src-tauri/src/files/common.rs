//! files 子模块共用的纯助手：时间格式化、路径/围栏判定、预览作用域。
//!
//! 这些函数此前散在 `files.rs` 单体里，被多个子模块共用；拆分后集中于此，
//! 门面 `files.rs` 以 `pub use common::*` 维持原 `crate::files::…` 调用路径。

pub(crate) fn fmt_modified(secs: Option<std::time::SystemTime>) -> Option<String> {
    let secs = secs?;
    let dt: chrono::DateTime<chrono::Local> = secs.into();
    // C-11: emit RFC3339 with an explicit local offset instead of the ambiguous
    // "YYYY-MM-DD HH:mm" (space-separated, no zone) which `new Date()` parses as
    // implementation-defined behavior across engines.
    Some(dt.to_rfc3339())
}

/// 每个窗口「最后一次列举的目录」（P2-13：预览的作用域由服务端持有，不由
/// 调用方自填）。`None` = 该窗口还没列举过任何目录。
static LAST_LISTED_DIR: std::sync::Mutex<
    Option<std::collections::HashMap<String, std::path::PathBuf>>,
> = std::sync::Mutex::new(None);

/// 记住某窗口列举过的目录（`list_directory` 成功后调用）。
pub(crate) fn remember_listed_dir(label: &str, dir: &std::path::Path) {
    let mut guard = LAST_LISTED_DIR.lock().unwrap_or_else(|p| p.into_inner());
    let map = guard.get_or_insert_with(std::collections::HashMap::new);
    if map.len() > 64 {
        map.clear(); // 窗口 label 有限（widget-N / settings），防极端泄漏
    }
    map.insert(label.to_string(), dir.to_path_buf());
}

/// 取某窗口最后列举的目录（`read_text_preview` 的作用域来源）。
pub(crate) fn listed_dir_for(label: &str) -> Option<std::path::PathBuf> {
    let guard = LAST_LISTED_DIR.lock().unwrap_or_else(|p| p.into_inner());
    guard.as_ref().and_then(|m| m.get(label).cloned())
}

/// 预览类读取的根作用域校验（P1-4）：目标必须落在 `root` 内（含 root 自身）。
/// 两侧 canonicalize 后再比较，`..` / 符号链接 / junction / 大小写差异都归一掉。
/// 任一侧解析失败即 **fail-closed**（不存在的路径不给预览）。
pub(crate) fn path_within(root: &std::path::Path, target: &std::path::Path) -> bool {
    crate::path_policy::is_within(root, target)
}

/// P3（`://` 误判 URL）：裸 `contains("://")` 会把 `C://Users` 这类双斜杠
/// 盘符写法（或任何含该子串的本地路径）当 URL 分流。RFC 3986 scheme 语法：
/// `[A-Za-z][A-Za-z0-9+.-]*://` 且必须出现在开头。
pub(crate) fn has_url_scheme(path: &str) -> bool {
    match path.split_once("://") {
        // 单字符 scheme（如 `C://...` 盘符双斜杠写法）按本地路径处理：
        // 实际协议 scheme 最短也有 2 字符（ws/wss/ftp…），单字母只有盘符。
        Some((scheme, _)) if scheme.len() >= 2 => {
            let mut chars = scheme.chars();
            match chars.next() {
                Some(c) if c.is_ascii_alphabetic() => {
                    chars.all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.')
                }
                _ => false,
            }
        }
        _ => false,
    }
}

/// P3-61：拒绝 UNC / 设备前缀路径（`\\server\share`、`//server/share`、
/// `\\?\`、`\\.\`）。
///
/// 为什么必须在**触盘前**拦：对 UNC 路径做 `is_file()` / `exists()` 会让
/// Windows 立刻发起 SMB 协商并把本机 NetNTLMv2 哈希发给对端——只是「探一下
/// 文件在不在」就已经外泄凭据。启动台/文件面板/壁纸这些入口的路径都可以由
/// 用户（或导入的配置）填成 `\\attacker\share`，探针即泄漏。
pub(crate) fn reject_unc_path(path: &str) -> Result<(), String> {
    /* P2-09：`/` 与 `\` 同为分隔符——`//server/share`、`\/server\share` 这类
    混写形态与 `\\server\share` 是同一条 UNC，必须一并拦。
    C11：判定收到 `crate::path_policy::reject_network_path`（组件级识别，
    不再只看前两个字符——设备 / verbatim 前缀同样落在这里）。 */
    crate::path_policy::reject_network_path(path)
}

/* ── 路径围栏：实现已收口到 crate::path_policy（C11）。 ──
 *
 * 本模块此前自带一整套「是不是安全路径」的实现（CRITICAL_DIR_TAILS +
 * 受保护目录 OnceLock + verbatim / 8.3 / 尾点形态判定 + 真实路径复检），与
 * live_folder 的系统目录表、update_admission 的文件名形态、system_integration
 * 的下载落点复检是四份并行口径。现在唯一实现在 `path_policy`，这里只保留
 * 既有调用形态的薄封装（`file_history` / `snip` / `wallpaper` 等仍按
 * `crate::files::…` 引用）。
 */

/// P3-62：写盘前的作用域校验（与读路径共用受保护目录表）。
///
/// 命中应用数据目录或系统目录（Windows 目录 / Program Files / System32）即
/// 拒绝——snip 的「保存」是唯一接受**用户给定路径**的写原语，被注入时不能
/// 变成往系统路径铺 PNG 的通道。
///
/// C11：判定改为 `path_policy::check(path, Use::WriteLanding)`。相对现有行
/// 为略有收紧：`..` / `.` / 8.3 短名 / 尾点空格 / 设备前缀在词法层即被拒，
/// 解析不出真实位置的写入目标同样 fail-closed（`Denial::Unresolvable`）。
pub(crate) fn path_is_protected_for_write(p: &std::path::Path) -> bool {
    crate::path_policy::check(p, crate::path_policy::Use::WriteLanding).is_err()
}

/// 启动时登记需要保护的应用数据目录（幂等：只认第一次）。
pub fn set_protected_data_dirs(dirs: Vec<std::path::PathBuf>) {
    crate::path_policy::set_protected_roots(dirs);
}

/// E16 破坏性操作围栏（服务端等价实现）：删除类命令的服务端最后一道闸——
/// 拒绝明显超出「用户在文件组件里删一个条目」预期范围的目标（裸根 / 系统
/// 关键目录本体 / 应用数据目录 / `..` / 设备前缀 / 8.3 / 尾点空格）。
///
/// C11：实现在 `crate::path_policy::check`（`Use::Delete`）。
pub(crate) fn destructive_path_denied(p: &std::path::Path) -> Option<&'static str> {
    crate::path_policy::deny_reason(p, crate::path_policy::Use::Delete)
}

/// 写侧落点围栏（R3-07 / R3-12）：用在「把东西写进这个路径」的场合
/// （搬运落点、新建条目、改名目标、剪切落点）。
///
/// 与删除围栏的差别只有一处：系统关键目录按**祖先**匹配（见
/// `crate::path_policy::Use`）。
pub(crate) fn write_landing_denied(p: &std::path::Path) -> Option<&'static str> {
    crate::path_policy::deny_reason(p, crate::path_policy::Use::WriteLanding)
}

/// 围栏主体（受保护目录由调用方注入——单测可传合成列表）。
fn deny_with(
    p: &std::path::Path,
    protected: &[std::path::PathBuf],
    usage: crate::path_policy::Use,
) -> Option<&'static str> {
    crate::path_policy::check_with(p, usage, protected)
        .err()
        .map(|d| d.reason(usage))
}

pub(crate) fn destructive_path_denied_with(
    p: &std::path::Path,
    protected: &[std::path::PathBuf],
) -> Option<&'static str> {
    deny_with(p, protected, crate::path_policy::Use::Delete)
}

pub(crate) fn write_landing_denied_with(
    p: &std::path::Path,
    protected: &[std::path::PathBuf],
) -> Option<&'static str> {
    deny_with(p, protected, crate::path_policy::Use::WriteLanding)
}

/// P3-07 / P1-04 / P2-06 / P2-07 / P2-09：围栏与路径判定的**真实 IO**
/// 与形态用例。此前的用例全是「输入字符串形态」，junction / 目标尚不存在 /
/// `\\?\` / UNC 这些真实链路因此不会被任何门禁发现。
#[cfg(test)]
mod path_fence_tests {
    use super::*;
    use std::fs;

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("vela-fence-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).expect("创建临时目录");
        d
    }

    /// 建目录 junction（`mklink /J`）：**不需要管理员权限**（symlink 才需要），
    /// 是 CI 上唯一能复现「真实路径 ≠ 词法路径」的形态。
    /// 返回 `false` = 当前环境不支持 → 用例按跳过处理（不 fail）。
    #[cfg(windows)]
    fn try_make_junction(link: &std::path::Path, target: &std::path::Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// P2-09：UNC 的各种分隔符拼写都要拦（`//server/share` 与 `\\server\share`
    /// 是同一条 UNC），本地路径不受影响。
    #[test]
    fn unc_entry_rejects_all_separator_spellings() {
        for bad in [
            r"\\server\share",
            "//server/share",
            r"\/server\share",
            "/\\server/share",
            r"\\?\C:\x",
            r"\\.\PhysicalDrive0",
            "  //server/share",
        ] {
            assert!(reject_unc_path(bad).is_err(), "应拒绝 UNC/设备形态: {bad}");
        }
        for ok in [r"C:\Users\me\a.txt", "/tmp/a", "C://Users//me", ""] {
            assert!(reject_unc_path(ok).is_ok(), "不应拦本地路径: {ok}");
        }
    }

    /// P3-07：`path_within` 的真实 IO 口径——root 内通过、root 外 / 不存在 /
    /// `..` 逃逸 / 前缀相近的兄弟目录 / junction 指向外部全部拒绝。
    #[test]
    fn path_within_real_io_scope() {
        let base = tmp_dir("within");
        let root = base.join("scope");
        fs::create_dir_all(root.join("sub")).unwrap();
        let inside = root.join("sub").join("a.txt");
        fs::write(&inside, b"x").unwrap();
        let outside = base.join("other.txt");
        fs::write(&outside, b"x").unwrap();
        let sibling = base.join("scope2");
        fs::create_dir_all(&sibling).unwrap();

        assert!(path_within(&root, &inside), "root 内文件应通过");
        assert!(path_within(&root, &root), "root 自身应通过");
        assert!(!path_within(&root, &outside), "root 外文件必须拒绝");
        assert!(
            !path_within(&root, &root.join("nope.txt")),
            "不存在的目标必须 fail-closed"
        );
        assert!(
            !path_within(&root, &root.join("..").join("other.txt")),
            "`..` 逃逸必须拒绝"
        );
        assert!(
            !path_within(&root, &sibling),
            "前缀相近的兄弟目录不是「在根内」"
        );

        #[cfg(windows)]
        {
            let secret_dir = base.join("outside-dir");
            fs::create_dir_all(&secret_dir).unwrap();
            fs::write(secret_dir.join("secret.txt"), b"x").unwrap();
            let link = root.join("link");
            if try_make_junction(&link, &secret_dir) {
                assert!(
                    !path_within(&root, &link.join("secret.txt")),
                    "junction 指向 root 外时必须按真实路径拒绝"
                );
            } else {
                eprintln!("跳过 junction 断言：当前环境不支持 mklink /J");
            }
        }
        let _ = fs::remove_dir_all(&base);
    }

    /// P2-06：写围栏对**尚不存在的目标**也必须给出正确结论（fail-closed）。
    #[test]
    fn write_fence_judges_nonexistent_targets() {
        let windir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".into());
        let w = std::path::Path::new(&windir);
        // 回归：此前目标不存在 → canonicalize 失败 → 判「不受保护」→ 放行。
        assert!(
            path_is_protected_for_write(&w.join("vela-fence-not-exist.png")),
            "系统目录里尚不存在的新文件必须拒绝"
        );
        assert!(
            path_is_protected_for_write(&w.join("vela-new-dir").join("a.png")),
            "系统目录下尚不存在的中间目录也必须拒绝"
        );
        // `\\?\` 形态经组件归一后同样命中。
        assert!(path_is_protected_for_write(std::path::Path::new(&format!(
            r"\\?\{windir}\vela-verbatim.png"
        ))));
        // 普通用户目录（含尚不存在的中间目录）不受影响——不能把「另存为新
        // 文件夹」一并拦掉。
        let base = tmp_dir("write");
        assert!(!path_is_protected_for_write(
            &base.join("新建文件夹").join("shot.png")
        ));
        assert!(!path_is_protected_for_write(&base.join("shot.png")));
        // 解析不出真实位置（相对路径 / 空串）→ 按受保护处理。
        assert!(path_is_protected_for_write(std::path::Path::new(
            "relative-save.png"
        )));
        assert!(path_is_protected_for_write(std::path::Path::new("")));
        // 网络共享与本地保护目录不相交，且不能为了判断去 canonicalize 它
        //（那会发起 SMB 认证）→ 按「不受保护」处理（存到共享是正当操作）。
        assert!(!path_is_protected_for_write(std::path::Path::new(
            r"\\nas\share\shot.png"
        )));
        let _ = fs::remove_dir_all(&base);
    }

    /// P2-07：junction 指向应用数据目录时，词法闸看不见，真实路径复检必须拦下。
    #[test]
    fn destructive_fence_rechecks_real_path_behind_junction() {
        let base = tmp_dir("junction");
        let data = base.join("data");
        fs::create_dir_all(data.join("backups")).unwrap();
        fs::create_dir_all(data.join("operations")).unwrap();
        let protected = vec![data.clone()];
        // 真实目录本身：词法层已命中（保护目录表按组件前缀比较）。
        assert!(
            destructive_path_denied_with(&data.join("backups"), &protected).is_some(),
            "保护目录本体必须拒绝"
        );
        // 同名前缀的兄弟目录不受影响。
        let other = base.join("data-backup");
        fs::create_dir_all(other.join("backups")).unwrap();
        assert!(destructive_path_denied_with(&other.join("backups"), &protected).is_none());

        #[cfg(windows)]
        {
            let link = base.join("link");
            if !try_make_junction(&link, &data) {
                eprintln!("跳过 junction 围栏断言：当前环境不支持 mklink /J");
                let _ = fs::remove_dir_all(&base);
                return;
            }
            let sneaky = link.join("backups");
            assert!(
                crate::path_policy::lex(&sneaky).is_ok(),
                "词法层本就认不出 junction（这正是要补真实路径复检的原因）"
            );
            assert!(
                destructive_path_denied_with(&sneaky, &protected).is_some(),
                "junction 指向保护目录时真实路径复检必须拦下"
            );
            // 目标尚不存在（剪切落点形态）：父目录解析后仍命中。
            let ghost = link.join("operations").join("undo-1");
            assert!(
                destructive_path_denied_with(&ghost, &protected).is_some(),
                "保护目录下尚不存在的目标也必须拒绝"
            );
            // 反向：junction 指向普通目录时不受影响。
            let plain = base.join("plain");
            fs::create_dir_all(&plain).unwrap();
            let plain_link = base.join("plain-link");
            if try_make_junction(&plain_link, &plain) {
                assert!(
                    destructive_path_denied_with(&plain_link.join("a.txt"), &protected).is_none(),
                    "junction 指向普通目录时不应误伤"
                );
            }
        }
        let _ = fs::remove_dir_all(&base);
    }

    /// P3-07：删除围栏的形态用例（尾点 / 尾空格 / verbatim / UNC 管理员共享 /
    /// 不存在的目标）。
    #[test]
    fn destructive_fence_shapes_with_nonexistent_targets() {
        assert!(
            destructive_path_denied(std::path::Path::new(r"C:\Windows\vela-not-exist-inner.txt"))
                .is_none(),
            "系统目录里的具体文件（尚不存在）应放行"
        );
        for bad in [
            r"\\?\C:\Users\me\a.txt",
            r"C:\Users\me\a.txt.",
            r"C:\Users\me\a.txt ",
            r"C:\Users\me\..\a.txt",
            r"\\localhost\C$\Windows\System32",
        ] {
            assert!(
                destructive_path_denied(std::path::Path::new(bad)).is_some(),
                "形态必须拒绝: {bad}"
            );
        }
        // UNC 普通共享放行：不能因为「在共享上」就一律拒绝用户删自己的文件。
        assert!(
            destructive_path_denied(std::path::Path::new(r"\\nas\share\资料\a.txt")).is_none(),
            "普通 UNC 路径不应被围栏拦下"
        );
    }

    /// E16 破坏性围栏：裸根与系统关键目录拒绝；普通条目与深层系统目录内的
    /// 具体文件放行（围栏只拦「目录本体」级事故，不做全路径黑名单）。
    #[test]
    fn destructive_fence_denies_roots_and_critical_dirs() {
        for root in ["C:\\", "c:/", "\\\\.\\C:\\", "C:", "D:\\"] {
            let denied = destructive_path_denied(std::path::Path::new(root));
            assert!(denied.is_some(), "应拒绝盘根/根: {root} -> {denied:?}");
        }
        for crit in [
            "C:\\Windows",
            "C:\\windows\\system32\\",
            "C:\\Program Files",
            "C:\\Program Files (x86)",
        ] {
            let denied = destructive_path_denied(std::path::Path::new(crit));
            assert!(denied.is_some(), "应拒绝系统目录本体: {crit} -> {denied:?}");
        }
        // 普通条目（文件 / 用户目录 / 系统目录内的具体项）不受影响。
        for ok in [
            "C:\\Users\\me\\Desktop\\a.txt",
            "C:\\Users\\me",
            "D:\\资料",
            "C:\\Windows\\System32\\drivers\\etc\\hosts",
        ] {
            assert!(
                destructive_path_denied(std::path::Path::new(ok)).is_none(),
                "不应拦截普通路径: {ok}"
            );
        }
        assert!(destructive_path_denied(std::path::Path::new("")).is_some());
    }

    /// 第十一轮审查 Q-15：`..` 不得绕过围栏。此前
    /// `C:\Users\me\..\..\Windows` 能通过「有无 Normal 组件」检查，且归一化后
    /// `\windows` 前一字符是 `.` 而非 `:`，两个 CRITICAL 条件都不命中。
    #[test]
    fn destructive_fence_rejects_parent_dir_escapes() {
        for sneaky in [
            r"C:\Users\me\..\..\Windows",
            r"C:\Users\me\..\Program Files",
            r"C:\..\Windows",
            r"D:\资料\..\..\Windows\System32",
            r"C:\Users\me\Desktop\..\..",
        ] {
            let denied = destructive_path_denied(std::path::Path::new(sneaky));
            assert!(
                denied.is_some(),
                "含上级目录引用的路径必须拒绝: {sneaky} -> {denied:?}"
            );
        }
        // 反向确认：不含 `..` 的等价规范路径仍按原规则判定（未过度收紧）。
        assert!(
            destructive_path_denied(std::path::Path::new(r"C:\Windows")).is_some(),
            "规范写法的系统目录本体仍应拒绝"
        );
        assert!(
            destructive_path_denied(std::path::Path::new(r"C:\Users\me\Desktop\a.txt")).is_none(),
            "普通文件不受影响"
        );
    }

    /// P0-3：词法绕过（尾点 / 8.3 短名 / UNC 管理员共享 / verbatim / `.` 分量）
    /// 与「删掉应用自己的备份目录」都必须被拒绝。
    #[test]
    fn destructive_fence_blocks_lexical_bypasses_and_data_dir() {
        for sneaky in [
            r"C:\Windows.",
            r"C:\Windows. ",
            r"C:\WINDOW~1",
            r"C:\PROGRA~2",
            r"\\localhost\C$\Windows",
            r"\\localhost\C$\Windows\System32",
            r"\\?\C:\Windows",
            r"\\.\C:\Windows",
            r"C:\Windows\System32\.",
            r"C:\Users\me\.\..\Windows",
        ] {
            let denied = destructive_path_denied(std::path::Path::new(sneaky));
            assert!(denied.is_some(), "词法绕过必须拒绝: {sneaky} -> {denied:?}");
        }

        // 应用数据目录本体与任意子目录（备份 / 撤销栈 / 画廊 / 日志）。
        // 用合成列表调纯函数：不依赖测试机的 `%APPDATA%`。
        let protected = vec![
            std::path::PathBuf::from(r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk"),
            std::path::PathBuf::from(r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk-dev"),
        ];
        for denied_path in [
            r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk",
            r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk\backups",
            r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk\operations",
            r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk-dev\backups",
            r"c:\users\me\appdata\roaming\COM.CLEANROOM.FOCUSDESK\gallery",
            r"\\localhost\C$\Users\me\AppData\Roaming\com.cleanroom.focusdesk\backups",
        ] {
            let denied =
                destructive_path_denied_with(std::path::Path::new(denied_path), &protected);
            assert!(
                denied.is_some(),
                "应用数据目录必须拒绝: {denied_path} -> {denied:?}"
            );
        }

        // 反向确认：同名前缀的普通目录、系统目录里的具体文件、网络共享上的
        // 普通文件都不受影响。
        for ok in [
            r"C:\Users\me\AppData\Roaming\com.cleanroom.focusdesk-backup\a.txt",
            r"C:\Users\me\AppData\Roaming\OtherApp\backups",
            r"C:\Windows\System32\drivers\etc\hosts",
            r"\\nas\share\资料\a.txt",
            r"D:\资料\Windows",
        ] {
            assert!(
                destructive_path_denied_with(std::path::Path::new(ok), &protected).is_none(),
                "不应拦截普通路径: {ok}"
            );
        }
    }
}
