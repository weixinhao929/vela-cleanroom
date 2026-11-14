//! 更新生命周期：latest tag 探测（GitHub API 配额用尽时的 302 兜底）、
//! 安装包下载（流式 SHA-256 + 进度事件 + 一次性安装票据）、静默安装。
//!
//! 准入顺序（协议 → 主机 → 签名证据 → 版本下限）不在这里，见
//! `crate::update_admission`；本模块只负责网络与落盘。

use serde::Serialize;
use tauri::Emitter;
use ts_rs::TS;

use super::network::{
    fetch_guarded, host_allowed, host_of, is_github_official_host, location_header,
    reject_private_target, FetchSpec,
};
use super::{configured_update_host, digest_hex};
use crate::command_result::{blocking_msg, CommandResult};

//
fn update_stage_dir() -> std::path::PathBuf {
    #[cfg(windows)]
    {
        use windows::Win32::System::Com::CoTaskMemFree;
        use windows::Win32::UI::Shell::{
            FOLDERID_Downloads, SHGetKnownFolderPath, KNOWN_FOLDER_FLAG,
        };
        // SAFETY: 只读查询已知文件夹路径；PWSTR 指向 shell 分配的 NUL 结尾
        // 宽字符串，as_wide 内部按 NUL 定界读取，CoTaskMemFree 释放分配。
        if let Ok(wide) =
            unsafe { SHGetKnownFolderPath(&FOLDERID_Downloads, KNOWN_FOLDER_FLAG(0), None) }
        {
            let path = unsafe { String::from_utf16_lossy(wide.as_wide()) };
            unsafe { CoTaskMemFree(Some(wide.as_ptr() as *const core::ffi::c_void)) };
            if !path.is_empty() {
                return std::path::PathBuf::from(path).join("Vela-update");
            }
        }
    }
    std::env::var_os("USERPROFILE")
        .map(|p| {
            std::path::PathBuf::from(p)
                .join("Downloads")
                .join("Vela-update")
        })
        .unwrap_or_else(|| std::env::temp_dir().join("vela-update"))
}
//
#[tauri::command]
pub async fn resolve_latest_tag(
    window: tauri::Window,
    url: String,
) -> CommandResult<Option<String>> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    reject_private_target(&url)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        // 只做首跳（`follow: 0`）：Location 本身就是答案（tag 在路径里），
        // 不跟随——但仍然走同一套「逐跳守卫 + 客户端口径」的原语。
        let resp = fetch_guarded(
            &url,
            &FetchSpec {
                follow: 0,
                ..FetchSpec::get(std::time::Duration::from_secs(30))
            },
            &reject_private_target,
        )?;
        if !resp.status().is_redirection() {
            // 非 302（仓库无 Release / 页面改版 / 已是最终响应）：不算错误，
            // 返回 None 让前端回落到原错误展示。
            return Ok(None);
        }
        let loc = location_header(&resp).ok_or_else(|| format!("HTTP {}", resp.status()))?;
        Ok(extract_release_tag(loc))
    })
    .await
}

/// 从（绝对或相对的）Location 值中提取 `releases/tag/<name>` 的 tag；
/// `<name>` 截到下一个 `/`、`?` 或 `#`，空串视为无效。
fn extract_release_tag(loc: &str) -> Option<String> {
    let pos = loc.find("/releases/tag/")?;
    let rest = &loc[pos + "/releases/tag/".len()..];
    let tag = rest.split(['/', '?', '#']).next()?.trim();
    if tag.is_empty() {
        None
    } else {
        Some(tag.to_string())
    }
}
/// 计算字节串的 SHA-256 十六进制摘要（64 个小写字母数字）。仅测试使用
/// （生产路径已全部改为流式 hasher）。
#[cfg(test)]
fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    digest_hex(&Sha256::digest(bytes))
}

#[derive(Serialize, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub notes: String,
}

