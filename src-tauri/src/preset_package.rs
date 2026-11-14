//

use std::collections::HashSet;
use std::io::{Read, Write};

use crate::command_result::{blocking_msg, CommandResult};

const MAX_ENTRIES: usize = 8;
const MAX_ENTRY_BYTES: u64 = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 8 * 1024 * 1024;
const ENTRY_MANIFEST: &str = "manifest.json";
const ENTRY_PRESETS: &str = "presets.json";

/// 组装预设包（纯函数）：manifest + presets 两个条目，deflate 压缩。
pub fn build_package(presets_json: &str) -> Result<Vec<u8>, String> {
    let manifest = serde_json::json!({
        "format": "vela-style-presets",
        "version": 1,
        "count": serde_json::from_str::<serde_json::Value>(presets_json)
            .ok()
            .and_then(|v| v.as_array().map(|a| a.len()))
            .unwrap_or(0),
    })
    .to_string();
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut buf);
        let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        zip.start_file(ENTRY_MANIFEST, opts)
            .map_err(|e| format!("写入 manifest 失败：{e}"))?;
        zip.write_all(manifest.as_bytes())
            .map_err(|e| format!("写入 manifest 失败：{e}"))?;
        zip.start_file(ENTRY_PRESETS, opts)
            .map_err(|e| format!("写入预设失败：{e}"))?;
        zip.write_all(presets_json.as_bytes())
            .map_err(|e| format!("写入预设失败：{e}"))?;
        zip.finish().map_err(|e| format!("收尾压缩包失败：{e}"))?;
    }
    Ok(buf.into_inner())
}

/// 读取并校验预设包（纯函数）：通过全部防线后返回 presets.json 文本。
pub fn read_package(bytes: &[u8]) -> Result<String, String> {
    let cursor = std::io::Cursor::new(bytes);
    let mut zip = zip::ZipArchive::new(cursor).map_err(|e| format!("不是有效的压缩包：{e}"))?;
    if zip.len() > MAX_ENTRIES {
        return Err(format!("条目过多（>{MAX_ENTRIES}）"));
    }
    let mut names: HashSet<String> = HashSet::new();
    let mut total: u64 = 0;
    let mut manifest: Option<String> = None;
    let mut presets: Option<String> = None;
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(|e| format!("读取条目失败：{e}"))?;
        // 白名单：扁平文件名，且只认两个已知条目。
        let name = entry.name().to_string();
        if name.contains('/') || name.contains('\\') || name.contains("..") {
            return Err(format!("拒绝嵌套路径条目：{name}"));
        }
        if name != ENTRY_MANIFEST && name != ENTRY_PRESETS {
            return Err(format!("拒绝未知条目：{name}"));
        }
        if !names.insert(name.clone()) {
            return Err(format!("重复条目：{name}"));
        }
        if entry.is_dir() {
            return Err(format!("拒绝目录条目：{name}"));
        }
        // symlink / reparse point（不解压也拒，纵深防御）。
        #[cfg(unix)]
        if entry
            .unix_mode()
            .map(|m| m & 0o170000 == 0o120000)
            .unwrap_or(false)
        {
            return Err(format!("拒绝符号链接条目：{name}"));
        }
        // RD-01：`entry.size()` 是 ZIP 中央目录里的 `uncompressed_size`，由打包者
        // 自己填写——伪造成 0 就能绕过单条上限，而解压链只对**压缩后**字节
        // 做 take（zip 2.4.2 `find_content`），实际解压没有上限，几 KB 的包
        // 能展开到数 GB 让进程直接 abort。故声明值只当快速预筛，真实判定
        // 一律按**实读字节**：读取用 `take(MAX_ENTRY_BYTES + 1)` 硬封顶。
        let declared = entry.size();
        if declared > MAX_ENTRY_BYTES {
            return Err(format!("条目过大：{name}"));
        }
        // P3-07：先把字节读完再判超限——此前的 `read_to_string` 把「恰好读满
        // 上限被截断」与「GBK 文本 / 压缩流 CRC 损坏」一律映射成 InvalidData，
        // 于是两种完全不同的病因都报「条目过大」，用户按提示去换小包永远治
        // 不好。现在顺序是：实读长度判超限 → 单独处理 UTF-8 解码失败。
        let mut buf = Vec::new();
        if let Err(e) = entry.take(MAX_ENTRY_BYTES + 1).read_to_end(&mut buf) {
            return Err(format!("读取 {name} 失败（压缩流损坏）：{e}"));
        }
        if buf.len() as u64 > MAX_ENTRY_BYTES {
            return Err(format!("条目过大：{name}"));
        }
        let text = match String::from_utf8(buf) {
            Ok(t) => t,
            Err(_) => return Err(format!("{name} 不是合法 UTF-8 文本（包可能已损坏）")),
        };
        let read = text.len() as u64;
        total += read;
        if total > MAX_TOTAL_BYTES {
            return Err("压缩包总量超限".into());
        }
        if name == ENTRY_MANIFEST {
            manifest = Some(text);
        } else {
            presets = Some(text);
        }
    }
    let manifest = manifest.ok_or("缺少 manifest.json")?;
    let presets = presets.ok_or("缺少 presets.json")?;
    // Kind 探测先于载荷消费：格式不对的包在 presets 内容被使用前拒绝。
    let kind: serde_json::Value =
        serde_json::from_str(&manifest).map_err(|e| format!("manifest 无法解析：{e}"))?;
    if kind.get("format").and_then(|v| v.as_str()) != Some("vela-style-presets") {
        return Err("不是 Vela 样式预设包".into());
    }
    if kind.get("version").and_then(|v| v.as_i64()) != Some(1) {
        return Err("预设包版本过新，请升级应用后导入".into());
    }
    Ok(presets)
}

