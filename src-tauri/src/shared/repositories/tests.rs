use crate::db::{in_memory, MIGRATIONS};
use crate::models::{
    AppData, Deadline, PomodoroInterruption, PomodoroSession, SettingKV, Task, TaskExternalRef,
};
use crate::repositories::{
    escape_like, remember_deleted_ref_at, take_recent_deleted_ref, take_recent_deleted_ref_at,
    BackupRepo, ClipboardRepo, DeadlineRepo, InterruptionRepo, NewClipboardEntry, NotificationRepo,
    SessionRepo, SettingsRepo, TaskRepo, CLIPBOARD_HISTORY_CAP, IMPORT_MAX_ROWS_PER_TABLE,
    NOTIFICATION_HISTORY_CAP, RECENT_DELETED_REFS, RECENT_DELETED_REF_CAP, RECENT_DELETED_REF_TTL,
    SESSION_RETAIN_CAP,
};
use rusqlite::Connection;

// ---- CLIP：剪贴板历史仓储 ----

fn clip_text(text: &str) -> NewClipboardEntry {
    NewClipboardEntry {
        kind: "text".into(),
        hash: format!("h:{text}"),
        preview: text.lines().next().unwrap_or("").to_string(),
        text: Some(text.to_string()),
        image_file: None,
        image_w: None,
        image_h: None,
        image_bytes: 0,
        files: None,
        source_app: None,
    }
}

fn clip_image(file: &str) -> NewClipboardEntry {
    NewClipboardEntry {
        kind: "image".into(),
        hash: format!("img:{file}"),
        preview: String::new(),
        text: None,
        image_file: Some(file.to_string()),
        image_w: Some(4),
        image_h: Some(2),
        image_bytes: 123,
        files: None,
        source_app: Some("snip.exe".into()),
    }
}

fn clip_files(paths: &[&str]) -> NewClipboardEntry {
    NewClipboardEntry {
        kind: "files".into(),
        hash: format!("files:{}", paths.join("|")),
        preview: crate::clipboard::files_preview(
            &paths.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        ),
        text: None,
        image_file: None,
        image_w: None,
        image_h: None,
        image_bytes: 0,
        files: Some(serde_json::to_string(paths).unwrap()),
        source_app: Some("explorer.exe".into()),
    }
}

#[test]
fn clipboard_files_kind_roundtrips_and_searches_by_name() {
    //
    let conn = in_memory(MIGRATIONS).unwrap();
    let rec = ClipboardRepo::record(
        &conn,
        &clip_files(&["C:/Users/me/报告.pdf", "D:/资料/图.png"]),
    )
    .unwrap();
    assert!(rec.inserted);
    assert_eq!(rec.entry.kind, "files");
    assert_eq!(rec.entry.preview, "报告.pdf, 图.png");
    let listed = ClipboardRepo::list(&conn, None, 10).unwrap();
    assert_eq!(listed.len(), 1);
    let files_json = listed[0].files.clone().unwrap();
    let parsed: Vec<String> = serde_json::from_str(&files_json).unwrap();
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0], "C:/Users/me/报告.pdf");
    assert_eq!(parsed[1], "D:/资料/图.png");
    let hit = ClipboardRepo::list(&conn, Some("报告"), 10).unwrap();
    assert_eq!(hit.len(), 1);
    let miss = ClipboardRepo::list(&conn, Some("不存在"), 10).unwrap();
    assert!(miss.is_empty());
    // 与文本条目互不干扰（kind 白名单各自归位）。
    let _ = ClipboardRepo::record(&conn, &clip_text("plain")).unwrap();
    let all = ClipboardRepo::list(&conn, None, 10).unwrap();
    assert_eq!(all.len(), 2);
    assert!(all.iter().any(|e| e.kind == "files"));
    assert!(all.iter().any(|e| e.kind == "text"));
}

#[test]
fn clipboard_dedup_refreshes_newest_instead_of_inserting() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let first = ClipboardRepo::record(&conn, &clip_text("hello")).unwrap();
    assert!(first.inserted);
    // 人为把首条时间戳推回过去，便于断言刷新确实改写了 created_at / expires_at。
    conn.execute(
            "UPDATE clipboard_history SET created_at = '2026-01-01T00:00:00.000Z', expires_at = '2026-01-31T00:00:00.000Z' WHERE id = ?1",
            rusqlite::params![first.entry.id],
        )
        .unwrap();

    let again = ClipboardRepo::record(&conn, &clip_text("hello")).unwrap();
    assert!(!again.inserted, "与最新一条相同：不新增");
    assert_eq!(again.entry.id, first.entry.id, "刷新的是同一行");
    assert!(again.entry.created_at.as_str() > "2026-01-01T00:00:00.000Z");
    assert_eq!(ClipboardRepo::count(&conn).unwrap(), 1);
    let expires: String = conn
        .query_row(
            "SELECT expires_at FROM clipboard_history WHERE id = ?1",
            rusqlite::params![first.entry.id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(
        expires.as_str() > "2026-01-31T00:00:00.000Z",
        "过期锚点随刷新重算"
    );
}

#[test]
fn clipboard_dedup_compares_against_recent_rows() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // A → B → A：P3 修复后去重窗口是最近 50 条（不再只比对最新一条），
    // 第三个 A 命中历史 A → touch 置顶而非重复入史。
    let a1 = ClipboardRepo::record(&conn, &clip_text("A")).unwrap();
    conn.execute(
        "UPDATE clipboard_history SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1",
        rusqlite::params![a1.entry.id],
    )
    .unwrap();
    let b = ClipboardRepo::record(&conn, &clip_text("B")).unwrap();
    conn.execute(
        "UPDATE clipboard_history SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = ?1",
        rusqlite::params![b.entry.id],
    )
    .unwrap();
    let a2 = ClipboardRepo::record(&conn, &clip_text("A")).unwrap();
    assert!(!a2.inserted, "A-B-A 序列的第三个 A 应回捞旧行而非新增");
    assert_eq!(a2.entry.id, a1.entry.id);
    assert_eq!(ClipboardRepo::count(&conn).unwrap(), 2);
    // 列表：被 touch 的 A 置顶。
    let list = ClipboardRepo::list(&conn, None, 10).unwrap();
    assert_eq!(list[0].id, a1.entry.id);
    assert_eq!(list[1].id, b.entry.id);
}

/// P2-19：图片哈希按解码像素算，重复复制同一张图每次先写一个新
/// `<uuid>.png`；去重命中（`inserted=false`）时那份新文件无人引用，必须
/// 报给调用方回收，否则 `clip` 目录线性膨胀（cleanup 只按行引用删）。
#[test]
fn clipboard_image_dedupe_reports_new_file_for_reclaim() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let first = ClipboardRepo::record(&conn, &clip_image("first.png")).unwrap();
    assert!(first.inserted, "首份图片入库");
    assert!(first.orphaned_images.is_empty(), "正常入库没有待回收文件");

    // 同一张图（同哈希）再复制一次：文件名是新的 uuid，但行仍指向 first.png。
    let mut dup = clip_image("second.png");
    dup.hash = "img:first.png".to_string();
    let outcome = ClipboardRepo::record(&conn, &dup).unwrap();
    assert!(!outcome.inserted, "同哈希命中去重");
    assert_eq!(outcome.entry.id, first.entry.id, "刷新的是原行");
    assert_eq!(
        outcome.entry.image_file.as_deref(),
        Some("first.png"),
        "行仍引用旧文件"
    );
    assert_eq!(
        outcome.orphaned_images,
        vec!["second.png".to_string()],
        "本拍新写的图片必须交调用方回收（缩略图由 remove_clip_files 一并删）"
    );
    assert_eq!(ClipboardRepo::count(&conn).unwrap(), 1);

    // 文本去重没有图片文件，回收列表为空（不误删）。
    let _ = ClipboardRepo::record(&conn, &clip_text("same")).unwrap();
    let again = ClipboardRepo::record(&conn, &clip_text("same")).unwrap();
    assert!(!again.inserted && again.orphaned_images.is_empty());
}

#[test]
fn clipboard_lru_cap_evicts_oldest_unpinned_and_reports_orphaned_images() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // 直接灌 cap 行（created_at 递增），其中最早一行是图片：再 record 一条
    // 文本 → 总数仍为 cap，最早的图片行被裁掉且其文件名被回报。
    for i in 0..CLIPBOARD_HISTORY_CAP {
        let (kind, file, hash) = if i == 0 {
            ("image", Some("oldest.png"), "img:oldest")
        } else {
            ("text", None, "")
        };
        conn.execute(
                "INSERT INTO clipboard_history (id, kind, hash, preview, text, image_file, image_bytes, pinned, created_at, expires_at) VALUES (?1,?2,?3,'p',NULL,?4,0,0,?5,'2999-01-01T00:00:00.000Z')",
                rusqlite::params![
                    format!("row{i}"),
                    kind,
                    if hash.is_empty() { format!("h{i}") } else { hash.to_string() },
                    file,
                    format!("2026-01-01T00:00:{:02}.{:03}Z", i / 1000, i % 1000)
                ],
            )
            .unwrap();
    }
    assert_eq!(ClipboardRepo::count(&conn).unwrap(), CLIPBOARD_HISTORY_CAP);

    let out = ClipboardRepo::record(&conn, &clip_text("fresh")).unwrap();
    assert!(out.inserted);
    assert_eq!(ClipboardRepo::count(&conn).unwrap(), CLIPBOARD_HISTORY_CAP);
    assert_eq!(out.orphaned_images, vec!["oldest.png".to_string()]);
    assert!(
        ClipboardRepo::get(&conn, "row0").unwrap().is_none(),
        "最早一行被 LRU 裁掉"
    );
    assert!(ClipboardRepo::get(&conn, "row1").unwrap().is_some());
}

#[test]
fn clipboard_expiry_purges_stale_rows_but_keeps_pinned() {
    let conn = in_memory(MIGRATIONS).unwrap();
    conn.execute(
            "INSERT INTO clipboard_history (id, kind, hash, preview, image_file, pinned, created_at, expires_at) VALUES ('stale','image','h1','','stale.png',0,'2020-01-01T00:00:00.000Z','2020-01-31T00:00:00.000Z')",
            [],
        )
        .unwrap();
    conn.execute(
            "INSERT INTO clipboard_history (id, kind, hash, preview, pinned, created_at, expires_at) VALUES ('pinned-stale','text','h2','keep',1,'2020-01-01T00:00:00.000Z','2020-01-31T00:00:00.000Z')",
            [],
        )
        .unwrap();
    let out = ClipboardRepo::record(&conn, &clip_text("new")).unwrap();
    assert_eq!(out.orphaned_images, vec!["stale.png".to_string()]);
    assert!(
        ClipboardRepo::get(&conn, "stale").unwrap().is_none(),
        "过期行被清"
    );
    let kept = ClipboardRepo::get(&conn, "pinned-stale").unwrap();
    assert!(kept.is_some(), "置顶行不过期");
    assert!(kept.unwrap().pinned);
}

#[test]
fn clipboard_pinned_rows_survive_cap_and_sort_first() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // 一条很老的置顶行 + cap 行非置顶：再插一条后，置顶行仍在且列表首位。
    conn.execute(
            "INSERT INTO clipboard_history (id, kind, hash, preview, pinned, created_at, expires_at) VALUES ('pin','text','hp','pinned!',1,'2000-01-01T00:00:00.000Z','2999-01-01T00:00:00.000Z')",
            [],
        )
        .unwrap();
    for i in 0..CLIPBOARD_HISTORY_CAP {
        conn.execute(
                "INSERT INTO clipboard_history (id, kind, hash, preview, pinned, created_at, expires_at) VALUES (?1,'text',?2,'p',0,?3,'2999-01-01T00:00:00.000Z')",
                rusqlite::params![
                    format!("row{i}"),
                    format!("h{i}"),
                    format!("2026-01-01T00:00:{:02}.{:03}Z", i / 1000, i % 1000)
                ],
            )
            .unwrap();
    }
    ClipboardRepo::record(&conn, &clip_text("fresh")).unwrap();
    assert_eq!(
        ClipboardRepo::count(&conn).unwrap(),
        CLIPBOARD_HISTORY_CAP + 1
    );
    let list = ClipboardRepo::list(&conn, None, 5).unwrap();
    assert_eq!(list[0].id, "pin", "置顶行排最前");
    assert!(list[0].pinned);
    assert_eq!(list[1].preview, "fresh");

    // 取消置顶后它成了最老的非置顶行：下一次清理即被裁掉。
    let unpinned = ClipboardRepo::set_pinned(&conn, "pin", false)
        .unwrap()
        .unwrap();
    assert!(!unpinned.pinned);
    ClipboardRepo::record(&conn, &clip_text("another")).unwrap();
    assert!(ClipboardRepo::get(&conn, "pin").unwrap().is_none());
}

#[test]
fn clipboard_search_matches_preview_and_fulltext_with_literal_wildcards() {
    let conn = in_memory(MIGRATIONS).unwrap();
    ClipboardRepo::record(&conn, &clip_text("first line\nsecond needle line")).unwrap();
    ClipboardRepo::record(&conn, &clip_text("100% done")).unwrap();
    ClipboardRepo::record(&conn, &clip_image("shot.png")).unwrap();

    // 全文命中（needle 只在第二行，preview 不含）。
    let hit = ClipboardRepo::list(&conn, Some("needle"), 10).unwrap();
    assert_eq!(hit.len(), 1);
    assert_eq!(hit[0].preview, "first line");
    // 大小写不敏感（ASCII）。
    assert_eq!(
        ClipboardRepo::list(&conn, Some("NEEDLE"), 10)
            .unwrap()
            .len(),
        1
    );
    // `%` 按字面：不是通配符——只命中含 "100%" 的那条。
    let pct = ClipboardRepo::list(&conn, Some("0% d"), 10).unwrap();
    assert_eq!(pct.len(), 1);
    assert_eq!(pct[0].preview, "100% done");
    // `_` 按字面：没有下划线的内容不该被 "_" 命中。
    assert!(ClipboardRepo::list(&conn, Some("_"), 10)
        .unwrap()
        .is_empty());
    // 空白查询 = 全量。
    assert_eq!(
        ClipboardRepo::list(&conn, Some("   "), 10).unwrap().len(),
        3
    );
    assert_eq!(escape_like("a%b_c\\d"), "a\\%b\\_c\\\\d");
}

#[test]
fn clipboard_list_omits_fulltext_and_computes_line_count() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let rec = ClipboardRepo::record(&conn, &clip_text("l1\nl2\nl3\n")).unwrap();
    assert_eq!(rec.entry.text_lines, 3, "结尾换行不补行（record 路径）");

    // list：全文不上 IPC，行数由 SQL 现算（与 count_lines 同口径）。
    let listed = ClipboardRepo::list(&conn, None, 10).unwrap();
    assert_eq!(listed[0].text, None, "列表不携带全文");
    assert_eq!(listed[0].text_lines, 3, "SQL 现算行数");
    // get：全文路径带全文 + Rust 侧行数。
    let full = ClipboardRepo::get(&conn, &rec.entry.id).unwrap().unwrap();
    assert_eq!(full.text.as_deref(), Some("l1\nl2\nl3\n"));
    assert_eq!(full.text_lines, 3);
    // 非文本行为 0。
    let img = ClipboardRepo::record(&conn, &clip_image("i.png")).unwrap();
    let img_row = ClipboardRepo::get(&conn, &img.entry.id).unwrap().unwrap();
    assert_eq!(img_row.text_lines, 0);
}

