//! W-103 涂鸦存储：PNG 存 app data 文件，localStorage 只留标记。

use std::fs;

use crate::command_result::{blocking_msg, CommandResult};

/* ------------------------------------------------------------------ */
/* W-103 涂鸦存储升级：PNG 存 app data 文件，localStorage 只留标记。   */
/* 原先整张 dataURL 塞 localStorage，一笔一存且受 5MB 配额限制，画几  */
/* 张就爆 quota。像素进文件后 key 里只剩 `file` 标记（随镜像进备份，  */
/* 体积极小）。                                                        */
/* ------------------------------------------------------------------ */

fn sketches_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = crate::vela_data_dir(app)
        .map_err(|e| format!("无法获取数据目录: {e}"))?
        .join("sketches");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建涂鸦目录: {e}"))?;
    Ok(dir)
}

/// instanceId 直接拼文件名，只放行字母数字与 `-_`，防路径穿越。
fn safe_sketch_name(instance_id: &str) -> Result<String, String> {
    if instance_id.is_empty()
        || !instance_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("非法的实例标识".to_string());
    }
    Ok(format!("{instance_id}.png"))
}

/// W-103 保存涂鸦：解析 `data:image/png;base64,…` 写入 sketches/<id>.png。
/// 异步 + spawn_blocking：PNG 编码/写盘在数据量大时会卡主线程。
#[tauri::command]
pub async fn save_sketch_image(
    window: tauri::Window,
    app: tauri::AppHandle,
    instance_id: String,
    data_url: String,
) -> CommandResult<()> {
    use base64::Engine as _;

    // L2：文件名已白名单，再加窗口闸门作纵深防御（低信任窗不应能写盘）。
    // R3：布尔档 → `Cap::Ui`（snip / taskbar-net 不得写/删涂鸦存档）。
    crate::require_cap(&window, crate::Cap::Ui)?;

    let name = safe_sketch_name(&instance_id)?;
    blocking_msg(move || -> Result<(), String> {
        let b64 = data_url
            .split_once(',')
            .map(|(_, b)| b.trim())
            .ok_or_else(|| "无效的图片数据".to_string())?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("Base64 解码失败: {e}"))?;
        let path = sketches_dir(&app)?.join(&name);
        // 先写临时文件再原子改名，避免进程中途被杀留下半个 PNG。tmp 名带
        // pid：同一实例两个窗口并发保存时固定名 tmp 互踩，可能 rename 出
        // 对方写一半的文件。
        let tmp = path.with_extension(format!("png.{}.tmp", std::process::id()));
        fs::write(&tmp, &bytes).map_err(|e| format!("写入涂鸦失败: {e}"))?;
        // RD-07：重存同一实例会覆盖已有 PNG → 属「原子替换」，走统一改名实现
        // （Windows 上带 WRITE_THROUGH）。
        let renamed = crate::storage_util::replace_file(&tmp, &path);
        if renamed.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        renamed.map_err(|e| format!("保存涂鸦失败: {e}"))?;
        Ok(())
    })
    .await
}

/// W-103 读取涂鸦：返回 dataURL；没有存档时返回 `None`（前端回退空白画布）。
#[tauri::command]
pub async fn read_sketch_image(
    window: tauri::Window,
    app: tauri::AppHandle,
    instance_id: String,
) -> CommandResult<Option<String>> {
    use base64::Engine as _;

    // L2：同 save_sketch_image。R3：布尔档 → `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;

    let name = safe_sketch_name(&instance_id)?;
    blocking_msg(move || -> Result<Option<String>, String> {
        let path = sketches_dir(&app)?.join(&name);
        let bytes = match fs::read(&path) {
            Ok(b) => b,
            Err(_) => return Ok(None),
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        Ok(Some(crate::image_util::png_base64_to_data_url(&b64)))
    })
    .await
}

/// W-103 清空涂鸦：删除存档文件（前端同时清掉 localStorage 标记）。
#[tauri::command]
pub async fn delete_sketch_image(
    window: tauri::Window,
    app: tauri::AppHandle,
    instance_id: String,
) -> CommandResult<()> {
    // L2：同 save_sketch_image。R3：布尔档 → `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    let name = safe_sketch_name(&instance_id)?;
    blocking_msg(move || -> Result<(), String> {
        let path = sketches_dir(&app)?.join(&name);
        if path.exists() {
            fs::remove_file(&path).map_err(|e| format!("删除涂鸦失败: {e}"))?;
        }
        Ok(())
    })
    .await
}
