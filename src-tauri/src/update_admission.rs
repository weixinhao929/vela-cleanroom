//! 更新下载准入：协议 → 目标主机 → 签名证据 → 版本下限，顺序在这里；
//! handler 只保留窗口闸门、网络与落盘。把该顺序收进模块后，四条拒绝规则
//! 可以脱离 Tauri/网络单测（清单消费与主机策略注入）。

use crate::system_integration::{
    host_allowed, host_of, is_github_official_host, reject_private_target,
};
use crate::update_sig::version_gt;

pub struct AdmissionInput<'a> {
    pub url: &'a str,
    pub expected_sha256: &'a str,
    pub current_version: &'a str,
    /// 用户配置的更新源 host。
    pub allowed_host: &'a str,
    /// 更新源为 github.com 时放行官方 Release 资产域。
    pub allow_github: bool,
}

#[derive(Debug)]
pub struct Admitted {
    pub verified_version: String,
}

/// 准入判定。`take_manifest` 只在协议与主机检查通过后调用（消费即移除）。
pub fn admit(
    input: AdmissionInput<'_>,
    take_manifest: impl FnOnce(&str, &str) -> Option<String>,
) -> Result<Admitted, String> {
    if !input.url.starts_with("https://") {
        return Err("更新链仅支持 https 链接（D-1：http 源已停用）".to_string());
    }
    reject_private_target(input.url)?;
    let host = host_of(input.url).ok_or_else(|| "下载地址无效".to_string())?;
    if !host_allowed(&host, input.allowed_host)
        && !(input.allow_github && is_github_official_host(&host))
    {
        return Err(format!(
            "下载地址域名 {host} 不在更新源域 {} 允许范围内",
            input.allowed_host
        ));
    }
    let verified_version = take_manifest(input.url, input.expected_sha256).ok_or_else(|| {
        "缺少有效的签名清单证据（未验证、已过期或已被使用），请重新检查更新后再下载".to_string()
    })?;
    if !version_gt(&verified_version, input.current_version) {
        return Err(format!(
            "拒绝降级安装：清单版本 {verified_version} 不高于当前版本 {}",
            input.current_version
        ));
    }
    Ok(Admitted { verified_version })
}

/// 从 Content-Disposition / URL 得到安全的单文件名。服务器给的 filename
/// 不可信：`../evil.exe`、绝对路径或带分隔符的名字一律回退默认名。
pub fn safe_filename(raw_name: Option<&str>, url: &str) -> String {
    let raw = raw_name.unwrap_or_else(|| {
        url.rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("Vela-update.exe")
    });
    std::path::Path::new(raw)
        .file_name()
        .and_then(|f| f.to_str())
        .map(str::trim)
        .filter(|f| !f.is_empty() && *f != "." && *f != "..")
        .unwrap_or("Vela-update.exe")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn input<'a>(url: &'a str, version: &'a str) -> AdmissionInput<'a> {
        AdmissionInput {
            url,
            expected_sha256: SHA,
            current_version: version,
            allowed_host: "example.com",
            allow_github: true,
        }
    }

    #[test]
    fn rejects_non_https() {
        let err = admit(input("http://example.com/a.exe", "0.4.4"), |_, _| {
            Some("0.4.5".into())
        })
        .unwrap_err();
        assert!(err.contains("https"));
    }

    #[test]
    fn rejects_private_target() {
        let err = admit(input("https://127.0.0.1/a.exe", "0.4.4"), |_, _| {
            Some("0.4.5".into())
        })
        .unwrap_err();
        assert!(!err.is_empty());
    }

    #[test]
    fn rejects_host_outside_allowlist_before_consuming_manifest() {
        let consumed = Cell::new(false);
        let err = admit(input("https://evil.test/a.exe", "0.4.4"), |_, _| {
            consumed.set(true);
            Some("0.4.5".into())
        })
        .unwrap_err();
        assert!(err.contains("不在更新源域"));
        assert!(!consumed.get(), "主机不通过时不得消费签名证据");
    }

    #[test]
    fn allows_github_official_cdn_when_source_is_github() {
        let mut req = input("https://objects.githubusercontent.com/a.exe", "0.4.4");
        req.allowed_host = "github.com";
        assert_eq!(
            admit(req, |_, _| Some("0.4.5".into()))
                .expect("官方 CDN 应放行")
                .verified_version,
            "0.4.5"
        );
    }

    #[test]
    fn rejects_missing_manifest() {
        let err = admit(input("https://example.com/a.exe", "0.4.4"), |_, _| None).unwrap_err();
        assert!(err.contains("签名清单证据"));
    }

    #[test]
    fn rejects_downgrade_and_same_version() {
        for version in ["0.4.4", "0.4.3"] {
            let err = admit(input("https://example.com/a.exe", "0.4.4"), |_, _| {
                Some(version.into())
            })
            .unwrap_err();
            assert!(err.contains("拒绝降级安装"), "{version} 应被拒绝");
        }
    }

    #[test]
    fn accepts_newer_verified_manifest() {
        assert_eq!(
            admit(input("https://example.com/a.exe", "0.4.4"), |url, sha| {
                assert_eq!(url, "https://example.com/a.exe");
                assert_eq!(sha, "a".repeat(64));
                Some("0.4.5".into())
            })
            .expect("更高版本应通过")
            .verified_version,
            "0.4.5"
        );
    }

    #[test]
    fn safe_filename_strips_traversal_and_falls_back() {
        assert_eq!(
            safe_filename(Some("../evil.exe"), "https://example.com/x"),
            "evil.exe"
        );
        assert_eq!(
            safe_filename(Some(".."), "https://example.com/x"),
            "Vela-update.exe"
        );
        assert_eq!(
            safe_filename(Some("  "), "https://example.com/x"),
            "Vela-update.exe"
        );
        assert_eq!(
            safe_filename(None, "https://example.com/pkg/Vela-0.4.5.exe"),
            "Vela-0.4.5.exe"
        );
        assert_eq!(
            safe_filename(None, "https://example.com/pkg/"),
            "Vela-update.exe"
        );
    }
}
