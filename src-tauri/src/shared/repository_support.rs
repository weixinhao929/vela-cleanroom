//! 仓储通用入库收敛：文本截断 / JSON 数组列规范化 / LIKE 转义。
//! 只放跨域复用的纯函数，不放任何表或事务。

/// C-05：自由文本/枚举字段的入库长度上界——异常 trusted 窗口可借备份/IPC
/// 写入 MB 级字符串；正产值都是短枚举或任务标题，远低于界。
pub(crate) fn trunc_field(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

/// P3-05：任务/截止日期文本字段的入库上界（ZR-1 只覆盖了 sessions /
/// interruptions）。title/tags/repeat 此前无上限：一条 MB 级字符串经 IPC 或
/// 手工编辑的备份即可永久入库，此后每次 list 都要整表读出。
pub const TITLE_MAX_CHARS: usize = 512;
pub const TAGS_MAX_CHARS: usize = 2048;
pub const REPEAT_MAX_CHARS: usize = 64;

/// P3-05：`tags` 是 JSON 数组字符串——按字符截断会切出非法 JSON（前端
/// `JSON.parse` 直接抛错炸掉整行渲染），故超界时整体回落空数组，与
/// {@link normalize_json_array_column} 的畸形回落同口径。
pub(crate) fn clamp_tags(raw: &str) -> String {
    let s = normalize_json_array_column(raw);
    if s.chars().count() > TAGS_MAX_CHARS {
        "[]".to_string()
    } else {
        s
    }
}

/// JSON 数组列的入库规范化（第十一轮审查 Q-13）。
///
/// `tags` / `notified_tiers` 按契约是 JSON 数组字符串，由前端 `JSON.parse` 消费。
/// 写路径（`set_deadline_notified_tiers` 等）用 `serde_json::to_string` 保证合法，
/// 但**导入路径直取字符串**——畸形 JSON 会成功入库，等到前端渲染该行才抛异常，
/// 使任务列表局部崩死且错误现场远离真正的成因（损坏的备份文件）。
///
/// 合法则原样透传（保留用户的键序与格式，不做无意义的重排），非法则回落空数组。
pub(crate) fn normalize_json_array_column(raw: &str) -> String {
    match serde_json::from_str::<Vec<serde_json::Value>>(raw) {
        Ok(_) => raw.to_string(),
        Err(_) => "[]".to_string(),
    }
}

/// P3-01：`notified_tiers` 的字符上界（与 {@link TAGS_MAX_CHARS} 同量级）。
pub const NOTIFIED_TIERS_MAX_CHARS: usize = 512;
/// P3-01：`notified_tiers` 的元素个数上界。档位是「30m / 1h / 1d」这类短枚举，
/// 正产值个位数；`list_deadlines` 被倒计时 / 提醒高频轮询，无界会放大每条读
/// 的 JSON 解析与 IPC 体积（IPC 路径同样直穿本函数）。
pub const NOTIFIED_TIERS_MAX_ITEMS: usize = 32;

/// P3-01：`notified_tiers` 入库前的收敛，与 {@link clamp_tags} 同口径（超界
/// 整体回落 `[]`，绝不按字符截断——截断会切出非法 JSON 炸掉整行渲染）。
pub(crate) fn clamp_notified_tiers(raw: &str) -> String {
    let s = normalize_json_array_column(raw);
    if s.chars().count() > NOTIFIED_TIERS_MAX_CHARS {
        return "[]".to_string();
    }
    match serde_json::from_str::<Vec<serde_json::Value>>(&s) {
        Ok(items) if items.len() > NOTIFIED_TIERS_MAX_ITEMS => "[]".to_string(),
        _ => s,
    }
}
/// LIKE 模式转义：用户搜索串里的 `%` / `_` / `\` 按字面匹配（配 `ESCAPE '\'`）。
pub(crate) fn escape_like(q: &str) -> String {
    let mut out = String::with_capacity(q.len());
    for ch in q.chars() {
        if ch == '%' || ch == '_' || ch == '\\' {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}
