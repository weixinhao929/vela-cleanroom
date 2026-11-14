//! DPAPI 凭据加解密（Windows 当前用户 scope）——公共模块。
//!
//! 从 email.rs 提取（C-5）：IMAP 密码与 Todoist API token 是同级别凭据，
//! 加解密逻辑只保留一份。加密值带 `dpapi:` 前缀（base64），读取时按前缀识别。
//!
//! 安全口径（E-3，沿 email.rs 原实现，勿在此处放松）：
//!  - 仅 Windows 真加密；其它平台原样返回（本项目只发布 Windows 包）；
//!  - 解密只认 `dpapi:` 前缀——非前缀值（含旧版明文）一律返回空串，
//!    防篡改恢复包夹带明文口令直通；
//!  - 解密失败同样返回空串，由调用方按「未配置 / 失效」拒绝。
//!
//! 明文只在 Rust 侧按需解密，永不下发 webview。

/// DPAPI 加密（仅 Windows；其它平台原样返回——本项目只发布 Windows 包）。
pub fn protect_secret(plain: &str) -> Result<String, String> {
    #[cfg(windows)]
    {
        use base64::Engine as _;
        use windows::Win32::Security::Cryptography::{CryptProtectData, CRYPT_INTEGER_BLOB};
        let bytes = plain.as_bytes();
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        // SAFETY: in/out blob 按 API 契约初始化；LocalFree 由 API 文档要求。
        unsafe {
            CryptProtectData(&in_blob, None, None, None, None, 0, &mut out_blob)
                .map_err(|e| format!("凭据加密失败: {e}"))?;
        }
        let enc = unsafe {
            std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec()
        };
        unsafe {
            windows::Win32::Foundation::LocalFree(Some(windows::Win32::Foundation::HLOCAL(
                out_blob.pbData as *mut _,
            )));
        }
        Ok(format!(
            "dpapi:{}",
            base64::engine::general_purpose::STANDARD.encode(enc)
        ))
    }
    #[cfg(not(windows))]
    {
        // 第十一轮审查 Q-19：项目只发布 Windows 包，此分支仅为本地开发/CI 兜底。
        // 但若有人在 Linux/macOS 上跑集成测试，凭据会**明文**落进 settings 表——
        // 而这类环境的产物通常不会进分发链，风险有限；显式 warn 让「测试库里出现
        // 明文 token」这件事不再是无声发生的。
        log::warn!("dpapi: 非 Windows 平台，secret 以明文存储（仅限开发/测试环境）");
        Ok(plain.to_string())
    }
}

/// DPAPI 解密：仅解密带 `dpapi:` 前缀的值。
/// N-3(P3) 文档更正：**非** dpapi 值不会「原样返回」——E-3 安全决策是 Windows
/// 上丢弃旧版明文返回空串（防篡改恢复包夹带明文口令直通），与下方实现一致。
/// 解密失败也返回空串；空凭据随后在调用方被「未配置」明确拒绝，不再以空值
/// 静默放行。旧版明文存量用户需重输一次。
pub fn unprotect_secret(stored: &str) -> String {
    #[cfg(windows)]
    if let Some(b64) = stored.strip_prefix("dpapi:") {
        use base64::Engine as _;
        use windows::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};
        let Ok(enc) = base64::engine::general_purpose::STANDARD.decode(b64) else {
            log::error!("dpapi: invalid base64");
            return String::new();
        };
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: enc.len() as u32,
            pbData: enc.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        // SAFETY: 同 protect_secret。
        unsafe {
            if CryptUnprotectData(&in_blob, None, None, None, None, 0, &mut out_blob).is_err() {
                log::error!("dpapi: decrypt failed");
                return String::new();
            }
        }
        let plain = unsafe {
            let slice =
                std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
            windows::Win32::Foundation::LocalFree(Some(windows::Win32::Foundation::HLOCAL(
                out_blob.pbData as *mut _,
            )));
            slice
        };
        return String::from_utf8_lossy(&plain).into_owned();
    }
    #[cfg(not(windows))]
    {
        // Non-Windows builds store plaintext (protect_secret is a no-op), so
        // round-trip it unchanged.
        return stored.to_string();
    }
    // E-3: on Windows, any non-`dpapi:` value is legacy plaintext. A tampered
    // restore could smuggle a plaintext secret into the settings table and have
    // it silently accepted here — do not hand it back to the webview.
    log::warn!("dpapi: non-dpapi value ignored (legacy plaintext unsupported)");
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 加解密往返（Windows 上真加密；其它平台为恒等变换，同样成立）。
    #[test]
    fn round_trip() {
        let enc = protect_secret("sk-1234567890").expect("encrypt");
        assert_ne!(enc, "sk-1234567890");
        assert_eq!(unprotect_secret(&enc), "sk-1234567890");
    }

    /// 非 dpapi 前缀（含旧版明文）一律空串——E-3 口径不容篡改包直通。
    #[test]
    fn non_prefixed_value_is_dropped() {
        assert_eq!(unprotect_secret("legacy-plaintext"), "");
        assert_eq!(unprotect_secret(""), "");
    }

    /// base64 损坏的密文不解挂、返回空串。
    #[test]
    fn corrupt_base64_returns_empty() {
        assert_eq!(unprotect_secret("dpapi:!!!not-base64!!!"), "");
    }
}
