//

use std::sync::atomic::{AtomicBool, Ordering};

use md5::Md5;
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use ts_rs::TS;

use serde::Serialize;

use crate::command_result::{blocking_msg, CommandResult};

/// 单文件哈希上限（4 GiB）。超限直接报错而不是硬啃——4 GiB 的四种摘要
/// 大约要占用一个 blocking worker 一分钟以上，且前端只能原地等。
pub const MAX_HASH_BYTES: u64 = 4 * 1024 * 1024 * 1024;

/// 每读多少个 1MB 块检查一次取消标志（8 块 ≈ 8 MB，中断延迟可忽略）。
const CANCEL_CHECK_BLOCKS: u32 = 8;

/// 文件哈希结果（hex 小写）。bytes 用于组件展示体积。
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct FileHashes {
    pub md5: String,
    pub sha1: String,
    pub sha256: String,
    pub sha512: String,
    #[ts(type = "number")]
    pub bytes: u64,
}

/* RS-14 的取消登记由 `crate::job_registry` 统一持有：同一路径并发哈希各自
登记一个 JobHandle，互不影响；Drop 即摘除（含 `?` / panic 展开路径）。 */

/// 取消某个路径上**全部在飞**哈希。返回被置位的任务数。
///
/// 当前没有前端入口（不要求 UI）；留给后续「取消」按钮 / 退出期清理。
#[allow(dead_code)] // 预留的对外入口（尚无调用方）
pub fn cancel_path(path: &str) -> usize {
    crate::job_registry::cancel(path)
}

/// 取消全部在飞哈希（应用退出 / 用户放弃时用）。返回被置位的任务数。
///
/// P3-13：`lib.rs` 的 `run_exit_cleanup` 在退出前调用——否则 worker 会继续
/// 读盘到进程被终结。
pub fn cancel_all() -> usize {
    crate::job_registry::cancel_all()
}

/// 在飞任务数（诊断 / 单测用）。
#[allow(dead_code)] // 目前只有单测消费
pub fn inflight_count() -> usize {
    crate::job_registry::inflight_count()
}

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn human_gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
}

/// 体积预检（纯函数，单测覆盖）：超上限返回人话错误。
fn ensure_size_within_limit(len: u64) -> Result<(), String> {
    if len > MAX_HASH_BYTES {
        return Err(format!(
            "文件过大（{}），超过哈希上限 {}",
            human_gb(len),
            human_gb(MAX_HASH_BYTES)
        ));
    }
    Ok(())
}

//
#[allow(dead_code)] // 命令侧已改用可取消版本，单测仍消费本函数
pub fn hash_reader(r: impl std::io::Read) -> std::io::Result<FileHashes> {
    hash_reader_cancellable(r, &AtomicBool::new(false))
}

/// 同 [`hash_reader`]，但每 [`CANCEL_CHECK_BLOCKS`] 块检查一次取消标志；
/// 取消返回 `ErrorKind::Interrupted`（调用方据此给出「已取消」而非「读取失败」）。
pub fn hash_reader_cancellable(
    mut r: impl std::io::Read,
    cancel: &AtomicBool,
) -> std::io::Result<FileHashes> {
    let mut md5h = Md5::new();
    let mut sha1h = Sha1::new();
    let mut sha256h = Sha256::new();
    let mut sha512h = Sha512::new();
    let mut buf = vec![0u8; 1024 * 1024];
    let mut bytes: u64 = 0;
    let mut blocks: u32 = 0;
    loop {
        if blocks.is_multiple_of(CANCEL_CHECK_BLOCKS) && cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "已取消",
            ));
        }
        let n = r.read(&mut buf)?;
        if n == 0 {
            break;
        }
        // 流式上限兜底：metadata 与实际读取之间的窗口里文件可能被追加。
        bytes = bytes.saturating_add(n as u64);
        if bytes > MAX_HASH_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("文件超过哈希上限 {}", human_gb(MAX_HASH_BYTES)),
            ));
        }
        let chunk = &buf[..n];
        md5h.update(chunk);
        sha1h.update(chunk);
        sha256h.update(chunk);
        sha512h.update(chunk);
        blocks = blocks.wrapping_add(1);
    }
    Ok(FileHashes {
        md5: hex(&md5h.finalize()),
        sha1: hex(&sha1h.finalize()),
        sha256: hex(&sha256h.finalize()),
        sha512: hex(&sha512h.finalize()),
        bytes,
    })
}