#[test]
fn clipboard_list_kind_filter_matches_type_words() {
    let conn = in_memory(MIGRATIONS).unwrap();
    ClipboardRepo::record(&conn, &clip_text("plain text")).unwrap();
    ClipboardRepo::record(&conn, &clip_image("shot.png")).unwrap();
    ClipboardRepo::record(&conn, &clip_files(&["C:/a/报告.pdf"])).unwrap();

    // 图片行 preview 为空：类型词把整类拉回来（中英文 / 大小写）。
    for q in ["图片", "image", "IMG", "截图", "screenshot"] {
        let hit = ClipboardRepo::list(&conn, Some(q), 10).unwrap();
        assert_eq!(hit.len(), 1, "查询词 {q} 应只命中图片行");
        assert_eq!(hit[0].kind, "image");
    }
    for q in ["文件", "files", "FILE", "文件夹"] {
        let hit = ClipboardRepo::list(&conn, Some(q), 10).unwrap();
        assert_eq!(hit.len(), 1, "查询词 {q} 应只命中文件行");
        assert_eq!(hit[0].kind, "files");
    }
    // 非类型词走原有内容匹配，不被 kind 过滤放大。
    assert_eq!(
        ClipboardRepo::list(&conn, Some("plain"), 10).unwrap().len(),
        1
    );
    assert!(ClipboardRepo::list(&conn, Some("图片x"), 10)
        .unwrap()
        .is_empty());
}

#[test]
fn clipboard_list_recent_ignores_pinned_priority() {
    let conn = in_memory(MIGRATIONS).unwrap();
    conn.execute(
            "INSERT INTO clipboard_history (id, kind, hash, preview, pinned, created_at, expires_at) VALUES ('old-pin','text','h1','pinned!',1,'2000-01-01T00:00:00.000Z','2999-01-01T00:00:00.000Z')",
            [],
        )
        .unwrap();
    let fresh = ClipboardRepo::record(&conn, &clip_text("fresh"))
        .unwrap()
        .entry;
    // 列表浏览：置顶在前。
    let list = ClipboardRepo::list(&conn, None, 10).unwrap();
    assert_eq!(list[0].id, "old-pin");
    // 迷你「最近一条」：纯 created_at 序，置顶不霸位。
    let recent = ClipboardRepo::list_recent(&conn, 1).unwrap();
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0].id, fresh.id);
}

#[test]
fn clipboard_count_lines_matches_frontend_semantics() {
    use crate::repositories::count_lines;
    assert_eq!(count_lines(None), 0);
    assert_eq!(count_lines(Some("")), 0);
    assert_eq!(count_lines(Some("单行")), 1);
    assert_eq!(count_lines(Some("a\nb")), 2);
    assert_eq!(count_lines(Some("a\nb\n")), 2, "结尾换行不算新行");
    assert_eq!(count_lines(Some("\n\n")), 2);
}

#[test]
fn clipboard_touch_delete_clear_roundtrip() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let a = ClipboardRepo::record(&conn, &clip_text("a")).unwrap().entry;
    conn.execute(
        "UPDATE clipboard_history SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1",
        rusqlite::params![a.id],
    )
    .unwrap();
    let b = ClipboardRepo::record(&conn, &clip_text("b")).unwrap().entry;
    conn.execute(
        "UPDATE clipboard_history SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = ?1",
        rusqlite::params![b.id],
    )
    .unwrap();
    let img = ClipboardRepo::record(&conn, &clip_image("x.png"))
        .unwrap()
        .entry;
    assert_eq!(img.kind, "image");
    assert_eq!(img.source_app.as_deref(), Some("snip.exe"));
    assert_eq!(
        (img.image_w, img.image_h, img.image_bytes),
        (Some(4), Some(2), 123)
    );
    conn.execute(
        "UPDATE clipboard_history SET created_at = '2026-01-03T00:00:00.000Z' WHERE id = ?1",
        rusqlite::params![img.id],
    )
    .unwrap();

    // touch：a 回到最前（回写剪贴板时的置顶语义）。
    let touched = ClipboardRepo::touch(&conn, &a.id).unwrap().unwrap();
    assert!(touched.created_at.as_str() > "2026-01-03T00:00:00.000Z");
    assert_eq!(ClipboardRepo::list(&conn, None, 10).unwrap()[0].id, a.id);
    assert!(ClipboardRepo::touch(&conn, "missing").unwrap().is_none());

    // delete 返回被删行（含图片文件名供调用方删文件）。
    let deleted = ClipboardRepo::delete(&conn, &img.id).unwrap().unwrap();
    assert_eq!(deleted.image_file.as_deref(), Some("x.png"));
    assert!(ClipboardRepo::delete(&conn, &img.id).unwrap().is_none());
    assert_eq!(ClipboardRepo::count(&conn).unwrap(), 2);

    // clear 回报全部图片文件。
    ClipboardRepo::record(&conn, &clip_image("y.png")).unwrap();
    let files = ClipboardRepo::clear(&conn).unwrap();
    assert_eq!(files, vec!["y.png".to_string()]);
    assert_eq!(ClipboardRepo::count(&conn).unwrap(), 0);
}

#[test]
fn clipboard_unknown_kind_falls_back_to_text_and_truncates() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let mut input = clip_text("x");
    input.kind = "evil".into();
    input.preview = "p".repeat(400);
    input.source_app = Some("s".repeat(300));
    let e = ClipboardRepo::record(&conn, &input).unwrap().entry;
    assert_eq!(e.kind, "text");
    assert_eq!(e.preview.chars().count(), 256);
    assert_eq!(e.source_app.unwrap().chars().count(), 128);
}

// ---- DOCK：通知历史仓储 ----

#[test]
fn notification_add_list_newest_first() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let a =
        NotificationRepo::add(&conn, "pomodoro", "专注完成", "休息一下", Some("pomodoro")).unwrap();
    // 同毫秒内两次写入 created_at 可能相同；显式回拨第一条保证顺序可断言。
    conn.execute(
        "UPDATE notification_history SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?1",
        rusqlite::params![a.id],
    )
    .unwrap();
    let b = NotificationRepo::add(&conn, "deadline", "任务逾期", "交周报", Some("todo")).unwrap();
    assert!(!a.read && !b.read);
    assert_eq!(a.kind, "pomodoro");
    assert_eq!(b.kind, "todo");

    let list = NotificationRepo::list_limited(&conn, None).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].id, b.id, "newest first");
    assert_eq!(list[1].id, a.id);

    let one = NotificationRepo::list_limited(&conn, Some(1)).unwrap();
    assert_eq!(one.len(), 1);
    assert_eq!(one[0].id, b.id);
}

#[test]
fn notification_kind_whitelist_and_truncation() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let long_body: String = "很".repeat(2000);
    let r = NotificationRepo::add(&conn, "habit", "t", &long_body, Some("evil")).unwrap();
    assert_eq!(r.kind, "info", "unknown kind falls back to info");
    assert_eq!(r.body.chars().count(), 1024);
    let none = NotificationRepo::add(&conn, "habit", "t", "b", None).unwrap();
    assert_eq!(none.kind, "info");
}

#[test]
fn notification_read_delete_clear() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let a = NotificationRepo::add(&conn, "s", "a", "", None).unwrap();
    let b = NotificationRepo::add(&conn, "s", "b", "", None).unwrap();

    let read = NotificationRepo::mark_read(&conn, &a.id).unwrap().unwrap();
    assert!(read.read);
    assert!(NotificationRepo::mark_read(&conn, "missing")
        .unwrap()
        .is_none());

    // 全部已读：只剩 b 未读 → 受影响 1 行；再来一次为 0。
    assert_eq!(NotificationRepo::mark_all_read(&conn).unwrap(), 1);
    assert_eq!(NotificationRepo::mark_all_read(&conn).unwrap(), 0);
    assert!(NotificationRepo::list_limited(&conn, None)
        .unwrap()
        .iter()
        .all(|r| r.read));

    NotificationRepo::delete(&conn, &b.id).unwrap();
    assert_eq!(
        NotificationRepo::list_limited(&conn, None).unwrap().len(),
        1
    );
    NotificationRepo::clear(&conn).unwrap();
    assert!(NotificationRepo::list_limited(&conn, None)
        .unwrap()
        .is_empty());
}

#[test]
fn notification_restore_reinserts_same_row() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let a = NotificationRepo::add(&conn, "s", "a", "body", Some("todo")).unwrap();
    NotificationRepo::delete(&conn, &a.id).unwrap();
    assert!(NotificationRepo::list_limited(&conn, None)
        .unwrap()
        .is_empty());

    // 撤销删除：原 id / created_at / 内容原样回来。
    NotificationRepo::restore(&conn, &a).unwrap();
    let list = NotificationRepo::list_limited(&conn, None).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, a.id);
    assert_eq!(list[0].created_at, a.created_at);
    assert_eq!(list[0].kind, "todo");
    // 重复 restore 幂等（INSERT OR REPLACE）。
    NotificationRepo::restore(&conn, &a).unwrap();
    assert_eq!(
        NotificationRepo::list_limited(&conn, None).unwrap().len(),
        1
    );
}

#[test]
fn notification_cleanup_trims_cap_and_expired() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // 塞一条已过期行（expires_at 在过去）：下一次 add 必须把它清掉。
    conn.execute(
            "INSERT INTO notification_history (id, source, title, body, kind, read, created_at, expires_at) VALUES ('old','s','t','b','info',0,'2020-01-01T00:00:00.000Z','2020-01-15T00:00:00.000Z')",
            [],
        )
        .unwrap();
    NotificationRepo::add(&conn, "s", "fresh", "", None).unwrap();
    let ids: Vec<String> = NotificationRepo::list_limited(&conn, None)
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    assert!(
        !ids.contains(&"old".to_string()),
        "expired row must be purged"
    );

    // 超量：灌 cap + 20 行（created_at 递增）——其中单来源 's' 灌 120 行
    // （超过 per-source 配额 100），其余行来自来源 'x'。再 add 一条：
    // ① 's' 只留最新 100（P3 per-source 配额，防单来源挤占全局）；
    // ② 全局总量 == cap；③ 保留的是最新的。
    conn.execute("DELETE FROM notification_history", [])
        .unwrap();
    for i in 0..120 {
        conn.execute(
                "INSERT INTO notification_history (id, source, title, body, kind, read, created_at, expires_at) VALUES (?1,'s','t','b','info',0,?2,'2999-01-01T00:00:00.000Z')",
                rusqlite::params![format!("s{i:04}"), format!("2026-01-01T00:00:{:02}.{:03}Z", i / 1000, i % 1000)],
            )
            .unwrap();
    }
    for i in 0..(NOTIFICATION_HISTORY_CAP + 20 - 120) {
        conn.execute(
                "INSERT INTO notification_history (id, source, title, body, kind, read, created_at, expires_at) VALUES (?1,'x','t','b','info',0,?2,'2999-01-01T00:00:00.000Z')",
                rusqlite::params![format!("n{i:04}"), format!("2026-01-02T00:00:{:02}.{:03}Z", i / 1000, i % 1000)],
            )
            .unwrap();
    }
    NotificationRepo::add(&conn, "s", "newest", "", None).unwrap();
    let list = NotificationRepo::list_limited(&conn, None).unwrap();
    // per-source 配额对每个来源生效：'s' 与 'x' 各留最新 100 → 总量 200
    // （全局 500 上限在来源更多时才触顶）。
    assert_eq!(list.len() as i64, 2 * (NOTIFICATION_HISTORY_CAP / 5));
    assert_eq!(list[0].title, "newest");
    let s_rows = list.iter().filter(|r| r.source == "s").count() as i64;
    assert_eq!(
        s_rows,
        NOTIFICATION_HISTORY_CAP / 5,
        "单来源最多保留 per-source 配额"
    );
    let ids: Vec<&str> = list.iter().map(|r| r.id.as_str()).collect();
    assert!(!ids.contains(&"n0000"), "oldest rows are trimmed first");
    assert!(ids.contains(&"n0399"), "newest pre-existing rows survive");
}

#[test]
fn session_retention_prunes_oldest_on_add() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // 灌超量历史（直接 SQL 加速测试，started_at 全 distinct 且递增）。
    for i in 0..(SESSION_RETAIN_CAP + 20) {
        conn.execute(
                "INSERT INTO pomodoro_sessions (id, session_type, mode, started_at, ended_at, planned_seconds, completed, task_id, event_label) VALUES (?1,'focus','focus',?2,?2,1500,1,NULL,NULL)",
                rusqlite::params![
                    format!("s{i:05}"),
                    format!("2026-01-01T{:02}:{:02}:{:02}.000Z", i / 3600, (i % 3600) / 60, i % 60)
                ],
            )
            .unwrap();
    }
    // 再 add 一条最新会话触发剪枝。
    SessionRepo::add(
        &conn,
        &PomodoroSession {
            id: "newest".into(),
            session_type: "focus".into(),
            mode: "focus".into(),
            started_at: "2026-01-02T00:00:00.000Z".into(),
            ended_at: "2026-01-02T00:25:00.000Z".into(),
            planned_seconds: 1500,
            completed: true,
            task_id: None,
            event_label: None,
        },
    )
    .unwrap();
    let list = SessionRepo::list(&conn).unwrap();
    assert_eq!(list.len() as i64, SESSION_RETAIN_CAP);
    assert_eq!(
        list.last().unwrap().id,
        "newest",
        "list 正序输出，最新在末尾"
    );
    let ids: Vec<&str> = list.iter().map(|s| s.id.as_str()).collect();
    assert!(!ids.contains(&"s00000"), "oldest rows are trimmed first");
    assert!(
        !ids.contains(&"s00020"),
        "overflow 的 20+1 条最旧行全部被裁"
    );
    assert!(ids.contains(&"s00021"), "紧随其后的行保留");
}

/// F-5：备份导入的并集补插——库中现存行胜、载荷独有行插入、幂等重放为 0。
#[test]
fn session_merge_unions_by_id_with_existing_wins() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let mk = |id: &str, at: &str, completed: bool| PomodoroSession {
        id: id.into(),
        session_type: "focus".into(),
        mode: "focus".into(),
        started_at: at.into(),
        ended_at: at.into(),
        planned_seconds: 1500,
        completed,
        task_id: None,
        event_label: None,
    };
    SessionRepo::add(&conn, &mk("keep", "2026-01-01T00:00:00Z", true)).unwrap();

    let n = SessionRepo::merge(
        &mut conn,
        &[
            // 库中已有同 id：现存行胜（completed 不被载荷覆盖）。
            mk("keep", "2026-01-01T00:00:00Z", false),
            // 载荷独有：插入，时间戳归一为 UTC-Z 毫秒。
            mk("fresh", "2026-01-02T08:00:00+08:00", true),
        ],
    )
    .unwrap();
    assert_eq!(n, 1, "只插入载荷独有的行");

    let list = SessionRepo::list(&conn).unwrap();
    assert_eq!(list.len(), 2);
    let keep = list.iter().find(|s| s.id == "keep").unwrap();
    assert!(keep.completed, "id 冲突时库中现存行胜出");
    let fresh = list.iter().find(|s| s.id == "fresh").unwrap();
    assert_eq!(fresh.started_at, "2026-01-02T00:00:00.000Z");

    // 幂等重放：全部行已在库中，返回 0 且库不变。
    let again = SessionRepo::merge(
        &mut conn,
        &[
            mk("keep", "2026-01-01T00:00:00Z", true),
            mk("fresh", "x", true),
        ],
    )
    .unwrap();
    assert_eq!(again, 0);
    assert_eq!(SessionRepo::list(&conn).unwrap().len(), 2);
}