/// 导出：全部预设（前端序列化好的 JSON 数组）→ 另存为 .zip。
/// 返回 None = 用户取消；Some(路径) = 已写出。
#[tauri::command]
pub async fn export_preset_package(
    window: tauri::Window,
    presets_json: String,
) -> CommandResult<Option<String>> {
    crate::require_trusted(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("导出任务失败：{e}"))`）。
    blocking_msg(move || -> Result<Option<String>, String> {
        let Some(path) = crate::files::parented_file_dialog(&window)
            .set_title("导出样式预设包")
            .add_filter("Vela 样式预设包", &["zip", "velapreset"])
            .set_file_name("vela-style-presets.zip")
            .save_file()
        else {
            return Ok(None);
        };
        let bytes = build_package(&presets_json)?;
        std::fs::write(&path, bytes).map_err(|e| format!("写出预设包失败：{e}"))?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

/// 导入：选择 .zip → 加固校验 → 返回 presets.json 文本（前端合并）。
/// 返回 None = 用户取消。
#[tauri::command]
pub async fn import_preset_package(window: tauri::Window) -> CommandResult<Option<String>> {
    crate::require_trusted(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("导入任务失败：{e}"))`）。
    blocking_msg(move || -> Result<Option<String>, String> {
        let Some(path) = crate::files::parented_file_dialog(&window)
            .set_title("导入样式预设包")
            .add_filter("Vela 样式预设包", &["zip", "velapreset"])
            .pick_file()
        else {
            return Ok(None);
        };
        let presets = read_package_capped(&path)?;
        Ok(Some(presets))
    })
    .await
}