#[tauri::command]
pub async fn hash_file(window: tauri::Window, path: String) -> CommandResult<FileHashes> {
    // R2-11：此前是布尔档 `require_trusted`，`snip` / `taskbar-net` 也能对任意
    // 绝对路径取四摘要，且错误文案区分「打开失败 / 超上限 / 读取失败」，可当
    // 文件存在性与体积的 oracle 用。唯一调用方 ConverterPane 在 widget-* 窗，
    // 收口到 `Cap::Ui` 无功能代价。
    crate::require_cap(&window, crate::Cap::Ui)?;
    /* 取消登记放在 `spawn_blocking` **之前**：池子忙时任务还在排队，此时
    用户点取消也要能生效（排队中的任务一开跑就看到标志）。守卫在命令返回
    （成功 / 失败 / 取消）时摘除登记。 */
    let cancel = crate::job_registry::register(&path);
    let flag = cancel.flag();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| e.to_string())`）。`result` 保持「先取值、
    // 再摘登记、最后返回」的顺序，取消守卫的存活期不变。
    let result = blocking_msg(move || -> Result<FileHashes, String> {
        let f = std::fs::File::open(&path).map_err(|e| format!("打开文件失败：{e}"))?;
        // RS-14：先按元数据判体积，别让 worker 白啃几十 GB。
        let len = f
            .metadata()
            .map_err(|e| format!("读取文件信息失败：{e}"))?
            .len();
        ensure_size_within_limit(len)?;
        hash_reader_cancellable(std::io::BufReader::new(f), &flag).map_err(|e| {
            if e.kind() == std::io::ErrorKind::Interrupted {
                "已取消".to_string()
            } else {
                format!("读取文件失败：{e}")
            }
        })
    })
    .await;
    drop(cancel);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_reader_matches_known_vectors() {
        // "abc" 的标准摘要向量（RFC 1321 / FIPS 180-4）。
        let r = hash_reader(&b"abc"[..]).unwrap();
        assert_eq!(r.md5, "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(r.sha1, "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            r.sha256,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            r.sha512,
            "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"
        );
        assert_eq!(r.bytes, 3);
    }

    #[test]
    fn hash_reader_empty_input() {
        let r = hash_reader(&b""[..]).unwrap();
        assert_eq!(r.md5, "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(r.bytes, 0);
    }

    #[test]
    fn hash_reader_multi_chunk_streaming() {
        // 跨多个 1MB 块的流：用重复模式数据验证分块喂摘要不丢字节。
        let chunk = vec![0xA5u8; 3 * 1024 * 1024 + 17];
        let r = hash_reader(&chunk[..]).unwrap();
        assert_eq!(r.bytes, chunk.len() as u64);
        // 与一次性内存摘要对照（sha2 独立重算）。
        let mut h = Sha256::new();
        h.update(&chunk);
        assert_eq!(r.sha256, hex(&h.finalize()));
    }

    #[test]
    fn size_limit_rejects_huge_files() {
        // RS-14：4 GiB 边界——等于上限放行，超一字节即报明确错误。
        assert!(ensure_size_within_limit(0).is_ok());
        assert!(ensure_size_within_limit(MAX_HASH_BYTES).is_ok());
        let err = ensure_size_within_limit(MAX_HASH_BYTES + 1).unwrap_err();
        assert!(err.contains("文件过大"), "错误文案应明确：{err}");
        assert!(err.contains("4.0 GB"), "错误文案应给出上限：{err}");
    }

    #[test]
    fn cancelled_hash_stops_early() {
        // 已置位的标志：第一块之前就退出，返回 Interrupted。
        let cancel = AtomicBool::new(true);
        let err = hash_reader_cancellable(&vec![0u8; 4 * 1024 * 1024][..], &cancel).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::Interrupted);
        assert_eq!(err.to_string(), "已取消");
    }

    #[test]
    fn cancel_ledger_registers_flags_and_cleans_up() {
        // 登记 → 按路径取消命中 → 守卫 Drop 后账本清空（不随调用次数增长）。
        // 合并成一条用例：账本是全局静态，并行的两条用例会互相看到对方的登记。
        let path = "Z:/rs14/ledger-test.bin";
        let a = crate::job_registry::register(path);
        assert!(inflight_count() >= 1);
        assert!(!a.is_cancelled());
        assert_eq!(cancel_path(path), 1);
        assert!(a.is_cancelled());
        // 同路径再登记一个（并发哈希同一文件）：cancel_path 命中两条。
        let b = crate::job_registry::register(path);
        assert_eq!(cancel_path(path), 2);
        assert!(b.is_cancelled());
        // cancel_all 覆盖全部在飞任务。
        let c = crate::job_registry::register("Z:/rs14/other.bin");
        assert!(cancel_all() >= 3);
        assert!(c.is_cancelled());
        drop(a);
        drop(b);
        drop(c);
        // 摘除后再取消同一路径不再命中（全局表里可能有并行用例的登记）。
        assert_eq!(cancel_path(path), 0);
    }
}