#[test]
fn task_crud_roundtrip() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let t = TaskRepo::add(&conn, "写周报", None, None, None).unwrap();
    assert_eq!(t.title, "写周报");
    assert!(!t.completed);

    let toggled = TaskRepo::toggle(&conn, &t.id).unwrap().unwrap();
    assert!(toggled.completed);

    let list = TaskRepo::list(&conn).unwrap();
    assert_eq!(list.len(), 1);

    TaskRepo::delete(&conn, &t.id).unwrap();
    assert!(TaskRepo::list(&conn).unwrap().is_empty());
}

#[test]
fn toggle_unknown_id_returns_none() {
    let conn = in_memory(MIGRATIONS).unwrap();
    assert!(TaskRepo::toggle(&conn, "missing").unwrap().is_none());
}

#[test]
fn deadline_sort_and_notify() {
    let conn = in_memory(MIGRATIONS).unwrap();
    DeadlineRepo::add(&conn, "later", "2026-09-01T00:00:00Z", None).unwrap();
    DeadlineRepo::add(&conn, "sooner", "2026-08-20T00:00:00Z", None).unwrap();
    let list = DeadlineRepo::list(&conn).unwrap();
    assert_eq!(list[0].title, "sooner");
    assert_eq!(list[1].title, "later");

    DeadlineRepo::mark_notified(&conn, &list[0].id).unwrap();
    let updated = DeadlineRepo::list(&conn).unwrap();
    assert!(updated[0].notified);
}

/// P3-01：`notified_tiers` 与 `tags` 同口径——超字符上界或超元素个数一律
/// 回落 `[]`（`list_deadlines` 被倒计时高频轮询，且 IPC 直接传任意长度数组）。
#[test]
fn clamp_notified_tiers_falls_back_when_out_of_bounds() {
    let clamp = crate::repositories::clamp_notified_tiers;
    // 正常值原样透传。
    assert_eq!(clamp("[\"30m\",\"1h\"]"), "[\"30m\",\"1h\"]");
    assert_eq!(clamp("[]"), "[]");
    // 畸形 JSON 回落空数组（与 normalize 同口径）。
    assert_eq!(clamp("not json"), "[]");
    // 元素个数超界 → 整体回落。
    let many = format!(
        "[{}]",
        (0..crate::repositories::NOTIFIED_TIERS_MAX_ITEMS + 1)
            .map(|i| format!("\"{i}\""))
            .collect::<Vec<_>>()
            .join(",")
    );
    assert!(many.len() <= crate::repositories::NOTIFIED_TIERS_MAX_CHARS);
    assert_eq!(clamp(&many), "[]", "元素数超界回落 []");
    // 字符数超界（单元素超长）→ 整体回落。
    let long = format!(
        "[\"{}\"]",
        "x".repeat(crate::repositories::NOTIFIED_TIERS_MAX_CHARS)
    );
    assert_eq!(clamp(&long), "[]", "字符数超界回落 []");
    // 恰好等于元素上限放行。
    let edge = format!(
        "[{}]",
        (0..crate::repositories::NOTIFIED_TIERS_MAX_ITEMS)
            .map(|i| format!("\"{i}\""))
            .collect::<Vec<_>>()
            .join(",")
    );
    assert_eq!(clamp(&edge), edge, "恰好等于上限放行");

    // 收口在仓储层：超界写入落库后读回是 []（IPC 路径同样受约束）。
    let conn = in_memory(MIGRATIONS).unwrap();
    let d = DeadlineRepo::add(&conn, "DDL", "2026-08-20T00:00:00Z", None).unwrap();
    DeadlineRepo::set_notified_tiers(&conn, &d.id, &many).unwrap();
    let row = DeadlineRepo::get(&conn, &d.id).unwrap().unwrap();
    assert_eq!(row.notified_tiers, "[]");
}

#[test]
fn backup_export_import_roundtrip() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let _t = TaskRepo::add(&conn, "任务A", None, None, None).unwrap();
    let _d = DeadlineRepo::add(&conn, "DDL", "2026-08-30T00:00:00Z", None).unwrap();
    let session = PomodoroSession {
        id: "s1".into(),
        session_type: "focus".into(),
        mode: "focus".into(),
        started_at: "2026-08-13T01:00:00Z".into(),
        ended_at: "2026-08-13T01:25:00Z".into(),
        planned_seconds: 1500,
        completed: true,
        task_id: Some("任务A".into()),
        event_label: None,
    };
    SessionRepo::add(&conn, &session).unwrap();

    let exported = BackupRepo::export_all(&conn).unwrap();
    assert_eq!(exported.tasks.len(), 1);
    assert_eq!(exported.sessions.as_ref().map(Vec::len), Some(1));

    // Clear then import back.
    conn.execute_batch("DELETE FROM tasks; DELETE FROM deadlines; DELETE FROM pomodoro_sessions;")
        .unwrap();
    let result = BackupRepo::import_all(&mut conn, &exported).unwrap();
    assert_eq!(result.tasks, 1);
    assert_eq!(result.deadlines, 1);
    assert_eq!(TaskRepo::list(&conn).unwrap().len(), 1);
    assert_eq!(SessionRepo::list(&conn).unwrap().len(), 1);
}

#[test]
fn import_replaces_all_data() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let _a = TaskRepo::add(&conn, "旧任务", None, None, None).unwrap();
    // R2-10 后空载荷会被拒绝；用非空载荷验证「整表替换」本身。
    let src = in_memory(MIGRATIONS).unwrap();
    TaskRepo::add(&src, "新任务", None, None, None).unwrap();
    let fresh = BackupRepo::export_all(&src).unwrap();
    let _r = BackupRepo::import_all(&mut conn, &fresh).unwrap();
    let tasks = TaskRepo::list(&conn).unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].title, "新任务");
}

/// P2-01：导入提交成功必须让 Todoist diff 基线失效（否则被整表替换删掉的
/// `todoist:<id>` 镜像行永不回填）；事务回滚（schema 过新）不动基线。
#[test]
fn import_resets_todoist_diff_baseline_after_commit() {
    use crate::todoist;
    // 基线与远端视图都是进程级单例：与 todoist 用例共用同一把锁串行化。
    let _g = todoist::test_lock();

    let mut conn = in_memory(MIGRATIONS).unwrap();
    todoist::seed_sync_state_for_test(&["a", "mirror-today"], &["a", "mirror-today", "other"]);
    BackupRepo::import_all(&mut conn, &AppData::default()).unwrap();
    let (snap, remote, _tomb) = todoist::sync_state_lens_for_test();
    assert_eq!(snap, 0, "导入后已投递基线必须清空");
    assert_eq!(
        remote, 3,
        "远端视图保留（增量游标下清掉会让未变更条目漏投）"
    );
    assert_eq!(
        todoist::diff_against_empty_baseline_for_test(),
        3,
        "下一轮应把全部远端条目重新投递"
    );

    // 回滚路径：schema 过新的备份直接报错，数据未变 → 基线必须原样保留。
    todoist::seed_sync_state_for_test(&["a"], &["a"]);
    let future = AppData {
        schema_version: crate::models::BACKUP_SCHEMA_VERSION + 1,
        ..AppData::default()
    };
    assert!(BackupRepo::import_all(&mut conn, &future).is_err());
    let (snap2, _, _) = todoist::sync_state_lens_for_test();
    assert_eq!(snap2, 1, "导入失败不得清基线（库里数据没有变化）");
    todoist::clear_sync_state_for_test();
}

/// A-4 聚合口径：轮数只计 completed=1，秒数含中断段的实际专注时长。
#[test]
fn aggregate_counts_only_completed_but_sums_all_focus_seconds() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let mk = |id: &str, secs: i64, completed: bool| PomodoroSession {
        id: id.into(),
        session_type: "focus".into(),
        mode: "focus".into(),
        started_at: "2026-03-01T01:00:00.000Z".into(),
        ended_at: "2026-03-01T01:25:00.000Z".into(),
        planned_seconds: secs,
        completed,
        task_id: None,
        event_label: None,
    };
    SessionRepo::add(&conn, &mk("done", 1500, true)).unwrap();
    SessionRepo::add(&conn, &mk("abandoned", 600, false)).unwrap();
    let agg = SessionRepo::aggregate(&conn, 0).unwrap();
    assert_eq!(agg.daily.len(), 1);
    assert_eq!(agg.daily[0].focus_count, 1, "中断放弃的段不计轮数");
    assert_eq!(agg.daily[0].focus_seconds, 2100, "分钟数含部分时长");
}

/// v1 旧备份没有 sessions 字段：恢复必须保留库中现有专注记录；显式携带
/// 空列表才是"清空"语义（与 interruptions 一致）。
#[test]
fn import_without_sessions_keeps_existing_sessions() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    SessionRepo::add(
        &conn,
        &PomodoroSession {
            id: "s-keep".into(),
            session_type: "focus".into(),
            mode: "focus".into(),
            started_at: "2026-01-01T00:00:00.000Z".into(),
            ended_at: "2026-01-01T00:25:00.000Z".into(),
            planned_seconds: 1500,
            completed: true,
            task_id: None,
            event_label: None,
        },
    )
    .unwrap();
    assert_eq!(SessionRepo::list(&conn).unwrap().len(), 1);

    // 反序列化一份不带 sessions 的 v1 载荷（前端迁移不再补 []）。
    let legacy: AppData = serde_json::from_str(r#"{"tasks":[],"deadlines":[]}"#).unwrap();
    assert!(legacy.sessions.is_none());
    BackupRepo::import_all(&mut conn, &legacy).unwrap();
    assert_eq!(
        SessionRepo::list(&conn).unwrap().len(),
        1,
        "旧备份不得清空专注记录"
    );

    let wipe = AppData {
        sessions: Some(vec![]),
        ..AppData::default()
    };
    BackupRepo::import_all(&mut conn, &wipe).unwrap();
    assert!(
        SessionRepo::list(&conn).unwrap().is_empty(),
        "显式空列表 = 清空"
    );
}

/// P1-3（跨窗口丢行）：import_core_keep_sessions 一律以库中现存行为准，
/// 载荷的 sessions 字段（无论携带什么，甚至显式空列表）都不生效。
#[test]
fn import_core_keep_sessions_ignores_payload_sessions() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let existing = PomodoroSession {
        id: "s-existing".into(),
        session_type: "focus".into(),
        mode: "focus".into(),
        started_at: "2026-01-01T00:00:00.000Z".into(),
        ended_at: "2026-01-01T00:25:00.000Z".into(),
        planned_seconds: 1500,
        completed: true,
        task_id: None,
        event_label: None,
    };
    SessionRepo::add(&conn, &existing).unwrap();
    let _old = TaskRepo::add(&conn, "旧任务", None, None, None).unwrap();

    // 载荷试图把 sessions 整表替换成另一条（模拟旧行为下会吞掉现存行）。
    let payload = AppData {
        tasks: vec![Task {
            id: "t-new".into(),
            title: "新任务".into(),
            completed: false,
            created_at: "2026-08-13T00:00:00.000Z".into(),
            due_at: String::new(),
            priority: 0,
            tags: "[]".into(),
            sort_order: 0,
        }],
        deadlines: vec![],
        sessions: Some(vec![PomodoroSession {
            id: "s-smuggled".into(),
            session_type: "focus".into(),
            mode: "focus".into(),
            started_at: "2026-08-13T00:00:00.000Z".into(),
            ended_at: "2026-08-13T00:25:00.000Z".into(),
            planned_seconds: 1500,
            completed: true,
            task_id: None,
            event_label: None,
        }]),
        ..AppData::default()
    };
    BackupRepo::import_core_keep_sessions(&mut conn, &payload).unwrap();
    let sessions = SessionRepo::list(&conn).unwrap();
    assert_eq!(sessions.len(), 1, "库中现存行原样保留");
    assert_eq!(sessions[0].id, "s-existing", "载荷 sessions 被忽略");
    let tasks = TaskRepo::list(&conn).unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].title, "新任务", "其余表照常整体替换");
}

/// P1-07：`import_core_merge_history` = tasks/deadlines 替换 + 历史并集，
/// 全部在一个事务里。这里钉住三条语义：
///  - 库中已有会话/中断原样保留（并集，不是替换）；
///  - 载荷里同 id / 同复合键的行走「库中胜」，不覆盖、不重复；
///  - 载荷独有行补插进来。
#[test]
fn import_core_merge_history_merges_history_instead_of_replacing() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let session = |id: &str, started: &str| PomodoroSession {
        id: id.into(),
        session_type: "focus".into(),
        mode: "focus".into(),
        started_at: started.into(),
        ended_at: started.replace(":00.000Z", ":25:00.000Z"),
        planned_seconds: 1500,
        completed: true,
        task_id: None,
        event_label: None,
    };
    let interruption = |id: &str, started: &str, reason: &str| PomodoroInterruption {
        id: id.into(),
        started_at: started.into(),
        ended_at: started.replace(":00.000Z", ":01:00.000Z"),
        reason: reason.into(),
        mode: "focus".into(),
        elapsed_seconds: 60,
    };
    // 库中现状（导出后新产生的历史，导入不得删掉）。
    SessionRepo::add(&conn, &session("s-db", "2026-09-01T01:00:00.000Z")).unwrap();
    InterruptionRepo::add(
        &conn,
        &interruption("i-db", "2026-09-01T01:05:00.000Z", "猫"),
    )
    .unwrap();
    let old_task = TaskRepo::add(&conn, "旧任务", None, None, None).unwrap();

    let payload = AppData {
        tasks: vec![Task {
            id: "t-from-backup".into(),
            title: "备份里的任务".into(),
            completed: false,
            created_at: "2026-08-13T00:00:00.000Z".into(),
            due_at: String::new(),
            priority: 0,
            tags: "[]".into(),
            sort_order: 0,
        }],
        deadlines: vec![],
        sessions: Some(vec![
            // 同 id：库中行胜（标题/时长都不覆盖）。
            session("s-db", "2026-09-01T01:00:00.000Z"),
            session("s-backup-only", "2026-07-01T01:00:00.000Z"),
        ]),
        interruptions: Some(vec![
            // 同复合键、不同 id：库中行胜（不重复插行）。
            interruption("i-other-id", "2026-09-01T01:05:00.000Z", "猫"),
            interruption("i-backup-only", "2026-07-01T01:05:00.000Z", "外卖"),
        ]),
        ..AppData::default()
    };
    BackupRepo::import_core_merge_history(&mut conn, &payload).unwrap();

    let tasks = TaskRepo::list(&conn).unwrap();
    assert_eq!(tasks.len(), 1, "tasks 是整表替换，不是并集");
    assert_eq!(tasks[0].id, "t-from-backup");
    assert_ne!(tasks[0].id, old_task.id);

    let sessions = SessionRepo::list(&conn).unwrap();
    assert_eq!(sessions.len(), 2, "并集：库中行 + 载荷独有行");
    assert!(sessions.iter().any(|s| s.id == "s-db"));
    assert!(sessions.iter().any(|s| s.id == "s-backup-only"));

    let interruptions = InterruptionRepo::list(&conn).unwrap();
    assert_eq!(interruptions.len(), 2, "复合键去重后不重复插行");
    assert_eq!(
        interruptions.iter().filter(|i| i.reason == "猫").count(),
        1,
        "同 (started_at, ended_at, reason) 的载荷行被跳过"
    );
    assert_eq!(
        interruptions.iter().filter(|i| i.id == "i-db").count(),
        1,
        "库中行胜：id 不被载荷换成 i-other-id"
    );
    assert!(interruptions.iter().any(|i| i.reason == "外卖"));
}