//
#[tauri::command]
pub async fn import_preset_package_from_path(
    window: tauri::Window,
    path: String,
) -> CommandResult<Option<String>> {
    crate::require_trusted(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("导入任务失败：{e}"))`）。
    blocking_msg(move || -> Result<Option<String>, String> {
        let presets = read_package_capped(std::path::Path::new(&path))?;
        Ok(Some(presets))
    })
    .await
}

/// N-4(P3)：读前 metadata 预检（对齐 R-9 在 lib.rs 的修复模式）——此前先
/// std::fs::read 整读进内存再比对上限，误选超大文件会有瞬时内存尖峰。
/// TOCTOU 由读后复核兜底（文件在预检与读取之间被换大）。
fn read_package_capped(path: &std::path::Path) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读取文件失败：{e}"))?;
    if meta.len() > MAX_TOTAL_BYTES {
        return Err("文件过大".into());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("读取文件失败：{e}"))?;
    if bytes.len() as u64 > MAX_TOTAL_BYTES {
        return Err("文件过大".into());
    }
    read_package(&bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_build_and_read() {
        let json = r#"[{"id":"a","name":"清爽","widgetType":"files","createdAt":1,"config":{}}]"#;
        let bytes = build_package(json).unwrap();
        assert_eq!(read_package(&bytes).unwrap(), json);
    }

    #[test]
    fn rejects_empty_and_garbage() {
        assert!(read_package(b"").is_err());
        assert!(read_package(b"not a zip at all").is_err());
    }

    #[test]
    fn rejects_extra_nested_and_missing_entries() {
        // 正包 + 额外条目 / 嵌套路径条目 → 拒绝。
        let json = "[]";
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            zip.start_file(ENTRY_MANIFEST, opts).unwrap();
            zip.write_all(br#"{"format":"vela-style-presets","version":1}"#)
                .unwrap();
            zip.start_file(ENTRY_PRESETS, opts).unwrap();
            zip.write_all(json.as_bytes()).unwrap();
            zip.start_file("evil.exe", opts).unwrap();
            zip.write_all(b"x").unwrap();
            zip.finish().unwrap();
        }
        let err = read_package(&buf.into_inner()).unwrap_err();
        assert!(err.contains("未知条目"), "{err}");

        let mut buf2 = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf2);
            let opts = zip::write::SimpleFileOptions::default();
            zip.start_file("../../../evil.exe", opts).unwrap();
            zip.write_all(b"x").unwrap();
            zip.start_file(ENTRY_PRESETS, opts).unwrap();
            zip.write_all(json.as_bytes()).unwrap();
            zip.finish().unwrap();
        }
        assert!(read_package(&buf2.into_inner())
            .unwrap_err()
            .contains("嵌套路径"));
    }

    #[test]
    fn rejects_wrong_manifest_kind_and_version() {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            zip.start_file(ENTRY_MANIFEST, opts).unwrap();
            zip.write_all(br#"{"format":"something-else","version":1}"#)
                .unwrap();
            zip.start_file(ENTRY_PRESETS, opts).unwrap();
            zip.write_all(b"[]").unwrap();
            zip.finish().unwrap();
        }
        assert!(read_package(&buf.into_inner())
            .unwrap_err()
            .contains("不是 Vela"));

        let mut buf2 = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf2);
            let opts = zip::write::SimpleFileOptions::default();
            zip.start_file(ENTRY_MANIFEST, opts).unwrap();
            zip.write_all(br#"{"format":"vela-style-presets","version":99}"#)
                .unwrap();
            zip.start_file(ENTRY_PRESETS, opts).unwrap();
            zip.write_all(b"[]").unwrap();
            zip.finish().unwrap();
        }
        assert!(read_package(&buf2.into_inner())
            .unwrap_err()
            .contains("版本过新"));
    }

    /// 造一个「声明值被伪造」的包：先正常写出，再把 ZIP **中央目录**里指定
    /// 条目的 `uncompressed_size` 改成 `value`（默认 0）。
    ///
    /// RD-01 的攻击形态正是如此——`entry.size()` 读的就是这个字段，声明 0
    /// 能让旧的预筛放行，而解压链只按压缩后字节 take，实际解压无上限。
    /// 只改中央目录：数据区与 CRC 保持原样（zip 读取时用 Crc32Reader 校验，
    /// 改字节会让整条读失败，反而测不到超限分支）。
    fn forge_declared_uncompressed_size(bytes: &mut [u8], name: &str, value: u32) -> usize {
        let mut patched = 0usize;
        let mut i = 0usize;
        while i + 46 <= bytes.len() {
            if &bytes[i..i + 4] != b"PK\x01\x02" {
                i += 1;
                continue;
            }
            let name_len = u16::from_le_bytes([bytes[i + 28], bytes[i + 29]]) as usize;
            if i + 46 + name_len > bytes.len() {
                break;
            }
            if &bytes[i + 46..i + 46 + name_len] == name.as_bytes() {
                // 中央目录头固定字段：签名 4 + … ；uncompressed_size 在偏移 24。
                bytes[i + 24..i + 28].copy_from_slice(&value.to_le_bytes());
                patched += 1;
            }
            i += 46 + name_len;
        }
        patched
    }

    /// 正常包（声明值未被伪造）照旧可读：上限收紧不能误伤合法包。
    #[test]
    fn read_accepts_normal_package_after_hard_cap() {
        let json = r#"[{"id":"a","name":"清爽"}]"#;
        let bytes = build_package(json).unwrap();
        assert_eq!(read_package(&bytes).unwrap(), json);
    }

    /// RD-01：声明值伪造为 0 + 实际超过单条上限 → 按实读字节拒绝（ASCII 形态：
    /// take 恰好读满 MAX+1，read_to_string 成功，由字节数判定超限）。
    #[test]
    fn rejects_entry_whose_actual_bytes_exceed_cap_even_if_declared_zero() {
        let json = "a".repeat(MAX_ENTRY_BYTES as usize + 1);
        let mut bytes = build_package(&json).unwrap();
        // 声明值预筛若看到真实长度会先拒；伪造成 0 才走到实读判定。
        assert_eq!(
            forge_declared_uncompressed_size(&mut bytes, ENTRY_PRESETS, 0),
            1
        );
        let err = read_package(&bytes).unwrap_err();
        assert!(err.contains("条目过大"), "应按实读字节判超限: {err}");
    }

    /// RD-01 同一攻击面的多字节形态：take 截在字符中间 → read_to_string 报
    /// InvalidData，统一映射为「条目过大」而不是裸 UTF-8 错误。
    #[test]
    fn rejects_oversize_entry_truncated_mid_utf8() {
        // 前缀 4MB-1 字节 + 3 字节汉字 = 超限 2 字节，截断点正好落在汉字中间。
        let mut json = "a".repeat(MAX_ENTRY_BYTES as usize - 1);
        json.push('中');
        let mut bytes = build_package(&json).unwrap();
        assert_eq!(
            forge_declared_uncompressed_size(&mut bytes, ENTRY_PRESETS, 0),
            1
        );
        let err = read_package(&bytes).unwrap_err();
        assert!(err.contains("条目过大"), "应按实读字节判超限: {err}");
    }

    /// P3-07：GBK 编码的 presets.json（旧工具导出/手工替换）此前与「读满上限」
    /// 共用 InvalidData 分支，被误报成「条目过大」，用户按提示换小包永远治不好。
    /// 现在单独报 UTF-8 解码失败，指向真实病因。
    #[test]
    fn rejects_non_utf8_entry_as_encoding_error_not_oversize() {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            zip.start_file(ENTRY_MANIFEST, opts).unwrap();
            zip.write_all(br#"{"format":"vela-style-presets","version":1}"#)
                .unwrap();
            zip.start_file(ENTRY_PRESETS, opts).unwrap();
            // 「清爽」的 GBK 字节序：非合法 UTF-8。
            zip.write_all(&[0xC7, 0xE5, 0xCB, 0xAC]).unwrap();
            zip.finish().unwrap();
        }
        let err = read_package(&buf.into_inner()).unwrap_err();
        assert!(!err.contains("条目过大"), "病因不是超限: {err}");
        assert!(err.contains("UTF-8"), "应指向编码问题: {err}");
    }
}