/// E-8：velatap.dll 完整性诊断——分发 DLL 与已解包副本的 SHA-256，供设置页
/// 诊断区展示并与发布侧 SHA256SUMS 人工比对（安装包未签名期间的用户侧
/// 校验通道）。运行时注入链另有 §5.4 的解包哈希校验，此处只读不判定。
#[derive(Serialize, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct VelatapDigest {
    pub bundled_path: Option<String>,
    pub bundled_sha256: Option<String>,
    pub unpacked_path: Option<String>,
    pub unpacked_sha256: Option<String>,
    pub unpacked_matches_bundled: bool,
}
#[tauri::command]
pub async fn get_velatap_digest(window: tauri::Window) -> CommandResult<VelatapDigest> {
    // 安装路径 + 文件哈希属敏感面，仅设置窗可读（C-19 口径）。
    crate::require_settings_window(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(|| {
        use sha2::{Digest, Sha256};
        let sha256_hex = |p: &std::path::Path| -> Option<String> {
            let bytes = std::fs::read(p).ok()?;
            let digest = Sha256::digest(&bytes);
            Some(digest.iter().map(|b| format!("{b:02x}")).collect())
        };
        let show = |p: &std::path::Path| p.to_string_lossy().into_owned();
        let bundled = crate::taskbar::injector::locate_dll();
        let (bundled_path, bundled_sha256) = match &bundled {
            Some(p) => (Some(show(p)), sha256_hex(p)),
            None => (None, None),
        };
        // 已解包副本：tap 根下最新的 <hash>/velatap.dll（可能多版本并存，
        // 取修改时间最新一份——旧 explorer 进程占用的旧目录无诊断意义）。
        let mut unpacked: Option<(std::path::PathBuf, String)> = None;
        if let Ok(entries) = std::fs::read_dir(crate::taskbar::injector::tap_root()) {
            for e in entries.flatten() {
                let dll = e.path().join("velatap.dll");
                let Ok(meta) = std::fs::metadata(&dll) else {
                    continue;
                };
                if !meta.is_file() {
                    continue;
                }
                let mtime = meta.modified().ok();
                let better = unpacked
                    .as_ref()
                    .and_then(|(p, _)| std::fs::metadata(p).and_then(|m| m.modified()).ok())
                    .is_none_or(|prev| mtime.is_some_and(|t| t > prev));
                if better {
                    if let Some(hex) = sha256_hex(&dll) {
                        unpacked = Some((dll, hex));
                    }
                }
            }
        }
        let (unpacked_path, unpacked_sha256) = match unpacked {
            Some((p, hex)) => (Some(show(&p)), Some(hex)),
            None => (None, None),
        };
        let unpacked_matches_bundled = match (&bundled_sha256, &unpacked_sha256) {
            (Some(a), Some(b)) => a == b,
            _ => false,
        };
        Ok(VelatapDigest {
            bundled_path,
            bundled_sha256,
            unpacked_path,
            unpacked_sha256,
            unpacked_matches_bundled,
        })
    })
    .await
}
/// 本地版本状态快照（原 check_updates，E-19 改名：占位实现不联网，旧名暗示
/// 「检查更新」会误导调用方/读者以为发生了网络查询）。真实部署后此命令查询
/// release 端点并驱动 `tauri-plugin-updater`；当前返回打包版本与「已是最新」，
/// 让设置页有一个可用的实时视图。网络链路由 update-flow 的
/// resolve_latest_tag/download_update 承担。
#[tauri::command]
pub fn get_update_info(window: tauri::Window) -> Result<UpdateInfo, String> {
    crate::require_trusted(&window)?;
    let current = env!("CARGO_PKG_VERSION").to_string();
    Ok(UpdateInfo {
        current_version: current.clone(),
        latest_version: current,
        has_update: false,
        notes: "已是最新版本".to_string(),
    })
}
//
#[tauri::command]
pub async fn download_update(
    window: tauri::Window,
    app: tauri::AppHandle,
    url: String,
    expected_sha256: Option<String>,
) -> CommandResult<String> {
    // P1（审计修复）：RCE 级命令必须与全库其它高危命令一致地挂窗口闸门
    // （C-7/C-8 的收口漏网之鱼）。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // E-7（审查修复）+ P0-2（深度审查修复）：无签名清单**一律拒绝**（fail-closed）。
    // 早期保留的 `allow_unsigned_sidecar=true` 旁路已删除：它跳过整条签名链，
    // 而前端从不传 true——这条路径只服务于攻击者，没有产品收益。旧 Release
    // 由前端引导手动下载。在下载开始前拒绝，不白白拉取整包。
    let expected_sha = expected_sha256
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or_else(|| {
            "该版本早于签名机制，出于安全不再提供自动回滚/自动更新（缺少签名校验清单；如需安装请手动下载）"
                .to_string()
        })?;
    // 格式先校验：非法哈希没有必要先消费验签证据、再拉几百 MB 才失败。
    if expected_sha.len() != 64 || !expected_sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("清单携带的 SHA-256 格式无效".to_string().into());
    }
    let expected_sha = expected_sha.to_ascii_lowercase();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        // C-3：下载地址的 host 必须与用户配置的更新源同域（或为其子域）。
        // fail-closed：更新源未配置（或读取失败）时直接拒绝，而不是跳过校验。
        let allowed =
            configured_update_host(&app).ok_or_else(|| "未配置更新源，拒绝下载".to_string())?;
        // P1（审计修复）：每一跳重定向都重新执行"内网拒绝 + 同域校验"，
        // 防止受信更新源上的开放重定向把下载（及 .sha256 清单）引到任意主机。
        let guard = |u: &str| -> Result<(), String> {
            reject_private_target(u)?;
            let h = host_of(u).ok_or_else(|| "下载地址无效".to_string())?;
            if !host_allowed(&h, &allowed)
                && !(allowed == "github.com" && is_github_official_host(&h))
            {
                return Err(format!(
                    "下载地址域名 {h} 不在更新源域 {allowed} 允许范围内"
                ));
            }
            Ok(())
        };
        // D-1 / C-3 / T-5：https → 主机 → 签名证据 → 版本下限的顺序收在
        // update_admission；证据消费仍在下载发起前（失败后需重新检查）。
        let admitted = crate::update_admission::admit(
            crate::update_admission::AdmissionInput {
                url: &url,
                expected_sha256: &expected_sha,
                current_version: env!("CARGO_PKG_VERSION"),
                allowed_host: &allowed,
                allow_github: true,
            },
            crate::update_sig::take_verified_manifest,
        )?;
        let verified_version = admitted.verified_version;
        let resp = fetch_guarded(
            &url,
            &FetchSpec::get(std::time::Duration::from_secs(600)),
            &guard,
        )?;
        if !resp.status().is_success() {
            return Err(format!("下载失败：HTTP {}", resp.status()));
        }

        // 从响应头或 URL 推断文件名，默认升级安装包。服务器返回的 filename
        // 不可信（`..\evil.exe`、绝对路径、分隔符都会写到目录之外），由
        // update_admission::safe_filename 收敛为纯文件名。
        let raw_name = resp
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| {
                s.split(';')
                    .find_map(|p| p.trim().strip_prefix("filename="))
                    .map(|f| f.trim_matches('"').to_string())
            });
        let filename = crate::update_admission::safe_filename(raw_name.as_deref(), &url);

        let dir = update_stage_dir();
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败：{e}"))?;
        // C-18：临时目录只保留最新一份安装包，下载前清理旧文件，避免多次更新
        // 后数百 MB 的旧安装包无限累积（上次下载的安装包此刻已安装或已失效）。
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() {
                    let _ = std::fs::remove_file(p);
                }
            }
        }
        let dest = dir.join(&filename);
        // C11：下载落点统一走 path_policy——文件名形态 + 必须直系于目标目录。
        // 此前这里单独判「单组件 + parent 相等」，与 update_admission 的文件名
        // 形态、files.rs 的围栏各成一套口径（`..`/8.3/尾点/verbatim 规则漂移）。
        if crate::path_policy::check_in_dir(&dest, &dir, crate::path_policy::Use::DownloadDest)
            .is_err()
        {
            return Err("非法的下载文件名".to_string());
        }

        let total = resp.content_length().unwrap_or(0);
        let mut written: u64 = 0;
        let mut out = std::fs::File::create(&dest).map_err(|e| format!("创建文件失败：{e}"))?;
        // C-3 + P2（审计修复）：SHA-256 改为边下载边流式计算，替代此前
        // "整包读入内存再哈希"（数百 MB 安装包会瞬时占满 RAM 两份）。
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        {
            use std::io::{Read, Write};
            let mut reader = resp;
            let mut buf = [0u8; 64 * 1024];
            // 进度事件节流：64KB 一发 → 200MB 安装包要发 3000+ 次广播事件，
            // 每次都序列化并推给所有 webview，形成事件洪峰。改为整 MB 或
            // 百分比变化才上报，事件量降到百级以内，进度条仍平滑。
            let mut last_emit_mb: u64 = u64::MAX;
            let mut last_emit_percent: u64 = u64::MAX;
            loop {
                let n = reader
                    .read(&mut buf)
                    .map_err(|e| format!("读取响应失败：{e}"))?;
                if n == 0 {
                    break;
                }
                out.write_all(&buf[..n])
                    .map_err(|e| format!("写入失败：{e}"))?;
                hasher.update(&buf[..n]);
                written += n as u64;
                let mb = written / (1024 * 1024);
                let percent = (written * 100).checked_div(total).unwrap_or(0);
                if mb != last_emit_mb || percent != last_emit_percent {
                    last_emit_mb = mb;
                    last_emit_percent = percent;
                    // D-9：仅设置窗口（UpdatePage）消费，定向投递避免广播到所有 widget 窗口。
                    let _ = app.emit_to("settings", "update:progress", (written, total));
                }
            }
        }
        let _ = app.emit_to(
            "settings",
            "update:progress-done",
            dest.to_string_lossy().to_string(),
        );

        // C-3 + D-1 + E-7 + T-5：下载完成后立刻比对 SHA-256。期望哈希来自
        // 「已通过 Ed25519 签名验证的 manifest」（update_sig.rs，锚定到离线
        // 公钥，源被攻破也无法伪造），且能走到这里必然已命中后端验签登记的
        // 资产清单（上方 T-5 绑定检查）。无期望哈希的 sidecar 兜底路径已在
        // P0-2 一并删除——同源清单只防损坏不防投毒。比对失败删除安装包并报错。
        let expected = expected_sha.clone();
        let actual = digest_hex(&hasher.finalize());
        if !expected.eq_ignore_ascii_case(&actual) {
            let _ = std::fs::remove_file(&dest);
            return Err(format!("SHA-256 校验失败：期望 {expected}，实际 {actual}"));
        }
        //
        crate::storage_util::write_text_atomic(
            std::path::Path::new(&format!("{}.sha256", dest.display())),
            &actual,
        )
        .map_err(|e| format!("写入校验清单失败：{e}"))?;
        // P0-2：登记一次性安装票据。install_update 只认这张票——暂存目录里
        // 预置的 exe + 自洽 sidecar 不再可执行。
        crate::update_sig::record_install_ticket(
            &dest.to_string_lossy(),
            &actual,
            &verified_version,
        );

        Ok(dest.to_string_lossy().to_string())
    })
    .await
}
/// 静默运行已下载的 NSIS 安装器（/S），随后退出应用。
///
/// 安装器可能运行数分钟；`wait()` 必须 spawn_blocking，否则同步命令会在
/// 主线程上等到安装结束。CREATE_NO_WINDOW 隐藏安装窗口闪烁，完成后请求
/// 退出整个应用，新版本随即启动。
#[tauri::command]
pub async fn install_update(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
) -> CommandResult<()> {
    // P1（审计修复）：与 download_update 同理，静默执行安装器的命令必须挂
    // 窗口闸门（C-7/C-8 收口的漏网之鱼）。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        #[cfg(windows)]
        {
            // path 完全来自 webview 参数：页面一旦被注入即可让本进程以 /S
            // 静默执行任意可执行文件。只接受位于下载暂存目录内、扩展名为
            // .exe 的文件。
            let dir = update_stage_dir();
            let canonical_dir = dir
                .canonicalize()
                .map_err(|_| "更新目录不存在".to_string())?;
            let canonical_path = std::path::Path::new(&path)
                .canonicalize()
                .map_err(|_| "安装包不存在".to_string())?;
            if !canonical_path.starts_with(&canonical_dir) {
                return Err("拒绝执行更新目录之外的文件".to_string());
            }
            if !canonical_path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
            {
                return Err("仅支持 .exe 安装包".to_string());
            }
            // P0-2：安装能力绑定「本进程刚下载并验过的那个文件」。
            // 目录门控只能保证「在暂存目录内」，挡不住受信 webview 先
            // `transfer_into_dir` 塞入 evil.exe + evil.exe.sha256 再调本命令
            // ——那是一条完全绕过 Ed25519 的静默 RCE 路径。票据在
            // download_update 验签、验版本、比对 SHA-256 全部通过后才登记，
            // 且取走即消费（同一份下载只能安装一次）。
            let ticket = crate::update_sig::take_install_ticket(&canonical_path.to_string_lossy())
                .ok_or_else(|| {
                    "安装包不是本次运行下载并校验的文件（或票据已过期/已使用），拒绝安装"
                        .to_string()
                })?;
            // 纵深防御：票据上的版本下限再判一次（票据 TTL 内当前版本不会变，
            // 但这条断言让「票据 + 降级包」的组合也走不通）。
            let current_version = env!("CARGO_PKG_VERSION");
            if !crate::update_sig::version_gt(&ticket.version, current_version) {
                return Err(format!(
                    "拒绝降级安装：清单版本 {} 不高于当前版本 {current_version}",
                    ticket.version
                ));
            }
            // C-3：执行前重算文件摘要，与票据里的 SHA-256 复核。
            // 防御"下载完成 → 安装执行"之间安装包被替换的时间窗。
            // P2（审计修复）：流式读取，不把数百 MB 安装包整读进内存。
            use sha2::{Digest, Sha256};
            let mut hasher = Sha256::new();
            let mut file =
                std::fs::File::open(&canonical_path).map_err(|e| format!("读取安装包失败：{e}"))?;
            {
                use std::io::Read;
                let mut buf = [0u8; 256 * 1024];
                loop {
                    let n = file
                        .read(&mut buf)
                        .map_err(|e| format!("读取安装包失败：{e}"))?;
                    if n == 0 {
                        break;
                    }
                    hasher.update(&buf[..n]);
                }
            }
            let actual = digest_hex(&hasher.finalize());
            if ticket.sha256 != actual {
                return Err(format!(
                    "安装包完整性校验失败：期望 {}，实际 {actual}",
                    ticket.sha256
                ));
            }
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            // 安装器要覆盖的正是本进程的映像：不能在这里 wait() 等它完成——
            // NSIS 静默模式发现 Vela 仍在运行会直接杀进程，RunEvent::Exit 的
            // 清理（任务栏还原、落盘）全部跳过。正确顺序是启动成功后立即
            // 走正常退出流程把控制权交给安装器。
            std::process::Command::new(&canonical_path)
                .arg("/S")
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map_err(|e| format!("启动安装器失败：{e}"))?;
            // 安装器已接管，允许退出并请求关闭整个应用。
            crate::ALLOW_EXIT.store(true, std::sync::atomic::Ordering::SeqCst);
            app.exit(0);
            Ok(())
        }
        #[cfg(not(windows))]
        {
            let _ = path;
            Err("自动安装仅支持 Windows 安装包".to_string())
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_hex_matches_known_vector() {
        // sha256("abc") == ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
    #[test]
    fn extract_release_tag_parses_location_forms() {
        // 绝对地址（GitHub 实际返回形态）。
        assert_eq!(
            extract_release_tag("https://github.com/user/vela/releases/tag/v0.2.0"),
            Some("v0.2.0".into())
        );
        // 相对地址。
        assert_eq!(
            extract_release_tag("/user/vela/releases/tag/1.2.3"),
            Some("1.2.3".into())
        );
        // tag 后带查询串 / 锚点 / 多余路径段。
        assert_eq!(
            extract_release_tag("https://github.com/u/r/releases/tag/v1.0.0?foo=1"),
            Some("v1.0.0".into())
        );
        assert_eq!(
            extract_release_tag("https://github.com/u/r/releases/tag/v1.0.0#anchor"),
            Some("v1.0.0".into())
        );
        // 无 tag 段 / 空 tag → None。
        assert_eq!(extract_release_tag("https://github.com/u/r/releases"), None);
        assert_eq!(
            extract_release_tag("https://github.com/u/r/releases/tag/"),
            None
        );
        assert_eq!(extract_release_tag("https://example.com/other"), None);
    }
}