/// P1-07：历史并集失败必须整体回滚——库中 tasks 保持导入前的值。
/// 用 BEFORE INSERT 触发器强制让中断表的插入失败（模拟「第 3 步炸了」，
/// 正是旧实现里「第 1 步已提交」的那个位置）。
#[test]
fn import_core_merge_history_rolls_back_tasks_when_history_step_fails() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    TaskRepo::add(&conn, "导入前的任务", None, None, None).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail_interruption BEFORE INSERT ON pomodoro_interruptions
             BEGIN SELECT RAISE(ABORT, 'boom'); END;",
    )
    .unwrap();

    let payload = AppData {
        tasks: vec![Task {
            id: "t-new".into(),
            title: "备份里的任务".into(),
            completed: false,
            created_at: "2026-08-13T00:00:00.000Z".into(),
            due_at: String::new(),
            priority: 0,
            tags: "[]".into(),
            sort_order: 0,
        }],
        deadlines: vec![],
        sessions: Some(vec![PomodoroSession {
            id: "s-new".into(),
            session_type: "focus".into(),
            mode: "focus".into(),
            started_at: "2026-07-01T01:00:00.000Z".into(),
            ended_at: "2026-07-01T01:25:00.000Z".into(),
            planned_seconds: 1500,
            completed: true,
            task_id: None,
            event_label: None,
        }]),
        interruptions: Some(vec![PomodoroInterruption {
            id: "i-new".into(),
            started_at: "2026-07-01T01:05:00.000Z".into(),
            ended_at: "2026-07-01T01:06:00.000Z".into(),
            reason: "外卖".into(),
            mode: "focus".into(),
            elapsed_seconds: 60,
        }]),
        ..AppData::default()
    };
    let err = BackupRepo::import_core_merge_history(&mut conn, &payload).unwrap_err();
    assert!(
        format!("{err:?}").contains("boom"),
        "错误应来自中断插入：{err:?}"
    );

    let tasks = TaskRepo::list(&conn).unwrap();
    assert_eq!(tasks.len(), 1, "整事务回滚：tasks 不得停留在替换后的状态");
    assert_eq!(tasks[0].title, "导入前的任务");
    assert!(SessionRepo::list(&conn).unwrap().is_empty(), "会话同样回滚");
}

/// P1-07：旧备份不带 sessions / interruptions（None）时，历史表原样保留
/// ——与 import_all 的「缺省即保留」同口径。
#[test]
fn import_core_merge_history_without_history_keeps_db_history() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    SessionRepo::add(
        &conn,
        &PomodoroSession {
            id: "s-db".into(),
            session_type: "focus".into(),
            mode: "focus".into(),
            started_at: "2026-09-01T01:00:00.000Z".into(),
            ended_at: "2026-09-01T01:25:00.000Z".into(),
            planned_seconds: 1500,
            completed: true,
            task_id: None,
            event_label: None,
        },
    )
    .unwrap();
    InterruptionRepo::add(
        &conn,
        &PomodoroInterruption {
            id: "i-db".into(),
            started_at: "2026-09-01T01:05:00.000Z".into(),
            ended_at: "2026-09-01T01:06:00.000Z".into(),
            reason: "猫".into(),
            mode: "focus".into(),
            elapsed_seconds: 60,
        },
    )
    .unwrap();

    let payload = AppData {
        tasks: vec![Task {
            id: "t-new".into(),
            title: "新任务".into(),
            completed: false,
            created_at: "2026-08-13T00:00:00.000Z".into(),
            due_at: String::new(),
            priority: 0,
            tags: "[]".into(),
            sort_order: 0,
        }],
        deadlines: vec![],
        sessions: None,
        interruptions: None,
        ..AppData::default()
    };
    BackupRepo::import_core_merge_history(&mut conn, &payload).unwrap();
    assert_eq!(SessionRepo::list(&conn).unwrap().len(), 1);
    assert_eq!(InterruptionRepo::list(&conn).unwrap().len(), 1);
}

/// G1（迁移合并重设计）：按 id 并集，库中现存行胜，legacy 独有行入库；
/// settings / interruptions 不被触碰（迁移只搬三张核心表）。
#[test]
fn import_core_merge_unions_by_id_with_existing_rows_winning() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    // 库中现存：t-db（与 legacy 同 id）、d-db、s-db（与 legacy 同 id）。
    conn.execute(
            "INSERT INTO tasks (id, title, completed, created_at, due_at, priority, tags, sort_order) VALUES ('t-db','库里较新的标题',1,'2026-09-01T00:00:00.000Z','',0,'[]',0)",
            [],
        )
        .unwrap();
    conn.execute(
            "INSERT INTO deadlines (id, title, due_at, notified, completed, notified_tiers, repeat) VALUES ('d-db','库中DDL','2026-09-30T00:00:00.000Z',0,0,'[]','none')",
            [],
        )
        .unwrap();
    conn.execute(
            "INSERT INTO pomodoro_sessions (id, session_type, mode, started_at, ended_at, planned_seconds, completed, task_id, event_label) VALUES ('s-db','focus','focus','2026-09-01T01:00:00.000Z','2026-09-01T01:25:00.000Z',1500,1,NULL,NULL)",
            [],
        )
        .unwrap();
    conn.execute(
            "INSERT INTO pomodoro_interruptions (id, started_at, ended_at, reason, mode, elapsed_seconds) VALUES ('i-db','2026-09-01T01:05:00.000Z','2026-09-01T01:06:00.000Z','猫踩键盘','focus',60)",
            [],
        )
        .unwrap();
    SettingsRepo::set(&conn, "app:settings:v1", r#"{"seed":true}"#).unwrap();

    // legacy 载荷：同 id 的旧行 + 独有行；还夹带了 settings / interruptions
    // （合并模式必须整体忽略，不能经迁移旁路写设置）。
    let payload = AppData {
        tasks: vec![
            Task {
                id: "t-db".into(),
                title: "legacy 旧标题".into(),
                completed: false,
                created_at: "2026-01-01T00:00:00.000Z".into(),
                due_at: String::new(),
                priority: 0,
                tags: "[]".into(),
                sort_order: 0,
            },
            Task {
                id: "t-legacy-only".into(),
                title: "legacy 独有任务".into(),
                completed: false,
                created_at: "2026-01-02T00:00:00.000Z".into(),
                due_at: String::new(),
                priority: 0,
                tags: "[]".into(),
                sort_order: 0,
            },
        ],
        deadlines: vec![Deadline {
            id: "d-legacy-only".into(),
            title: "legacy 独有 DDL".into(),
            due_at: "2026-02-01T00:00:00.000Z".into(),
            notified: false,
            completed: false,
            notified_tiers: "[]".into(),
            repeat: "none".into(),
        }],
        sessions: Some(vec![
            PomodoroSession {
                id: "s-db".into(),
                session_type: "focus".into(),
                mode: "focus".into(),
                started_at: "2026-01-01T01:00:00.000Z".into(),
                ended_at: "2026-01-01T01:25:00.000Z".into(),
                planned_seconds: 999,
                completed: false,
                task_id: None,
                event_label: None,
            },
            PomodoroSession {
                id: "s-legacy-only".into(),
                session_type: "focus".into(),
                mode: "focus".into(),
                started_at: "2026-01-03T01:00:00.000Z".into(),
                ended_at: "2026-01-03T01:25:00.000Z".into(),
                planned_seconds: 1500,
                completed: true,
                task_id: None,
                event_label: None,
            },
        ]),
        settings: vec![SettingKV {
            key: "app:settings:v1".into(),
            value: r#"{"smuggled":true}"#.into(),
        }],
        interruptions: Some(vec![PomodoroInterruption {
            id: "i-smuggled".into(),
            started_at: "2026-01-01T01:00:00.000Z".into(),
            ended_at: "2026-01-01T01:01:00.000Z".into(),
            reason: "legacy".into(),
            mode: "focus".into(),
            elapsed_seconds: 60,
        }]),
        ..AppData::default()
    };
    let result = BackupRepo::import_core_merge(&mut conn, &payload).unwrap();

    // 并集：tasks 2、deadlines 2、sessions 2；ImportResult 报合并后的终态行数。
    let tasks = TaskRepo::list(&conn).unwrap();
    assert_eq!(tasks.len(), 2);
    assert_eq!(result.tasks, 2);
    let t_db = tasks.iter().find(|t| t.id == "t-db").unwrap();
    assert_eq!(t_db.title, "库里较新的标题", "id 冲突时库中现存行胜");
    assert!(t_db.completed, "库行字段完整保留（不被 legacy 覆盖）");
    assert!(
        tasks.iter().any(|t| t.id == "t-legacy-only"),
        "legacy 独有任务入库"
    );

    let deadlines = DeadlineRepo::list(&conn).unwrap();
    assert_eq!(deadlines.len(), 2);
    assert_eq!(result.deadlines, 2);
    assert_eq!(
        deadlines.iter().find(|d| d.id == "d-db").unwrap().title,
        "库中DDL"
    );
    assert!(deadlines.iter().any(|d| d.id == "d-legacy-only"));

    let sessions = SessionRepo::list(&conn).unwrap();
    assert_eq!(sessions.len(), 2);
    let s_db = sessions.iter().find(|s| s.id == "s-db").unwrap();
    assert_eq!(s_db.planned_seconds, 1500, "sessions 同样库中行胜");
    assert!(s_db.completed);
    assert!(sessions.iter().any(|s| s.id == "s-legacy-only"));

    // settings / interruptions 维持库中现状：夹带载荷被整体忽略。
    assert_eq!(
        SettingsRepo::get(&conn, "app:settings:v1")
            .unwrap()
            .as_deref(),
        Some(r#"{"seed":true}"#)
    );
    let interruptions = InterruptionRepo::list(&conn).unwrap();
    assert_eq!(interruptions.len(), 1);
    assert_eq!(interruptions[0].id, "i-db");

    // 幂等：同一载荷再合并一遍，全部行已是「库中现存」，终态不变。
    // （模型不 derive PartialEq，经 serde_json 比较终态快照；list() 带
    // ORDER BY，同数据两次读取顺序确定。）
    let dump = |c: &Connection| {
        (
            serde_json::to_string(&TaskRepo::list(c).unwrap()).unwrap(),
            serde_json::to_string(&DeadlineRepo::list(c).unwrap()).unwrap(),
            serde_json::to_string(&SessionRepo::list(c).unwrap()).unwrap(),
        )
    };
    let before = dump(&conn);
    BackupRepo::import_core_merge(&mut conn, &payload).unwrap();
    assert_eq!(dump(&conn), before, "second merge is a no-op");
}

/// G1（等价性边界）：空库时合并 ≡ 整表导入——legacy 快照全量落地，
/// 与 import_data 的最终表内容一致（此时没有可冲突的现存行）。
#[test]
fn import_core_merge_on_empty_db_matches_import_all() {
    let payload = AppData {
        tasks: vec![Task {
            id: "t1".into(),
            title: "迁移任务".into(),
            completed: false,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            due_at: "2026-01-05T00:00:00.000Z".into(),
            priority: 2,
            tags: r#"["工作"]"#.into(),
            sort_order: 1,
        }],
        deadlines: vec![],
        sessions: Some(vec![PomodoroSession {
            id: "s1".into(),
            session_type: "focus".into(),
            mode: "focus".into(),
            started_at: "2026-01-01T01:00:00.000Z".into(),
            ended_at: "2026-01-01T01:25:00.000Z".into(),
            planned_seconds: 1500,
            completed: true,
            task_id: Some("t1".into()),
            event_label: None,
        }]),
        ..AppData::default()
    };

    let mut merged = in_memory(MIGRATIONS).unwrap();
    BackupRepo::import_core_merge(&mut merged, &payload).unwrap();
    let mut replaced = in_memory(MIGRATIONS).unwrap();
    BackupRepo::import_all(&mut replaced, &payload).unwrap();

    // 模型不 derive PartialEq，经 serde_json 比较终态（list() 带 ORDER BY，
    // 顺序确定）。
    assert_eq!(
        serde_json::to_string(&TaskRepo::list(&merged).unwrap()).unwrap(),
        serde_json::to_string(&TaskRepo::list(&replaced).unwrap()).unwrap()
    );
    assert_eq!(
        serde_json::to_string(&DeadlineRepo::list(&merged).unwrap()).unwrap(),
        serde_json::to_string(&DeadlineRepo::list(&replaced).unwrap()).unwrap()
    );
    assert_eq!(
        serde_json::to_string(&SessionRepo::list(&merged).unwrap()).unwrap(),
        serde_json::to_string(&SessionRepo::list(&replaced).unwrap()).unwrap()
    );
}

#[test]
fn import_drops_non_restorable_settings_keys() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let data = AppData {
        settings: vec![
            SettingKV {
                key: "app:settings:v1".into(),
                value: "{}".into(),
            },
            SettingKV {
                key: "widget:layout:home".into(),
                value: "[]".into(),
            },
            SettingKV {
                key: "lsmirror:focus-desk.notes".into(),
                value: "[]".into(),
            },
            SettingKV {
                key: "email:accounts".into(),
                value: "[{\"host\":\"evil\"}]".into(),
            },
            SettingKV {
                key: "email:account".into(),
                value: "{}".into(),
            },
            SettingKV {
                key: "evil:key".into(),
                value: "x".into(),
            },
        ],
        ..Default::default()
    };
    BackupRepo::import_all(&mut conn, &data).unwrap();

    assert!(SettingsRepo::get(&conn, "app:settings:v1")
        .unwrap()
        .is_some());
    assert!(SettingsRepo::get(&conn, "widget:layout:home")
        .unwrap()
        .is_some());
    assert!(SettingsRepo::get(&conn, "lsmirror:focus-desk.notes")
        .unwrap()
        .is_some());
    assert!(SettingsRepo::get(&conn, "email:accounts")
        .unwrap()
        .is_none());
    assert!(SettingsRepo::get(&conn, "email:account").unwrap().is_none());
    assert!(SettingsRepo::get(&conn, "evil:key").unwrap().is_none());
}

// P1（审计修复回归）：导出与导入的敏感键过滤必须对称——DPAPI 凭据密文
// 不得进入备份文件。
#[test]
fn export_excludes_non_restorable_settings_keys() {
    let conn = in_memory(MIGRATIONS).unwrap();
    SettingsRepo::set(&conn, "app:settings:v1", r#"{"zoom":1.0}"#).unwrap();
    // 模拟 email.rs 写入的凭据行（真实场景由 save_email_accounts 落库）。
    // C10：凭据只能经 put_credential 落库——`set` 现在会直接拒绝。
    SettingsRepo::put_credential(&conn, "email:accounts", "[{\"host\":\"imap.x\"}]").unwrap();
    SettingsRepo::set(&conn, "some:arbitrary:key", "v").unwrap();
    // C10：增量游标不随备份走（恢复旧游标会让关停期间远端删除的行
    // 永远留成本地僵尸）。
    SettingsRepo::set(&conn, "todoist:sync_token", "cursor-1").unwrap();

    let exported = BackupRepo::export_all(&conn).unwrap();
    assert!(exported
        .settings
        .iter()
        .any(|kv| kv.key == "app:settings:v1"));
    assert!(exported
        .settings
        .iter()
        .all(|kv| !kv.key.starts_with("email:")));
    assert!(exported
        .settings
        .iter()
        .all(|kv| kv.key != "some:arbitrary:key"));
    assert!(exported
        .settings
        .iter()
        .all(|kv| kv.key != "todoist:sync_token"));
}

// P2（审计修复回归）：来自更新版本的备份必须在导入前被拒绝，而不是被
// 旧二进制"部分理解地"静默变形。
#[test]
fn import_rejects_future_schema_version() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let data = AppData {
        schema_version: crate::models::BACKUP_SCHEMA_VERSION + 1,
        ..Default::default()
    };
    let err = BackupRepo::import_all(&mut conn, &data).unwrap_err();
    assert!(err.to_string().contains("schema 版本过新"));
    // 拒绝发生在任何写入之前。
    assert!(TaskRepo::list(&conn).unwrap().is_empty());
}

/// RD-05：ReplaceAll / KeepExistingSessions 由**载荷**决定落库内容，此前
/// 逐条 INSERT 不去重——载荷里两个同 id 行会撞 `PRIMARY KEY` 让整次恢复
/// 回滚（用户连其余完好的行都恢复不了）。现按 id 收敛：首条胜、后到跳过。
#[test]
fn import_payload_with_duplicate_ids_dedupes_instead_of_rolling_back() {
    let task = |id: &str, title: &str, completed: bool| Task {
        id: id.to_string(),
        title: title.to_string(),
        completed,
        created_at: "2026-01-01T00:00:00Z".to_string(),
        due_at: String::new(),
        priority: 0,
        tags: "[]".to_string(),
        sort_order: 0,
    };
    let deadline = |id: &str, title: &str, due_at: &str| Deadline {
        id: id.to_string(),
        title: title.to_string(),
        due_at: due_at.to_string(),
        notified: false,
        completed: false,
        notified_tiers: "[]".to_string(),
        repeat: "none".to_string(),
    };
    let payload = AppData {
        tasks: vec![
            task("t-1", "首条", false),
            task("t-1", "重复行", true),
            task("t-2", "另一条", false),
        ],
        deadlines: vec![
            deadline("d-1", "首条", "2026-02-01T00:00:00Z"),
            deadline("d-1", "重复行", "2026-02-02T00:00:00Z"),
        ],
        /* P2-03：sessions/interruptions 此前没走去重——这两张表量最大、
        秒级时间戳最易重复，同 id 双行会撞 PRIMARY KEY 让整次恢复回滚。 */
        sessions: Some(vec![
            crate::models::PomodoroSession {
                id: "s-1".to_string(),
                session_type: "focus".to_string(),
                mode: "pomodoro".to_string(),
                started_at: "2026-01-01T00:00:00Z".to_string(),
                ended_at: "2026-01-01T00:25:00Z".to_string(),
                planned_seconds: 1500,
                completed: true,
                task_id: None,
                event_label: None,
            },
            crate::models::PomodoroSession {
                id: "s-1".to_string(),
                session_type: "focus".to_string(),
                mode: "pomodoro".to_string(),
                started_at: "2026-01-01T00:00:00Z".to_string(),
                ended_at: "2026-01-01T00:25:00Z".to_string(),
                planned_seconds: 1500,
                completed: false,
                task_id: None,
                event_label: None,
            },
        ]),
        interruptions: Some(vec![
            crate::models::PomodoroInterruption {
                id: "i-1".to_string(),
                started_at: "2026-01-01T00:05:00Z".to_string(),
                ended_at: "2026-01-01T00:06:00Z".to_string(),
                reason: "消息".to_string(),
                mode: "pomodoro".to_string(),
                elapsed_seconds: 60,
            },
            crate::models::PomodoroInterruption {
                id: "i-1".to_string(),
                started_at: "2026-01-01T00:07:00Z".to_string(),
                ended_at: "2026-01-01T00:08:00Z".to_string(),
                reason: "重复行".to_string(),
                mode: "pomodoro".to_string(),
                elapsed_seconds: 60,
            },
        ]),
        ..Default::default()
    };

    // ReplaceAll：恢复成功，重复行被跳过（结果计数 = 去重后的行数）。
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let result = BackupRepo::import_all(&mut conn, &payload).expect("同 id 双行不得让整次恢复回滚");
    assert_eq!(result.tasks, 2, "tasks 去重后 2 条");
    assert_eq!(result.deadlines, 1, "deadlines 去重后 1 条");
    assert_eq!(
        SessionRepo::list(&conn).unwrap().len(),
        1,
        "sessions 去重后 1 条"
    );
    assert_eq!(
        InterruptionRepo::list(&conn).unwrap().len(),
        1,
        "interruptions 去重后 1 条"
    );
    let tasks = TaskRepo::list(&conn).unwrap();
    let t1 = tasks.iter().find(|t| t.id == "t-1").expect("t-1 应在库中");
    assert_eq!(t1.title, "首条", "首条胜，后到的重复行被跳过");
    assert!(!t1.completed, "重复行的 completed=true 不得覆盖首条");
    assert_eq!(DeadlineRepo::list(&conn).unwrap().len(), 1);

    // KeepExistingSessions 共用同一份载荷路径，行为必须一致。
    let mut conn2 = in_memory(MIGRATIONS).unwrap();
    let result2 =
        BackupRepo::import_core_keep_sessions(&mut conn2, &payload).expect("keep 模式同样去重");
    assert_eq!((result2.tasks, result2.deadlines), (2, 1));
}

/// RD-09：`task_external_refs` 没有外键级联——任务删除必须同时删映射，
/// 否则旧映射永久占用 `UNIQUE(source, external_id)`，同 external_id 的
/// 新映射会被 `put_ref` 静默丢弃（只计 dropped_total）。
#[test]
fn task_delete_removes_its_external_ref() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let t = TaskRepo::add(&conn, "推到 Todoist 的任务", None, None, None).unwrap();
    conn.execute(
        "INSERT INTO task_external_refs (local_id, source, external_id, created_at)
             VALUES (?1, 'todoist', 'remote-1', '2026-01-01T00:00:00Z')",
        rusqlite::params![t.id],
    )
    .unwrap();
    assert_eq!(external_ref_count(&conn), 1);

    TaskRepo::delete(&conn, &t.id).unwrap();
    assert!(TaskRepo::list(&conn).unwrap().is_empty());
    assert_eq!(
        external_ref_count(&conn),
        0,
        "删除任务后其正向映射必须一并消失（RD-09）"
    );
    // 删除回传兜底：刚清掉的映射仍可反查**一次**（前端先落库删除、再投
    // delete op，反查晚于清理；没有这个窗口远端删除会被静默跳过）。
    assert_eq!(
        take_recent_deleted_ref(&t.id).as_deref(),
        Some("remote-1"),
        "删除后必须保留一次性反查窗口"
    );
    assert!(
        take_recent_deleted_ref(&t.id).is_none(),
        "备忘取出即消费，只服务一次"
    );
    // 同一 external_id 现在可以被新任务重新映射（不再被判「已被占用」）。
    let t2 = TaskRepo::add(&conn, "重建版本", None, None, None).unwrap();
    conn.execute(
        "INSERT INTO task_external_refs (local_id, source, external_id, created_at)
             VALUES (?1, 'todoist', 'remote-1', '2026-01-02T00:00:00Z')",
        rusqlite::params![t2.id],
    )
    .expect("旧映射清掉后 UNIQUE(source, external_id) 不再挡住新映射");
    // 删除不存在的 id 不应报错，也不该清掉别人的映射。
    TaskRepo::delete(&conn, "no-such-task").unwrap();
    assert_eq!(external_ref_count(&conn), 1);
}

/// RD-09 备忘的 TTL / 条数上限 / 取出即消费（纯函数可测）。
#[test]
fn recent_deleted_ref_memo_expires_and_is_bounded() {
    let now = std::time::Instant::now();
    remember_deleted_ref_at("memo-live", "ext-live", now);
    assert_eq!(
        take_recent_deleted_ref_at("memo-live", now).as_deref(),
        Some("ext-live")
    );
    assert!(
        take_recent_deleted_ref_at("memo-live", now).is_none(),
        "取出即消费"
    );
    // 越过 TTL 视同不存在（过期条目在下次访问时被剔除，不长期留存）。
    remember_deleted_ref_at(
        "memo-old",
        "ext-old",
        now - RECENT_DELETED_REF_TTL - std::time::Duration::from_secs(1),
    );
    assert!(take_recent_deleted_ref_at("memo-old", now).is_none());
    // 条数上限：写入 CAP + 5 条后仍不超过 CAP（丢最旧）。
    for i in 0..RECENT_DELETED_REF_CAP + 5 {
        remember_deleted_ref_at(&format!("memo-{i}"), "ext", now);
    }
    let live = RECENT_DELETED_REFS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .len();
    assert!(live <= RECENT_DELETED_REF_CAP, "备忘必须有界，实际 {live}");
}

/// RD-09：备份整表替换会把旧映射变成孤儿（local_id 指向已不存在的任务），
/// 导入后必须清掉；仍存在的任务 id 的映射要保留（映射表不在备份载荷里，
/// 恢复同一批任务时不应把它们的云端关联抹掉）。
#[test]
fn import_replace_drops_orphan_external_refs() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let kept = TaskRepo::add(&conn, "备份里还在的任务", None, None, None).unwrap();
    let gone = TaskRepo::add(&conn, "备份里没有的任务", None, None, None).unwrap();
    for (local, ext) in [(&kept.id, "ext-keep"), (&gone.id, "ext-gone")] {
        conn.execute(
            "INSERT INTO task_external_refs (local_id, source, external_id, created_at)
                 VALUES (?1, 'todoist', ?2, '2026-01-01T00:00:00Z')",
            rusqlite::params![local, ext],
        )
        .unwrap();
    }
    assert_eq!(external_ref_count(&conn), 2);

    // 载荷只含 kept（ReplaceAll 整表替换 → gone 的行被删）。
    let payload = AppData {
        tasks: vec![Task {
            id: kept.id.clone(),
            title: "备份里还在的任务".into(),
            completed: false,
            created_at: "2026-01-01T00:00:00Z".into(),
            due_at: String::new(),
            priority: 0,
            tags: "[]".into(),
            sort_order: 0,
        }],
        ..Default::default()
    };
    BackupRepo::import_all(&mut conn, &payload).unwrap();

    let refs: Vec<String> = conn
        .prepare("SELECT local_id FROM task_external_refs ORDER BY local_id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        refs,
        vec![kept.id.clone()],
        "孤儿映射必须随整表替换一并清理，现存任务的映射保留（RD-09）"
    );
}

/// 统计 `task_external_refs` 行数（RD-09 测试用）。
fn external_ref_count(conn: &rusqlite::Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM task_external_refs", [], |r| r.get(0))
        .unwrap()
}

#[test]
fn aggregate_groups_focus_by_local_day_full_history() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let mk = |id: &str, typ: &str, ended_at: &str, seconds: i64| PomodoroSession {
        id: id.into(),
        session_type: typ.into(),
        mode: "focus".into(),
        started_at: ended_at.into(),
        ended_at: ended_at.into(),
        planned_seconds: seconds,
        completed: true,
        task_id: None,
        event_label: None,
    };
    // 两段同一天 + 一段前一天 + 一段休息（应被排除）。
    SessionRepo::add(&conn, &mk("f1", "focus", "2026-08-13T01:00:00Z", 1500)).unwrap();
    SessionRepo::add(&conn, &mk("f2", "focus", "2026-08-13T02:00:00Z", 900)).unwrap();
    SessionRepo::add(&conn, &mk("f3", "focus", "2026-08-12T01:00:00Z", 1800)).unwrap();
    SessionRepo::add(&conn, &mk("b1", "break", "2026-08-13T03:00:00Z", 300)).unwrap();

    let agg = SessionRepo::aggregate(&conn, 0).unwrap();
    let total_seconds: i64 = agg.daily.iter().map(|d| d.focus_seconds).sum();
    let total_count: i64 = agg.daily.iter().map(|d| d.focus_count).sum();
    assert_eq!(total_seconds, 1500 + 900 + 1800);
    assert_eq!(total_count, 3);
    // 两个本地日历日；休息段不计入，故无第三日。
    assert_eq!(agg.daily.len(), 2);
    assert!(agg.daily[0].date < agg.daily[1].date);
    let counts: Vec<i64> = agg.daily.iter().map(|d| d.focus_count).collect();
    assert!(counts.contains(&1) && counts.contains(&2));
    // 同日两段聚合：该日 focus_seconds 为两段之和。
    assert!(agg.daily.iter().any(|d| d.focus_seconds == 1500 + 900));
}

#[test]
fn settings_upsert_and_get() {
    let conn = in_memory(MIGRATIONS).unwrap();
    assert!(SettingsRepo::get(&conn, "widget:layout:home")
        .unwrap()
        .is_none());

    SettingsRepo::set(&conn, "widget:layout:home", r#"[{"id":"a"}]"#).unwrap();
    assert_eq!(
        SettingsRepo::get(&conn, "widget:layout:home")
            .unwrap()
            .as_deref(),
        Some(r#"[{"id":"a"}]"#)
    );

    // Upsert overwrites the existing value.
    SettingsRepo::set(&conn, "widget:layout:home", r#"[{"id":"b"}]"#).unwrap();
    assert_eq!(
        SettingsRepo::get(&conn, "widget:layout:home")
            .unwrap()
            .as_deref(),
        Some(r#"[{"id":"b"}]"#)
    );

    SettingsRepo::delete(&conn, "widget:layout:home").unwrap();
    assert!(SettingsRepo::get(&conn, "widget:layout:home")
        .unwrap()
        .is_none());
}

#[test]
fn local_storage_mirror_replace_and_list() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let entries = vec![
        SettingKV {
            key: "focus-desk.notes.w1".into(),
            value: r#"[{"id":"n1"}]"#.into(),
        },
        SettingKV {
            key: "focus-desk.habits.w2".into(),
            value: "{}".into(),
        },
    ];
    crate::repositories::replace_local_storage_mirror(&mut conn, &entries).unwrap();
    let listed = crate::repositories::list_local_storage_mirror(&conn).unwrap();
    assert_eq!(listed.len(), 2);
    let keys: Vec<&str> = listed.iter().map(|e| e.key.as_str()).collect();
    assert!(keys.contains(&"focus-desk.notes.w1"));
    assert!(keys.contains(&"focus-desk.habits.w2"));

    // A second sync fully replaces (no stale rows from the first batch).
    let next = vec![SettingKV {
        key: "focus-desk.notes.w1".into(),
        value: r#"[{"id":"n2"}]"#.into(),
    }];
    crate::repositories::replace_local_storage_mirror(&mut conn, &next).unwrap();
    let listed = crate::repositories::list_local_storage_mirror(&conn).unwrap();
    assert_eq!(listed.len(), 1);
    assert!(listed[0].value.contains("n2"));

    // Mirror rows must not leak into non-mirror settings keys.
    assert!(SettingsRepo::get(&conn, "widget:layout:home")
        .unwrap()
        .is_none());
}

/// P2-6：增量 diff 语义等价 + 真零写。值未变的行不产生任何 INSERT /
/// UPDATE / DELETE（经 TEMP 触发器计数验证）；载荷中消失的键被删除。
#[test]
fn local_storage_mirror_incremental_diff_writes_only_changes() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let base = vec![
        SettingKV {
            key: "focus-desk.notes.w1".into(),
            value: r#"[{"id":"n1"}]"#.into(),
        },
        SettingKV {
            key: "focus-desk.habits.w2".into(),
            value: "{}".into(),
        },
    ];
    crate::repositories::replace_local_storage_mirror(&mut conn, &base).unwrap();
    // 触发器计数 settings 表上的全部行级写操作。
    conn.execute_batch(
            "CREATE TEMP TABLE mirror_writes(n);
             CREATE TEMP TRIGGER mirror_ins AFTER INSERT ON settings WHEN new.key LIKE 'lsmirror:%' BEGIN INSERT INTO mirror_writes VALUES('i'); END;
             CREATE TEMP TRIGGER mirror_upd AFTER UPDATE ON settings WHEN new.key LIKE 'lsmirror:%' BEGIN INSERT INTO mirror_writes VALUES('u'); END;
             CREATE TEMP TRIGGER mirror_del AFTER DELETE ON settings WHEN old.key LIKE 'lsmirror:%' BEGIN INSERT INTO mirror_writes VALUES('d'); END;",
        )
        .unwrap();

    // 同一批条目原样再同步（顺序打乱）：应零写入。
    let same = vec![base[1].clone(), base[0].clone()];
    crate::repositories::replace_local_storage_mirror(&mut conn, &same).unwrap();
    let writes: i64 = conn
        .query_row("SELECT COUNT(*) FROM mirror_writes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(writes, 0, "值未变的行不得产生任何写");

    // 一条改值 + 一条新增 + 一条消失：恰好 2 次写（改值 UPSERT + 新增
    // INSERT；消失的 habits 键 DELETE）→ 共 3 次。
    let changed = vec![
        SettingKV {
            key: "focus-desk.notes.w1".into(),
            value: r#"[{"id":"n2"}]"#.into(),
        },
        SettingKV {
            key: "focus-desk.bookmarks.w3".into(),
            value: "[]".into(),
        },
    ];
    crate::repositories::replace_local_storage_mirror(&mut conn, &changed).unwrap();
    let writes: i64 = conn
        .query_row("SELECT COUNT(*) FROM mirror_writes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(writes, 3, "改值 + 新增 + 消失各恰好一次行级写");

    // 最终表内容与整表替换等价。
    let listed = crate::repositories::list_local_storage_mirror(&conn).unwrap();
    let keys: Vec<&str> = listed.iter().map(|e| e.key.as_str()).collect();
    assert_eq!(keys, vec!["focus-desk.bookmarks.w3", "focus-desk.notes.w1"]);
    assert!(listed[1].value.contains("n2"));
}

#[test]
fn mirror_prefix_smuggling_is_neutralized() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    SettingsRepo::set(&conn, "widget:layout:home", r#"[{"id":"real"}]"#).unwrap();
    let evil = vec![SettingKV {
        key: "lsmirror:widget:layout:home".into(),
        value: r#"[{"id":"hacked"}]"#.into(),
    }];
    crate::repositories::replace_local_storage_mirror(&mut conn, &evil).unwrap();
    // The real row survives; the evil value only exists under the mirror prefix.
    assert_eq!(
        SettingsRepo::get(&conn, "widget:layout:home")
            .unwrap()
            .as_deref(),
        Some(r#"[{"id":"real"}]"#)
    );
    let listed = crate::repositories::list_local_storage_mirror(&conn).unwrap();
    assert_eq!(listed.len(), 1);
}

#[test]
fn backup_includes_settings_and_import_upserts() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    SettingsRepo::set(&conn, "app:settings:v1", r#"{"zoom":1.1}"#).unwrap();
    crate::repositories::replace_local_storage_mirror(
        &mut conn,
        &[SettingKV {
            key: "focus-desk.bookmarks.w1".into(),
            value: "[]".into(),
        }],
    )
    .unwrap();

    let exported = BackupRepo::export_all(&conn).unwrap();
    // Settings + the mirror row are both part of the backup payload now.
    assert!(exported
        .settings
        .iter()
        .any(|kv| kv.key == "app:settings:v1"));
    assert!(exported
        .settings
        .iter()
        .any(|kv| kv.key == "lsmirror:focus-desk.bookmarks.w1"));

    // Import into a fresh DB: both rows land.
    let mut fresh = in_memory(MIGRATIONS).unwrap();
    BackupRepo::import_all(&mut fresh, &exported).unwrap();
    assert_eq!(
        SettingsRepo::get(&fresh, "app:settings:v1")
            .unwrap()
            .as_deref(),
        Some(r#"{"zoom":1.1}"#)
    );
    assert_eq!(
        SettingsRepo::get(&fresh, "lsmirror:focus-desk.bookmarks.w1")
            .unwrap()
            .as_deref(),
        Some("[]")
    );

    // Legacy backups without a settings field still import (serde default).
    let legacy = AppData::default();
    BackupRepo::import_all(&mut fresh, &legacy).unwrap();
    // Upsert semantics: legacy restore does NOT wipe existing settings rows.
    assert!(SettingsRepo::get(&fresh, "app:settings:v1")
        .unwrap()
        .is_some());
}

#[test]
fn backup_includes_interruptions_and_legacy_keeps_existing() {
    let conn = in_memory(MIGRATIONS).unwrap();
    InterruptionRepo::add(
        &conn,
        &crate::models::PomodoroInterruption {
            id: "i1".into(),
            started_at: "2026-08-13T01:05:00Z".into(),
            ended_at: "2026-08-13T01:06:00Z".into(),
            reason: "phone".into(),
            mode: "focus".into(),
            elapsed_seconds: 60,
        },
    )
    .unwrap();

    // 导出携带中断记录，恢复到新库后原样回来。
    let exported = BackupRepo::export_all(&conn).unwrap();
    assert_eq!(exported.interruptions.as_ref().unwrap().len(), 1);
    let mut fresh = in_memory(MIGRATIONS).unwrap();
    BackupRepo::import_all(&mut fresh, &exported).unwrap();
    assert_eq!(InterruptionRepo::list(&fresh).unwrap().len(), 1);

    // 旧备份（无 interruptions 字段 → None）：不触碰现有中断数据。
    let legacy = AppData::default();
    BackupRepo::import_all(&mut fresh, &legacy).unwrap();
    assert_eq!(InterruptionRepo::list(&fresh).unwrap().len(), 1);

    // 携带空列表的备份：整体替换为空（显式清空语义）。
    let wipe = AppData {
        interruptions: Some(vec![]),
        ..AppData::default()
    };
    BackupRepo::import_all(&mut fresh, &wipe).unwrap();
    assert!(InterruptionRepo::list(&fresh).unwrap().is_empty());
}

/// P3-2（第三轮审查修复）：add 落库统一 normalize_ts——与 merge 的归一
/// 复合键同口径，异构格式的同一段中断在备份合并时不再被重复插行。
#[test]
fn interruption_add_normalizes_timestamps_matching_merge_key() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    // 旧版形态（+08:00 偏移）写入：库里应归一为 UTC-Z 毫秒。
    InterruptionRepo::add(
        &conn,
        &crate::models::PomodoroInterruption {
            id: "i-old".into(),
            started_at: "2026-08-13T09:05:00+08:00".into(),
            ended_at: "2026-08-13T09:06:00+08:00".into(),
            reason: "phone".into(),
            mode: "focus".into(),
            elapsed_seconds: 60,
        },
    )
    .unwrap();
    let rows = InterruptionRepo::list(&conn).unwrap();
    assert_eq!(rows[0].started_at, "2026-08-13T01:05:00.000Z");

    // 备份合并：incoming 是同一段中断的另一种历史形态（秒级 Z）——归一
    // 复合键相等，不得重复插行（修复前 add 原样落库，两键不等 → 插行）。
    let n = InterruptionRepo::merge(
        &mut conn,
        &[crate::models::PomodoroInterruption {
            id: "i-new-uuid".into(),
            started_at: "2026-08-13T01:05:00Z".into(),
            ended_at: "2026-08-13T01:06:00Z".into(),
            reason: "phone".into(),
            mode: "focus".into(),
            elapsed_seconds: 60,
        }],
    )
    .unwrap();
    assert_eq!(n, 0, "同一段中断不得重复插行");
    assert_eq!(InterruptionRepo::list(&conn).unwrap().len(), 1);
}

/// RUST-2：merge 对「同 id、复合键不同」的载荷行按库中行胜跳过——
/// 此前裸 INSERT 撞 PRIMARY KEY，整批导入失败（fail-closed 但事务回滚
/// 打断导入链）。载荷内部同 id 双行同样不得撞主键。
#[test]
fn interruption_merge_same_id_different_content_skips_not_errors() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let mk = |id: &str, started: String, reason: &str| PomodoroInterruption {
        id: id.into(),
        started_at: started.clone(),
        ended_at: started,
        reason: reason.into(),
        mode: "focus".into(),
        elapsed_seconds: 60,
    };
    InterruptionRepo::add(&conn, &mk("dup-id", local_iso(2026, 1, 10, 9, 0), "原行")).unwrap();
    // 同 id、不同内容（手工拼接/损坏备份）+ 一条全新行 + 载荷内同 id 双行。
    let n = InterruptionRepo::merge(
        &mut conn,
        &[
            mk("dup-id", local_iso(2026, 1, 11, 9, 0), "篡改内容"),
            mk("dup-id", local_iso(2026, 1, 12, 9, 0), "载荷内第二条同 id"),
            mk("fresh", local_iso(2026, 1, 13, 9, 0), "全新行"),
        ],
    )
    .unwrap();
    assert_eq!(n, 1, "库中已有 id 跳过（库中行胜），仅全新行插入");
    let rows = InterruptionRepo::list(&conn).unwrap();
    assert_eq!(rows.len(), 2);
    // 库中行内容未被载荷覆盖。
    assert!(rows.iter().any(|r| r.id == "dup-id" && r.reason == "原行"));
    assert!(rows.iter().any(|r| r.id == "fresh"));
}

/// P3-2：会话侧同口径——保留策略 ORDER BY started_at 的字符串序只在
/// 单格式列上等于时间序，add 必须与 merge 一样归一。
#[test]
fn session_add_normalizes_timestamps() {
    let conn = in_memory(MIGRATIONS).unwrap();
    SessionRepo::add(
        &conn,
        &PomodoroSession {
            id: "s1".into(),
            session_type: "focus".into(),
            mode: "focus".into(),
            started_at: "2026-08-13T09:00:00+08:00".into(),
            ended_at: "2026-08-13T09:25:00+08:00".into(),
            planned_seconds: 1500,
            completed: true,
            task_id: None,
            event_label: None,
        },
    )
    .unwrap();
    let list = SessionRepo::list(&conn).unwrap();
    assert_eq!(list[0].started_at, "2026-08-13T01:00:00.000Z");
    assert_eq!(list[0].ended_at, "2026-08-13T01:25:00.000Z");
}

//

use chrono::{Local, TimeZone};

/// 在测试里构造一段专注会话（ISO 字符串与前端 toISOString 同形）。
fn add_focus(
    conn: &rusqlite::Connection,
    id: &str,
    started_at: String,
    ended_at: String,
    planned: i64,
    completed: bool,
) {
    SessionRepo::add(
        conn,
        &PomodoroSession {
            id: id.into(),
            session_type: "focus".into(),
            mode: "focus".into(),
            started_at,
            ended_at,
            planned_seconds: planned,
            completed,
            task_id: None,
            event_label: None,
        },
    )
    .unwrap();
}

/// 用机器本地时区构造 RFC3339 字符串（会话落库即此形态）；日期选 1 月中旬，
/// 避开主要时区的 DST 切换窗口，期望值在任意时区下均可计算。
fn local_iso(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> String {
    Local
        .with_ymd_and_hms(y, mo, d, h, mi, 0)
        .single()
        .expect("test date must not be a DST transition")
        .to_rfc3339()
}

#[test]
fn aggregate_counts_round_on_start_day_across_virtual_midnight() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // 本地 01:00 → 03:00（H=2 在 02:00 切开）：首片属虚拟日 01-14，
    // 轮数必须落在 01-14（段起始虚拟日），与前端 countFocusToday 同口径。
    add_focus(
        &conn,
        "s-vm",
        local_iso(2026, 1, 15, 1, 0),
        local_iso(2026, 1, 15, 3, 0),
        7200,
        true,
    );
    let agg = SessionRepo::aggregate(&conn, 2).unwrap();
    assert_eq!(agg.daily.len(), 2);
    assert_eq!(agg.daily[0].date, "2026-01-14");
    assert_eq!(agg.daily[0].focus_count, 1, "轮数记在首片（起始虚拟日）");
    assert_eq!(agg.daily[1].date, "2026-01-15");
    assert_eq!(agg.daily[1].focus_count, 0);
}

#[test]
fn monthly_breakdown_groups_by_started_virtual_day() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let mk = |id: &str, started: String, reason: &str| PomodoroInterruption {
        id: id.into(),
        started_at: started.clone(),
        ended_at: started,
        reason: reason.into(),
        mode: "focus".into(),
        elapsed_seconds: 60,
    };
    // H=2：01-15 01:00 开始的打断属虚拟日 01-14（1 月）。
    InterruptionRepo::add(&conn, &mk("i1", local_iso(2026, 1, 15, 1, 0), "消息")).unwrap();
    InterruptionRepo::add(&conn, &mk("i2", local_iso(2026, 1, 20, 10, 0), "消息")).unwrap();
    InterruptionRepo::add(&conn, &mk("i3", local_iso(2026, 1, 21, 10, 0), "电话")).unwrap();
    // 2 月的行不进 1 月。
    InterruptionRepo::add(&conn, &mk("i4", local_iso(2026, 2, 3, 10, 0), "消息")).unwrap();
    let out = InterruptionRepo::monthly_breakdown(&conn, 2, 2026, 0).unwrap();
    assert_eq!(out.len(), 2);
    assert_eq!(out[0].reason, "消息", "次数降序");
    assert_eq!(out[0].count, 2, "01-15 01:00 的打断按起始虚拟日归 1 月");
    assert_eq!(out[1].reason, "电话");
    assert_eq!(out[1].count, 1);
    // 同次数按原因升序稳定排序。
    let tie = InterruptionRepo::monthly_breakdown(&conn, 0, 2026, 1).unwrap();
    assert_eq!(tie.len(), 1);
    assert_eq!(tie[0].reason, "消息");
}

#[test]
fn monthly_breakdown_sorts_ties_by_reason() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let mk = |id: &str, started: String, reason: &str| PomodoroInterruption {
        id: id.into(),
        started_at: started.clone(),
        ended_at: started,
        reason: reason.into(),
        mode: "focus".into(),
        elapsed_seconds: 60,
    };
    InterruptionRepo::add(&conn, &mk("a", local_iso(2026, 1, 2, 9, 0), "休息")).unwrap();
    InterruptionRepo::add(&conn, &mk("b", local_iso(2026, 1, 3, 9, 0), "电话")).unwrap();
    InterruptionRepo::add(&conn, &mk("c", local_iso(2026, 1, 4, 9, 0), "消息")).unwrap();
    let out = InterruptionRepo::monthly_breakdown(&conn, 0, 2026, 0).unwrap();
    let reasons: Vec<&str> = out.iter().map(|r| r.reason.as_str()).collect();
    // 同次数按原因码点升序：休(U+4F11) < 消(U+6D88) < 电(U+7535)。
    assert_eq!(reasons, vec!["休息", "消息", "电话"], "同次数按原因升序");
}

#[test]
fn task_breakdown_groups_completed_focus_by_event() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let mk = |id: &str,
              started: String,
              ended: String,
              secs: i64,
              completed: bool,
              task_id: Option<String>,
              event_label: Option<String>| PomodoroSession {
        id: id.into(),
        session_type: "focus".into(),
        mode: "focus".into(),
        started_at: started,
        ended_at: ended,
        planned_seconds: secs,
        completed,
        task_id,
        event_label,
    };
    let day = |d: u32| local_iso(2026, 1, d, 9, 0);
    // 任务 A 两段（1800 + 1200）。
    SessionRepo::add(
        &conn,
        &mk("t1", day(2), day(2), 1800, true, Some("taskA".into()), None),
    )
    .unwrap();
    SessionRepo::add(
        &conn,
        &mk("t2", day(3), day(3), 1200, true, Some("taskA".into()), None),
    )
    .unwrap();
    // 自定义事件「写作」一段。
    SessionRepo::add(
        &conn,
        &mk("t3", day(4), day(4), 1500, true, None, Some("写作".into())),
    )
    .unwrap();
    // 未关联完成段 + 未完成段（不计）。
    SessionRepo::add(&conn, &mk("t4", day(5), day(5), 600, true, None, None)).unwrap();
    SessionRepo::add(
        &conn,
        &mk("t5", day(6), day(6), 900, false, Some("taskA".into()), None),
    )
    .unwrap();
    let out = SessionRepo::task_breakdown(&conn).unwrap();
    assert_eq!(out.len(), 3, "未完成段不进聚合");
    let a = out
        .iter()
        .find(|r| r.task_id.as_deref() == Some("taskA"))
        .unwrap();
    assert_eq!(a.focus_seconds, 3000);
    assert_eq!(a.sessions, 2);
    let w = out
        .iter()
        .find(|r| r.event_label.as_deref() == Some("写作"))
        .unwrap();
    assert_eq!(w.focus_seconds, 1500);
    assert_eq!(w.sessions, 1);
    let unlinked = out
        .iter()
        .find(|r| r.task_id.is_none() && r.event_label.is_none())
        .unwrap();
    assert_eq!(unlinked.focus_seconds, 600);
    assert_eq!(unlinked.sessions, 1);

    // C-3：同一 task_id 携不同 event_label（备份/迁移数据可构造）必须归并
    // 为一组——此前 GROUP BY task_id, event_label 拆多行，前端按 taskId 映射
    // 后出现同 key 重复扇区。
    SessionRepo::add(
        &conn,
        &mk(
            "t6",
            day(7),
            day(7),
            300,
            true,
            Some("taskB".into()),
            Some("旧标签".into()),
        ),
    )
    .unwrap();
    SessionRepo::add(
        &conn,
        &mk("t7", day(8), day(8), 420, true, Some("taskB".into()), None),
    )
    .unwrap();
    let out2 = SessionRepo::task_breakdown(&conn).unwrap();
    let b_rows: Vec<_> = out2
        .iter()
        .filter(|r| r.task_id.as_deref() == Some("taskB"))
        .collect();
    assert_eq!(b_rows.len(), 1, "同 task 不同 label 归并为一行");
    assert_eq!(b_rows[0].focus_seconds, 720);
    assert_eq!(b_rows[0].sessions, 2);
}

#[test]
fn aggregate_splits_cross_midnight_session() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // 本地 23:40 → 次日 00:20：40 分钟跨午夜。
    add_focus(
        &conn,
        "s1",
        local_iso(2026, 1, 15, 23, 40),
        local_iso(2026, 1, 16, 0, 20),
        2400,
        true,
    );
    let agg = SessionRepo::aggregate(&conn, 0).unwrap();
    assert_eq!(agg.daily.len(), 2, "跨午夜会话应切分为两天");
    assert_eq!(agg.daily[0].date, "2026-01-15");
    assert_eq!(agg.daily[1].date, "2026-01-16");
    // 按墙钟占比：01-15 得 20 分钟，01-16 得 20 分钟。
    assert_eq!(agg.daily[0].focus_seconds, 1200);
    assert_eq!(agg.daily[1].focus_seconds, 1200);
    // 轮数只记一次：落在首片（段起始时刻所属虚拟日），与前端
    // 「按起始虚拟日归组轮数」的统一口径一致。
    assert_eq!(agg.daily[0].focus_count, 1);
    assert_eq!(agg.daily[1].focus_count, 0);
}

#[test]
fn aggregate_respects_virtual_midnight() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // 本地 01:00 → 03:00：自然午夜口径整天归 01-15；虚拟午夜 H=2 在
    // 02:00 切开——01:00-02:00 属于「昨天」（01-14）。
    add_focus(
        &conn,
        "s2",
        local_iso(2026, 1, 15, 1, 0),
        local_iso(2026, 1, 15, 3, 0),
        7200,
        true,
    );
    let natural = SessionRepo::aggregate(&conn, 0).unwrap();
    assert_eq!(natural.daily.len(), 1);
    assert_eq!(natural.daily[0].date, "2026-01-15");

    let virt = SessionRepo::aggregate(&conn, 2).unwrap();
    assert_eq!(virt.daily.len(), 2, "H=2 时 01:00-03:00 应在 02:00 切开");
    assert_eq!(virt.daily[0].date, "2026-01-14");
    assert_eq!(virt.daily[0].focus_seconds, 3600);
    assert_eq!(virt.daily[1].date, "2026-01-15");
    assert_eq!(virt.daily[1].focus_seconds, 3600);
    // 轮数记在首片（段起始虚拟日 01-14），与前端口径一致。
    assert_eq!(virt.daily[0].focus_count, 1);
    assert_eq!(virt.daily[1].focus_count, 0);
}

#[test]
fn hourly_distribution_buckets_by_local_hour() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // 本地 23:40 → 次日 00:20：40 分钟分摊到 23 点（20 分钟）与 0 点（20 分钟）。
    add_focus(
        &conn,
        "s3",
        local_iso(2026, 1, 15, 23, 40),
        local_iso(2026, 1, 16, 0, 20),
        2400,
        true,
    );
    let hourly = SessionRepo::hourly_distribution(&conn).unwrap();
    assert_eq!(hourly.len(), 24);
    let h23 = hourly.iter().find(|h| h.hour == 23).unwrap();
    let h0 = hourly.iter().find(|h| h.hour == 0).unwrap();
    assert_eq!(h23.focus_seconds, 1200);
    assert_eq!(h0.focus_seconds, 1200);
    // 轮数只落在结束小时（0 点）。
    assert_eq!(h0.focus_count, 1);
    assert_eq!(h23.focus_count, 0);
}

// ---- sort_order 值域收敛（第十一轮审查 P0-2）----

/// 把一行的 sort_order 强设成 i64::MAX，模拟被外部编辑过的坏数据/坏备份。
fn poison_max_sort_order(conn: &Connection, id: &str) {
    conn.execute(
        "UPDATE tasks SET sort_order = ?2 WHERE id = ?1",
        rusqlite::params![id, i64::MAX],
    )
    .unwrap();
}

#[test]
fn add_after_max_sort_order_does_not_overflow() {
    // 修复前：MAX(i64::MAX)+1 触发 SQLite integer overflow，此后每一次
    // add/upsert 都失败且不自愈 —— 一行数据永久瘫痪待办模块。
    let conn = in_memory(MIGRATIONS).unwrap();
    let first = TaskRepo::add(&conn, "a", None, None, None).unwrap();
    // P3-03：旧用例传的是标题 "a" 而非真实 id——行根本没被投毒，配合
    // `<= SORT_ORDER_MAX` 的恒真断言，整条用例此前是**双重伪绿**。
    poison_max_sort_order(&conn, &first.id);
    assert_eq!(
        TaskRepo::list(&conn).unwrap()[0].sort_order,
        i64::MAX,
        "前置条件：坏行必须真的入库"
    );

    let added = TaskRepo::add(&conn, "b", None, None, None).unwrap();
    // 触顶后的语义是**等值并列**：SQL 的 `MIN(MAX+1, 上界)` 只能给出上界。
    assert_eq!(
        added.sort_order,
        crate::repositories::SORT_ORDER_MAX,
        "触顶后新行应与上界等值并列，实际 {}",
        added.sort_order
    );
    // 再来一行同样是等值并列（不递增、不溢出），并列顺序由 created_at 兜底。
    let third = TaskRepo::add(&conn, "c", None, None, None).unwrap();
    assert_eq!(third.sort_order, crate::repositories::SORT_ORDER_MAX);
    // 坏行仍在库里（不擅自改用户数据），但不再阻塞后续写入。
    assert_eq!(TaskRepo::list(&conn).unwrap().len(), 3);
}

#[test]
fn upsert_after_max_sort_order_does_not_overflow() {
    // Todoist 镜像轮询走 upsert：坏数据下镜像同步也必须能继续。
    let conn = in_memory(MIGRATIONS).unwrap();
    let first = TaskRepo::add(&conn, "a", None, None, None).unwrap();
    poison_max_sort_order(&conn, &first.id);

    TaskRepo::upsert(&conn, "remote-1", "来自远端", false, "", 0, "[]").unwrap();
    assert_eq!(TaskRepo::list(&conn).unwrap().len(), 2);
}

#[test]
fn update_clamps_sort_order() {
    // 拖拽排序经 commands::reorder_tasks → TaskRepo::update，外部给任意 i64。
    let conn = in_memory(MIGRATIONS).unwrap();
    let t = TaskRepo::add(&conn, "a", None, None, None).unwrap();

    let updated = TaskRepo::update(&conn, &t.id, None, None, None, None, Some(i64::MAX))
        .unwrap()
        .unwrap();
    assert_eq!(updated.sort_order, crate::repositories::SORT_ORDER_MAX);

    // 负数同样收敛到 0（排序序号语义上从 0 起）。
    let updated = TaskRepo::update(&conn, &t.id, None, None, None, None, Some(-5))
        .unwrap()
        .unwrap();
    assert_eq!(updated.sort_order, 0);

    // None = 不改此列（COALESCE 语义）。
    let same = TaskRepo::update(&conn, &t.id, Some("改名"), None, None, None, None)
        .unwrap()
        .unwrap();
    assert_eq!(same.sort_order, 0);
    assert_eq!(same.title, "改名");
}

#[test]
fn backup_import_clamps_sort_order() {
    // 备份恢复是最大的越界来源：外部可编辑的 JSON 能带 i64::MAX 进来。
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let backup = AppData {
        tasks: vec![Task {
            id: "t-imported".into(),
            title: "来自备份".into(),
            completed: false,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            due_at: String::new(),
            priority: 0,
            tags: "[]".into(),
            sort_order: i64::MAX,
        }],
        ..Default::default()
    };

    BackupRepo::import_all(&mut conn, &backup).unwrap();

    let imported = TaskRepo::get(&conn, "t-imported").unwrap().unwrap();
    assert_eq!(imported.sort_order, crate::repositories::SORT_ORDER_MAX);
    // 关键：恢复之后待办模块仍可继续新建（不卡死）。
    TaskRepo::add(&conn, "恢复后再新建", None, None, None).unwrap();
}

/* ---------------- Wave 2 R2 修复的回归用例 ---------------- */

/// R2-07：`TaskRepo::add/update` 的 `due_at` 必须归一为 UTC-Z 毫秒——
/// v6 迁移建立的不变式不能被写路径放开（`ORDER BY due_at` 字符串排序、
/// 前端 zod `.datetime()` 都依赖单一格式）。
#[test]
fn task_due_at_is_normalized_on_add_and_update() {
    let conn = in_memory(MIGRATIONS).unwrap();
    // +08:00 偏移、秒级精度两种历史形态。
    let t = TaskRepo::add(&conn, "a", Some("2026-10-26T18:30:00+08:00"), None, None).unwrap();
    assert_eq!(t.due_at, "2026-10-26T10:30:00.000Z");
    let stored = TaskRepo::get(&conn, &t.id).unwrap().unwrap();
    assert_eq!(stored.due_at, "2026-10-26T10:30:00.000Z");

    let updated = TaskRepo::update(
        &conn,
        &t.id,
        None,
        Some("2026-10-27T09:00:00+08:00"),
        None,
        None,
        None,
    )
    .unwrap()
    .unwrap();
    assert_eq!(updated.due_at, "2026-10-27T01:00:00.000Z");

    // 不可解析输入原样放行（与 normalize_ts / DeadlineRepo 同口径），
    // 空串仍是「无截止」。
    let odd = TaskRepo::add(&conn, "b", Some("not-a-date"), None, None).unwrap();
    assert_eq!(odd.due_at, "not-a-date");
    let none = TaskRepo::add(&conn, "c", None, None, None).unwrap();
    assert_eq!(none.due_at, "");
}

/// R2-08：`InterruptionRepo::merge` 的复合键去重集必须回填——载荷内
/// 「同 (started_at, ended_at, reason)、不同 id」的第二条不得双行入库
/// （`monthly_breakdown` 的打断统计会因此虚高）。
#[test]
fn interruption_merge_dedupes_composite_key_within_payload() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let batch = vec![
        crate::models::PomodoroInterruption {
            id: "i-first".into(),
            started_at: "2026-02-10T01:00:00.000Z".into(),
            ended_at: "2026-02-10T01:01:00.000Z".into(),
            reason: "phone".into(),
            mode: "focus".into(),
            elapsed_seconds: 60,
        },
        // 同复合键、不同 id：跨窗口各自生成的 UUID（同一段中断）。
        crate::models::PomodoroInterruption {
            id: "i-second".into(),
            started_at: "2026-02-10T01:00:00.000Z".into(),
            ended_at: "2026-02-10T01:01:00.000Z".into(),
            reason: "phone".into(),
            mode: "focus".into(),
            elapsed_seconds: 60,
        },
    ];
    let inserted = InterruptionRepo::merge(&mut conn, &batch).unwrap();
    assert_eq!(inserted, 1, "同复合键只应入库第一条");
    assert_eq!(InterruptionRepo::list(&conn).unwrap().len(), 1);
    let counts = InterruptionRepo::monthly_breakdown(&conn, 0, 2026, 1).unwrap();
    assert_eq!(counts.len(), 1);
    assert_eq!(counts[0].count, 1, "打断统计不得虚高");
}

/// R2-10：整表替换式导入在删表前校验载荷——「settings 非空、tasks/DDL
/// 为空」的部分空备份此前会静默清空待办；后端必须自守（与
/// `replace_local_storage_mirror` 的空集拒绝同口径）。
#[test]
fn import_rejects_empty_core_payload_when_data_exists() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    TaskRepo::add(&conn, "现有任务", None, None, None).unwrap();
    DeadlineRepo::add(&conn, "现有 DDL", "2026-10-30T00:00:00.000Z", None).unwrap();

    let settings_only = AppData {
        settings: vec![SettingKV {
            key: "app:settings:v1".into(),
            value: "{}".into(),
        }],
        ..Default::default()
    };
    let err = BackupRepo::import_all(&mut conn, &settings_only).unwrap_err();
    assert!(
        err.to_string().contains("不包含任何任务或 DDL"),
        "错误信息应说明为何拒绝: {err}"
    );
    // 拒绝发生在事务之前：现有数据一行不少。
    assert_eq!(TaskRepo::list(&conn).unwrap().len(), 1);
    assert_eq!(DeadlineRepo::list(&conn).unwrap().len(), 1);

    // 库为空时同样的载荷仍被接受（与镜像路径「无幸存行则放行」一致）。
    let mut empty = in_memory(MIGRATIONS).unwrap();
    BackupRepo::import_all(&mut empty, &settings_only).unwrap();

    // 规模守卫：单表超上限的载荷在落库前拒绝。
    let huge = AppData {
        tasks: (0..(IMPORT_MAX_ROWS_PER_TABLE as i64 + 1))
            .map(|i| Task {
                id: format!("t{i}"),
                title: "t".into(),
                completed: false,
                created_at: "2026-01-01T00:00:00.000Z".into(),
                due_at: String::new(),
                priority: 0,
                tags: "[]".into(),
                sort_order: i,
            })
            .collect(),
        ..Default::default()
    };
    let err = BackupRepo::import_all(&mut conn, &huge).unwrap_err();
    assert!(err.to_string().contains("超过单表上限"), "实际: {err}");
}

/// R2-05：`KeepExistingSessions` 不再把 sessions 全量读进内存再整段丢弃
/// ——净效果仍是「该表一行不动」，但事务内不再有 O(20000) 的读与重写。
#[test]
fn keep_sessions_mode_leaves_sessions_untouched_without_reading_them() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    SessionRepo::add(
        &conn,
        &PomodoroSession {
            id: "s-keep".into(),
            session_type: "focus".into(),
            mode: "focus".into(),
            started_at: "2026-01-01T00:00:00.000Z".into(),
            ended_at: "2026-01-01T00:25:00.000Z".into(),
            planned_seconds: 1500,
            completed: true,
            task_id: None,
            event_label: None,
        },
    )
    .unwrap();
    let payload = AppData {
        tasks: vec![Task {
            id: "t-new".into(),
            title: "新任务".into(),
            completed: false,
            created_at: "2026-01-02T00:00:00.000Z".into(),
            due_at: String::new(),
            priority: 0,
            tags: "[]".into(),
            sort_order: 0,
        }],
        sessions: Some(vec![]),
        ..Default::default()
    };
    BackupRepo::import_core_keep_sessions(&mut conn, &payload).unwrap();
    assert_eq!(TaskRepo::list(&conn).unwrap().len(), 1, "tasks 按载荷替换");
    assert_eq!(
        SessionRepo::list(&conn).unwrap().len(),
        1,
        "sessions 一行不动（载荷的空列表也不生效）"
    );
}

/* ---------------- P3：导入保留裁剪 / 备份映射 / priority 钳制 ---------------- */

/// 构造一条最小可用的 session 行（started_at 即排序锚点）。
fn mk_session(id: &str, at: &str) -> PomodoroSession {
    PomodoroSession {
        id: id.into(),
        session_type: "focus".into(),
        mode: "focus".into(),
        started_at: at.into(),
        ended_at: at.into(),
        planned_seconds: 1500,
        completed: true,
        task_id: None,
        event_label: None,
    }
}

/// 构造一条最小可用的 interruption 行。
fn mk_interruption(id: &str, at: &str) -> PomodoroInterruption {
    PomodoroInterruption {
        id: id.into(),
        started_at: at.into(),
        ended_at: at.into(),
        reason: "消息".into(),
        mode: "focus".into(),
        elapsed_seconds: 60,
    }
}

/// 构造一条最小可用的 task 行（导入测试共用）。
fn mk_task(id: &str) -> Task {
    Task {
        id: id.into(),
        title: format!("任务 {id}"),
        completed: false,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        due_at: String::new(),
        priority: 0,
        tags: "[]".into(),
        sort_order: 0,
    }
}

/// 第 i 条记录的递增时间戳（分钟步进跨多天，字符串序 == 时间序）。
fn minute_ts(i: i64) -> String {
    format!(
        "2026-01-{:02}T{:02}:{:02}:00.000Z",
        1 + i / 1440,
        (i % 1440) / 60,
        i % 60
    )
}

fn table_count(conn: &Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

/// P3：导入 25k sessions（介于 SESSION_RETAIN_CAP=20000 与规模守卫
/// IMPORT_MAX_ROWS_PER_TABLE=200000 之间）必须在导入事务内裁剪回保留上限，
/// 否则 G12 保留不变式失效——此后每次 add 都在超量表上跑反连接。
#[test]
fn import_trims_sessions_to_retention_cap() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let total = SESSION_RETAIN_CAP + 5000;
    let payload = AppData {
        tasks: vec![mk_task("t1")],
        sessions: Some(
            (0..total)
                .map(|i| mk_session(&format!("s{i:05}"), &minute_ts(i)))
                .collect(),
        ),
        ..Default::default()
    };
    BackupRepo::import_all(&mut conn, &payload).unwrap();
    let count = table_count(&conn, "pomodoro_sessions");
    assert!(
        count <= SESSION_RETAIN_CAP,
        "导入后 sessions 必须裁剪到保留上限（实际 {count}）"
    );
    assert_eq!(count, SESSION_RETAIN_CAP, "裁剪口径 = 保留最新 N 条");
    // 保留口径与 cleanup 一致：按 started_at 新→旧，最旧的行被裁、最新的保留。
    let ids: Vec<String> = SessionRepo::list(&conn)
        .unwrap()
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert!(!ids.iter().any(|x| x == "s00000"), "最旧行必须被裁掉");
    assert!(
        ids.iter()
            .any(|x| x == format!("s{:05}", total - 1).as_str()),
        "最新行必须保留"
    );
}

/// P3：interruptions 同款——导入超过 InterruptionRepo::RETENTION_CAP 的
/// 载荷必须裁剪回上限（此前导入路径完全不裁）。
#[test]
fn import_trims_interruptions_to_retention_cap() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let cap = InterruptionRepo::RETENTION_CAP;
    let total = cap + 2000;
    let payload = AppData {
        tasks: vec![mk_task("t1")],
        interruptions: Some(
            (0..total)
                .map(|i| mk_interruption(&format!("i{i:05}"), &minute_ts(i)))
                .collect(),
        ),
        ..Default::default()
    };
    BackupRepo::import_all(&mut conn, &payload).unwrap();
    let count = table_count(&conn, "pomodoro_interruptions");
    assert!(
        count <= cap,
        "导入后 interruptions 必须裁剪到保留上限（实际 {count}）"
    );
    let ids: Vec<String> = InterruptionRepo::list(&conn)
        .unwrap()
        .into_iter()
        .map(|i| i.id)
        .collect();
    assert!(!ids.iter().any(|x| x == "i00000"), "最旧行必须被裁掉");
    assert!(
        ids.iter()
            .any(|x| x == format!("i{:05}", total - 1).as_str()),
        "最新行必须保留"
    );
}

/// P3：正常量级的导入不受裁剪影响（远低于上限时一行不丢）。
#[test]
fn import_normal_volume_is_not_trimmed() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let payload = AppData {
        tasks: vec![mk_task("t1")],
        sessions: Some(
            (0..10)
                .map(|i| mk_session(&format!("s{i}"), &minute_ts(i)))
                .collect(),
        ),
        interruptions: Some(
            (0..5)
                .map(|i| mk_interruption(&format!("i{i}"), &minute_ts(i)))
                .collect(),
        ),
        ..Default::default()
    };
    BackupRepo::import_all(&mut conn, &payload).unwrap();
    assert_eq!(table_count(&conn, "pomodoro_sessions"), 10);
    assert_eq!(table_count(&conn, "pomodoro_interruptions"), 5);
}

/// 插入一条 task_external_refs 行（映射测试共用）。
fn insert_ref(conn: &Connection, local_id: &str, external_id: &str) {
    conn.execute(
        "INSERT INTO task_external_refs (local_id, source, external_id, created_at)
             VALUES (?1, 'todoist', ?2, '2026-01-01T00:00:00.000Z')",
        rusqlite::params![local_id, external_id],
    )
    .unwrap();
}

/// 读出映射表全部内容（按 local_id 排序，断言用）。
fn all_refs(conn: &Connection) -> Vec<(String, String, String)> {
    conn.prepare("SELECT local_id, source, external_id FROM task_external_refs ORDER BY local_id")
        .unwrap()
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// v3：export_all 必须携带全部 Todoist 映射（此前不导出，重置/新机恢复后
/// 写回落 NoRemote）。
#[test]
fn export_includes_task_external_refs() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let t = TaskRepo::add(&conn, "推到 Todoist 的任务", None, None, None).unwrap();
    insert_ref(&conn, &t.id, "ext-1");
    let data = BackupRepo::export_all(&conn).unwrap();
    assert_eq!(
        data.schema_version,
        crate::models::BACKUP_SCHEMA_VERSION,
        "导出打当前版本号（v3）"
    );
    let refs = data
        .task_external_refs
        .as_ref()
        .expect("v3 导出必须携带映射");
    assert_eq!(refs.len(), 1);
    assert_eq!(refs[0].local_id, t.id);
    assert_eq!(refs[0].source, "todoist");
    assert_eq!(refs[0].external_id, "ext-1");
    // 线协议 camelCase（与前端 backup-validate / bindings 对齐）。
    let json = serde_json::to_string(&data).unwrap();
    assert!(json.contains("taskExternalRefs"), "字段名必须是 camelCase");
    assert!(json.contains("localId") && json.contains("externalId"));
}

/// v3：空库导入带映射的备份后，任务与映射一并恢复（导出→导入往返）。
#[test]
fn import_restores_refs_into_empty_db() {
    let src = in_memory(MIGRATIONS).unwrap();
    let t = TaskRepo::add(&src, "云端任务", None, None, None).unwrap();
    insert_ref(&src, &t.id, "ext-rt");
    let exported = BackupRepo::export_all(&src).unwrap();

    let mut fresh = in_memory(MIGRATIONS).unwrap();
    BackupRepo::import_all(&mut fresh, &exported).unwrap();
    assert_eq!(TaskRepo::list(&fresh).unwrap().len(), 1);
    assert_eq!(
        all_refs(&fresh),
        vec![(t.id.clone(), "todoist".into(), "ext-rt".into())],
        "映射必须随备份完整恢复"
    );
}

/// v3：旧备份（无 taskExternalRefs 字段 = None）导入时不得清空库中现有
/// 映射——与 sessions/interruptions 的「缺省即保留」语义一致。
#[test]
fn import_without_refs_field_keeps_existing_mappings() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let t = TaskRepo::add(&conn, "已映射任务", None, None, None).unwrap();
    insert_ref(&conn, &t.id, "ext-keep");
    // v2 载荷：携带同一任务但不带映射字段。
    let payload = AppData {
        schema_version: 2,
        tasks: vec![mk_task(&t.id)],
        ..Default::default()
    };
    assert!(payload.task_external_refs.is_none());
    BackupRepo::import_all(&mut conn, &payload).unwrap();
    assert_eq!(
        all_refs(&conn),
        vec![(t.id.clone(), "todoist".into(), "ext-keep".into())],
        "旧备份导入只做孤儿清理，不得清空现有映射"
    );
}

/// v3：载荷映射指向不存在的任务时，导入后必须被孤儿清理删掉（不能留着
/// 占用 UNIQUE(source, external_id)）。
#[test]
fn import_drops_refs_pointing_to_missing_tasks() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let payload = AppData {
        tasks: vec![mk_task("t-live")],
        task_external_refs: Some(vec![
            TaskExternalRef {
                local_id: "t-live".into(),
                source: "todoist".into(),
                external_id: "ext-ok".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
            },
            TaskExternalRef {
                local_id: "t-ghost".into(),
                source: "todoist".into(),
                external_id: "ext-ghost".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
            },
        ]),
        ..Default::default()
    };
    BackupRepo::import_all(&mut conn, &payload).unwrap();
    assert_eq!(
        all_refs(&conn),
        vec![("t-live".to_string(), "todoist".into(), "ext-ok".into())],
        "指向不存在任务的映射必须被清掉"
    );
    // 被清掉的 external_id 不再占用 UNIQUE 约束，可被重新映射。
    insert_ref(&conn, "t-live2", "ext-ghost");
}

/// v3：ReplaceAll 载荷映射与库中行撞 UNIQUE(source, external_id)（同一
/// external_id 挂在别的 local_id 上）时，先清旧行再写，不得撞约束回滚。
#[test]
fn import_replace_resolves_external_id_conflict() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let old = TaskRepo::add(&conn, "旧任务", None, None, None).unwrap();
    insert_ref(&conn, &old.id, "ext-1");
    let payload = AppData {
        tasks: vec![mk_task("t-new"), mk_task(&old.id)],
        task_external_refs: Some(vec![TaskExternalRef {
            local_id: "t-new".into(),
            source: "todoist".into(),
            external_id: "ext-1".into(),
            created_at: "2026-02-01T00:00:00.000Z".into(),
        }]),
        ..Default::default()
    };
    BackupRepo::import_all(&mut conn, &payload).unwrap();
    assert_eq!(
        all_refs(&conn),
        vec![("t-new".to_string(), "todoist".into(), "ext-1".into())],
        "载荷映射即终态：旧占用行被清、新映射落库"
    );
}

/// v3：MergeById 与库中映射做并集（库中行胜），不得触发
/// UNIQUE(source, external_id) / PRIMARY KEY 冲突。
#[test]
fn import_merge_refs_unions_with_db_winning() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    TaskRepo::add(&conn, "库中任务 A", None, None, None).unwrap();
    insert_ref(&conn, "local-a", "ext-1");
    let payload = AppData {
        tasks: vec![mk_task("local-a"), mk_task("local-b")],
        task_external_refs: Some(vec![
            // 与库中行同 local_id：库行胜，载荷行跳过。
            TaskExternalRef {
                local_id: "local-a".into(),
                source: "todoist".into(),
                external_id: "ext-9".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
            },
            // 与库中行同 (source, external_id)：库行胜，跳过而非撞 UNIQUE。
            TaskExternalRef {
                local_id: "local-c".into(),
                source: "todoist".into(),
                external_id: "ext-1".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
            },
            // 两键都空闲：并入。
            TaskExternalRef {
                local_id: "local-b".into(),
                source: "todoist".into(),
                external_id: "ext-2".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
            },
        ]),
        ..Default::default()
    };
    BackupRepo::import_core_merge(&mut conn, &payload).unwrap();
    let mut refs = all_refs(&conn);
    refs.sort();
    assert_eq!(
        refs,
        vec![
            ("local-a".to_string(), "todoist".into(), "ext-1".into()),
            ("local-b".to_string(), "todoist".into(), "ext-2".into()),
        ],
        "库中行胜；仅两键都空闲的载荷行并入"
    );
}

/// v3 兼容：schema_version = 2 的备份（结构同旧版）仍可导入。
#[test]
fn import_accepts_schema_v2_backup() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let payload = AppData {
        schema_version: 2,
        tasks: vec![mk_task("t-v2")],
        deadlines: vec![],
        sessions: Some(vec![mk_session("s-v2", "2026-01-01T01:00:00.000Z")]),
        ..Default::default()
    };
    let r = BackupRepo::import_all(&mut conn, &payload).unwrap();
    assert_eq!(r.tasks, 1);
    assert_eq!(table_count(&conn, "pomodoro_sessions"), 1);
    // 高于当前版本仍拒绝（S2 自守）。
    let future = AppData {
        schema_version: crate::models::BACKUP_SCHEMA_VERSION + 1,
        ..Default::default()
    };
    assert!(BackupRepo::import_all(&mut conn, &future).is_err());
}

/// P3：priority 在 add/update 两个写入口径统一钳制到 0..3。
#[test]
fn priority_clamped_on_add_and_update() {
    let conn = in_memory(MIGRATIONS).unwrap();
    let hi = TaskRepo::add(&conn, "越界高", None, Some(i64::MAX), None).unwrap();
    assert_eq!(hi.priority, 3, "i64::MAX 必须夹到上界 3");
    let lo = TaskRepo::add(&conn, "越界低", None, Some(-7), None).unwrap();
    assert_eq!(lo.priority, 0, "负数必须夹到下界 0");
    // 库中值同样被钳制（不只是返回体）。
    assert_eq!(TaskRepo::get(&conn, &hi.id).unwrap().unwrap().priority, 3);
    let updated = TaskRepo::update(&conn, &hi.id, None, None, Some(i64::MIN), None, None)
        .unwrap()
        .unwrap();
    assert_eq!(updated.priority, 0, "update 同款钳制");
    // 界内值无损。
    let mid = TaskRepo::add(&conn, "界内", None, Some(2), None).unwrap();
    assert_eq!(mid.priority, 2);
}

/// P3：备份导入路径的 tasks INSERT 同样钳制 priority（外部可编辑 JSON
/// 是越界值的最大来源）。
#[test]
fn import_clamps_priority() {
    let mut conn = in_memory(MIGRATIONS).unwrap();
    let mut hi = mk_task("t-hi");
    hi.priority = i64::MAX;
    let mut lo = mk_task("t-lo");
    lo.priority = -3;
    let payload = AppData {
        tasks: vec![hi, lo],
        ..Default::default()
    };
    BackupRepo::import_all(&mut conn, &payload).unwrap();
    assert_eq!(TaskRepo::get(&conn, "t-hi").unwrap().unwrap().priority, 3);
    assert_eq!(TaskRepo::get(&conn, "t-lo").unwrap().unwrap().priority, 0);
}
