//

use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use sysinfo::Networks;
use tauri::Manager;
use ts_rs::TS;

use crate::command_result::{blocking_msg, CommandResult};

/// 采样周期（秒）：计数器差分的窗口粒度。
const SAMPLE_SECS: u64 = 10;
/// 落库周期（采样帧数）：60s 一次合并写。
const FLUSH_EVERY_TICKS: u32 = 6;
/// 超过该实测窗口长度的样本整窗丢弃（睡眠唤醒、系统挂起）。
const MAX_WINDOW_SECS: u64 = 120;
//
const RETAIN_DAYS: i64 = 366;

/// W-170 阈值告警配置：前端经 `set_net_alerts` 推送，原子读写无锁。
#[derive(Default)]
pub struct NetAlertConfig {
    pub speed_enabled: AtomicBool,
    /// 网速阈值（字节/秒，收发合计）。
    pub speed_threshold_bps: AtomicU64,
    pub traffic_enabled: AtomicBool,
    /// 日流量阈值（字节，收发合计）。
    pub traffic_threshold_bytes: AtomicU64,
}

/// 告警配置的**共享句柄**（P1-01）：命令侧 `State<SharedNetAlerts>` 与采样线程
/// `TrafficRecorder::new` 持有的必须是同一个 `Arc<NetAlertConfig>`。
///
/// 来历：此前 `init_traffic_recorder` 里 `app.manage(alerts)` 管的是
/// `Arc<NetAlertConfig>`，而命令签名写 `State<'_, NetAlertConfig>`——Tauri 的
/// StateManager 以 `TypeId::of::<T>()` 取状态，两者不是同一个键，命令恒返回
/// "state not managed"，阈值永远写不到采样线程（前端还 `.catch(() => {})` 吞掉）。
///
/// 用 newtype 而不是直接管 `Arc<NetAlertConfig>`：`manage` 的类型与 `State`
/// 的类型由此形成同一个显式名字，未来再漂移会先在编译期/启动自检暴露。
/// **只此一处 manage**；克隆句柄仍指向同一份配置，绝不 clone 内部配置。
#[derive(Clone)]
pub struct SharedNetAlerts(pub Arc<NetAlertConfig>);

pub struct TrafficRecorder {
    networks: Mutex<Networks>,
    /// 记录器私有基线：网卡名 → 上次绝对计数（与采样线程的差分互不干扰）。
    baselines: Mutex<HashMap<String, (u64, u64)>>,
    last_sample: Mutex<Option<std::time::Instant>>,
    /// 当前统计日（本地日期 "YYYY-MM-DD"）。跨日翻转时归档并重置。
    day: Mutex<String>,
    /// 当日累计（含启动时从库载入的部分）——内存为当日权威值。
    today_rx: AtomicU64,
    today_tx: AtomicU64,
    /// 尚未落库的增量；flush 成功后清零。
    pending_rx: AtomicU64,
    pending_tx: AtomicU64,
    /// 跨日残留：属于**旧日**但归档失败、还没落库的增量（日键 → 字节）。
    ///
    /// R5-13：旧实现归档失败时「回滚统计日 + 把 pending 退回」，下一拍跨日
    /// 分支又会把（此时已含新一天增量的）整段 pending 写进**旧日**行——
    /// 历史逐日数据被错记。现在换日当下就把旧日增量挪进这里（日键钉死），
    /// 每拍重试归档，永远不会落到新日行。
    carry: Mutex<Vec<(String, u64, u64)>>,
    pub alerts: Arc<NetAlertConfig>,
    /// 网速告警的滞回状态：已触发（掉回阈值一半以下才重新武装）。
    speed_alert_armed: AtomicBool,
    /// 日流量告警当日已触发标志（跨日重置）。
    traffic_alert_fired_today: AtomicBool,
    /// 采样帧计数（驱动周期落库）。
    tick: AtomicU32,
}

impl TrafficRecorder {
    fn new(alerts: Arc<NetAlertConfig>) -> Self {
        Self {
            networks: Mutex::new(Networks::new_with_refreshed_list()),
            baselines: Mutex::new(HashMap::new()),
            last_sample: Mutex::new(None),
            day: Mutex::new(today_key()),
            today_rx: AtomicU64::new(0),
            today_tx: AtomicU64::new(0),
            pending_rx: AtomicU64::new(0),
            pending_tx: AtomicU64::new(0),
            carry: Mutex::new(Vec::new()),
            alerts,
            speed_alert_armed: AtomicBool::new(true),
            traffic_alert_fired_today: AtomicBool::new(false),
            tick: AtomicU32::new(0),
        }
    }
}

/// 本地日期 "YYYY-MM-DD"（与 SQLite `date()` 文本同构，便于 SQL 区间查询）。
fn today_key() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

//
fn load_today(rec: &TrafficRecorder, conn: &rusqlite::Connection) {
    let day = today_key();
    let row: Option<(i64, i64)> = conn
        .query_row(
            "SELECT rx_bytes, tx_bytes FROM net_traffic_daily WHERE day = ?1",
            [&day],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    *rec.day.lock().unwrap_or_else(|p| p.into_inner()) = day;
    if let Some((rx, tx)) = row {
        rec.today_rx.store(rx.max(0) as u64, Ordering::SeqCst);
        rec.today_tx.store(tx.max(0) as u64, Ordering::SeqCst);
    }
}

/// 把 pending 增量合并进 `day_key` 行。UPSERT 增量语义：与应用重启、多来源
/// 写入兼容（内存 today 已含载入值，这里只追加差量）。
fn flush_pending(
    conn: &rusqlite::Connection,
    day_key: &str,
    rx: u64,
    tx: u64,
) -> rusqlite::Result<()> {
    if rx == 0 && tx == 0 {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO net_traffic_daily(day, rx_bytes, tx_bytes) VALUES(?1, ?2, ?3)
         ON CONFLICT(day) DO UPDATE SET
            rx_bytes = rx_bytes + excluded.rx_bytes,
            tx_bytes = tx_bytes + excluded.tx_bytes",
        rusqlite::params![day_key, rx as i64, tx as i64],
    )?;
    Ok(())
}

//
fn cleanup(conn: &rusqlite::Connection, today: &str) {
    let _ = conn.execute(
        "DELETE FROM net_traffic_daily WHERE day < date(?1, ?2)",
        rusqlite::params![today, format!("-{RETAIN_DAYS} days")],
    );
    let _ = conn.execute(
        "DELETE FROM net_traffic_daily WHERE day > ?1",
        rusqlite::params![today],
    );
}

/// 单个采样帧：差分入账 + 跨日归档 + 通知判定。任何 panic 由外层
/// catch_unwind 兜住，线程不退出。
fn sample_tick(app: &tauri::AppHandle, rec: &TrafficRecorder) {
    let prev_instant = *rec.last_sample.lock().unwrap_or_else(|p| p.into_inner());
    let mut networks = rec.networks.lock().unwrap_or_else(|p| p.into_inner());
    networks.refresh(true);
    // 计量点在 refresh 之后（system.rs 同款口径）：计数器差分窗口横跨整个
    // refresh 调用，若 elapsed 只量「上次结束 → 本次开始」，差分流量摊到
    // 偏短窗口会让网速告警的 rate 偏高、误触发。
    let elapsed = prev_instant.map(|p| p.elapsed().as_secs()).unwrap_or(0);
    *rec.last_sample.lock().unwrap_or_else(|p| p.into_inner()) = Some(std::time::Instant::now());

    // 窗口有效性：首帧无基线；跨睡眠窗口整窗丢弃。
    let window_valid = elapsed > 0 && elapsed <= MAX_WINDOW_SECS;
    let mut sum_bytes = 0u64;
    {
        let mut baselines = rec.baselines.lock().unwrap_or_else(|p| p.into_inner());
        let mut seen: HashMap<String, (u64, u64)> = HashMap::new();
        for (name, data) in networks.iter() {
            let t = (data.total_received(), data.total_transmitted());
            if let Some(prev) = baselines.get(name) {
                if window_valid {
                    let dr = t.0.saturating_sub(prev.0);
                    let dt = t.1.saturating_sub(prev.1);
                    rec.today_rx.fetch_add(dr, Ordering::Relaxed);
                    rec.today_tx.fetch_add(dt, Ordering::Relaxed);
                    rec.pending_rx.fetch_add(dr, Ordering::Relaxed);
                    rec.pending_tx.fetch_add(dt, Ordering::Relaxed);
                    sum_bytes += dr + dt;
                }
            }
            seen.insert(name.clone(), t);
        }
        // 只保留仍然存在的网卡基线（refresh(true) 已剔除消失者）。
        *baselines = seen;
    }

    // 跨日：先把 pending 归档到旧日行，成功才重置当日计数与告警标志。
    //
    // P2-11：`archive_to_db`（一次 SQLite 写，可能等 busy_timeout）此前在
    // `rec.day` 的锁内执行——而 `get_traffic_summary` 也要拿这把锁，
    // 归档慢时读数直接被阻塞。改为：锁内只做状态迁移（判定跨日 + 换日 +
    // 取走 pending），锁外归档。
    //
    // R5-13：归档失败**不再回滚日号**。旧实现失败即「日号回拨 + pending 退回
    // 新日 pending」，下一拍跨日分支再次触发，把（已含新一天增量的）整段
    // pending 写进旧日行——只有「午夜那一拍正好撞上 SQLite 写锁」才发生，
    // 但历史逐日数据会永久记错。现在旧日增量进 `carry`（日键钉死、逐拍重试），
    // 当日计数照常归零进入新的一天。
    let today = today_key();
    let day_changed = {
        let mut day = rec.day.lock().unwrap_or_else(|p| p.into_inner());
        let mut carry = rec.carry.lock().unwrap_or_else(|p| p.into_inner());
        rollover(&mut day, &mut carry, &today, rec)
    };
    // 锁外：先冲旧日残留（carry），再冲当日 pending。
    flush_carry(app, rec);

    // 周期落库（首个 tick 也落一次，建立当日行基线）。
    let tick = rec.tick.fetch_add(1, Ordering::Relaxed) + 1;
    if !day_changed && (tick == 1 || tick.is_multiple_of(FLUSH_EVERY_TICKS)) {
        let prx = rec.pending_rx.swap(0, Ordering::SeqCst);
        let ptx = rec.pending_tx.swap(0, Ordering::SeqCst);
        if !archive_to_db(app, &today, prx, ptx) {
            // 落库失败：增量退回 pending，下一轮重试。
            rec.pending_rx.fetch_add(prx, Ordering::SeqCst);
            rec.pending_tx.fetch_add(ptx, Ordering::SeqCst);
        }
    }
    // 保留期/未来日期清理只在启动时跑（start_traffic_recorder）——应用一次
    // 运行数月仍会越过 RETAIN_DAYS，时钟拨快产生的未来日期行也要运行期回收；
    // 这里在首拍（基线已落库后）补一次，每天成本一次小 DELETE。
    if tick == 1 {
        if let Some(state) = app.try_state::<crate::AppState>() {
            if let Ok(conn) = crate::db::lock_db(&state.db) {
                cleanup(&conn, &today);
            }
        }
    }
    // G-8：跨日翻转时顺手清一次通知/剪贴板过期行——写路径顺手清理只覆盖
    // 「有新数据」的表；长期不产生新通知/复制的场景里，过期行靠这里回收。
    // 自身的保留期清理也随跨日执行（P3：此前仅首拍一次，连续运行数月跨过
    // RETAIN_DAYS 后过期行持续累积）。
    if day_changed {
        if let Some(state) = app.try_state::<crate::AppState>() {
            if let Ok(conn) = crate::db::lock_db(&state.db) {
                cleanup(&conn, &today);
                if let Err(e) = crate::repositories::NotificationRepo::cleanup(&conn) {
                    log::debug!("daily notification cleanup: {e}");
                }
                if let Err(e) = crate::repositories::ClipboardRepo::cleanup(&conn) {
                    log::debug!("daily clipboard cleanup: {e}");
                }
            }
        }
    }

    // W-170 阈值通知。
    check_alerts(app, rec, sum_bytes, elapsed);
}

/// 跨日状态迁移（R5-13；收成函数便于单测）。
///
/// 返回是否真的换日。语义：
///  - 旧日尚未落库的增量进 `carry`，**日键钉死为旧日**（同日合并）；
///  - 当日累计与「日流量告警已触发」标志归零（新的一天从 0 计）；
///  - **不回拨日号**：归档失败也不能让旧日继续当「今天」——否则下一拍跨日
///    分支会把新一天的增量一并算进旧日行（旧实现的错源）。
fn rollover(
    day: &mut String,
    carry: &mut Vec<(String, u64, u64)>,
    today: &str,
    rec: &TrafficRecorder,
) -> bool {
    if today == day.as_str() {
        return false;
    }
    let old = std::mem::replace(day, today.to_string());
    let prx = rec.pending_rx.swap(0, Ordering::SeqCst);
    let ptx = rec.pending_tx.swap(0, Ordering::SeqCst);
    merge_carry(carry, &old, prx, ptx);
    rec.today_rx.store(0, Ordering::SeqCst);
    rec.today_tx.store(0, Ordering::SeqCst);
    rec.traffic_alert_fired_today.store(false, Ordering::SeqCst);
    true
}

/// 把一段旧日增量并入 carry（同日合并、保序；纯函数，单测覆盖）。
fn merge_carry(carry: &mut Vec<(String, u64, u64)>, day: &str, rx: u64, tx: u64) {
    if rx == 0 && tx == 0 {
        return;
    }
    match carry.iter_mut().find(|(d, _, _)| d == day) {
        Some(e) => {
            e.1 = e.1.saturating_add(rx);
            e.2 = e.2.saturating_add(tx);
        }
        None => carry.push((day.to_string(), rx, tx)),
    }
}

/// 逐条冲 carry：成功的出账，失败的留在表里下一拍重试。
/// 落点恒为各条目自己的**旧日**键，绝不会写进当日行。
fn flush_carry(app: &tauri::AppHandle, rec: &TrafficRecorder) {
    let entries: Vec<(String, u64, u64)> = {
        let carry = rec.carry.lock().unwrap_or_else(|p| p.into_inner());
        carry.clone()
    };
    if entries.is_empty() {
        return;
    }
    let mut archived: Vec<String> = Vec::new();
    for (day, rx, tx) in &entries {
        if archive_to_db(app, day, *rx, *tx) {
            archived.push(day.clone());
        } else {
            log::debug!("traffic history: 旧日归档仍失败（{day}），下一拍重试");
        }
    }
    if archived.is_empty() {
        return;
    }
    let mut carry = rec.carry.lock().unwrap_or_else(|p| p.into_inner());
    carry.retain(|(d, _, _)| !archived.iter().any(|a| a == d));
}

fn check_alerts(
    app: &tauri::AppHandle,
    rec: &TrafficRecorder,
    window_bytes: u64,
    elapsed_secs: u64,
) {
    use tauri_plugin_notification::NotificationExt;
    let cfg = &rec.alerts;

    // 网速阈值：超过触发一次，掉回阈值一半以下重新武装（滞回防抖）。
    if cfg.speed_enabled.load(Ordering::Relaxed) && elapsed_secs > 0 {
        let rate = window_bytes / elapsed_secs;
        let threshold = cfg.speed_threshold_bps.load(Ordering::Relaxed);
        let armed = rec.speed_alert_armed.load(Ordering::SeqCst);
        if armed && threshold > 0 && rate >= threshold {
            rec.speed_alert_armed.store(false, Ordering::SeqCst);
            let _ = app
                .notification()
                .builder()
                .title("网速偏高")
                .body(format!(
                    "当前网速 {}（超过阈值 {}）",
                    crate::system::fmt_rate_human(rate),
                    crate::system::fmt_rate_human(threshold)
                ))
                .show();
        } else if !armed && rate * 2 < threshold {
            rec.speed_alert_armed.store(true, Ordering::SeqCst);
        }
    }

    // 日流量阈值：当日只触发一次。
    if cfg.traffic_enabled.load(Ordering::Relaxed)
        && !rec.traffic_alert_fired_today.load(Ordering::SeqCst)
    {
        let threshold = cfg.traffic_threshold_bytes.load(Ordering::Relaxed);
        let used = rec.today_rx.load(Ordering::Relaxed) + rec.today_tx.load(Ordering::Relaxed);
        if threshold > 0 && used >= threshold {
            rec.traffic_alert_fired_today.store(true, Ordering::SeqCst);
            let _ = app
                .notification()
                .builder()
                .title("今日流量提醒")
                .body(format!(
                    "今日已用 {}（超过阈值 {}）",
                    crate::system::fmt_bytes_human(used),
                    crate::system::fmt_bytes_human(threshold)
                ))
                .show();
        }
    }
}

/// 显式退出路径的当日冲账（R-3）：`run_exit_cleanup` 随后 `process::exit`
/// 直接终结采样线程，线程尾部的冲账代码没有机会执行——主线程在这里把
/// pending 增量（≤ 一个落库周期）先行落库。与采样线程的周期落库用同一
/// swap 语义：每字节增量只被一侧取走，无重复记账。
pub fn flush_for_exit(app: &tauri::AppHandle) {
    let _serial = LIFECYCLE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let Some(rec) = current_recorder() else {
        return;
    };
    // R5-13：跨日残留（旧日键）先冲，再冲当日 pending。
    flush_carry(app, &rec);
    let day = rec.day.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let prx = rec.pending_rx.swap(0, Ordering::SeqCst);
    let ptx = rec.pending_tx.swap(0, Ordering::SeqCst);
    if !archive_to_db(app, &day, prx, ptx) {
        rec.pending_rx.fetch_add(prx, Ordering::SeqCst);
        rec.pending_tx.fetch_add(ptx, Ordering::SeqCst);
    }
}

/// 把一段增量归档进指定日期行（跨日归档与周期落库共用）。
/// 返回是否成功；失败由调用方把增量退回 pending。
fn archive_to_db(app: &tauri::AppHandle, day_key: &str, rx: u64, tx: u64) -> bool {
    if rx == 0 && tx == 0 {
        return true;
    }
    if let Some(state) = app.try_state::<crate::AppState>() {
        if let Ok(conn) = crate::db::lock_db(&state.db) {
            return flush_pending(&conn, day_key, rx, tx).is_ok();
        }
    }
    false
}

/* ------------------------------------------------------------------ */
/* 开关与生命周期（照 taskbar_net 模式：意图原子量 + 设置表持久化 +      */
/* 生命周期锁 + 可 join 的分片睡眠线程）。                              */
/*                                                                     */
/* 常驻采样线程是后台行为，默认**关**（与任务栏网速条 / IP 自动定位同为 */
/* opt-in）：不开启就没有 10s 唤醒采样、没有周期落库、也没有常驻线程—— */
/* 「偷偷跑占内存」的顾虑从根上消除。关闭时线程退出前把未落库增量冲账， */
/* 不丢数据。                                                           */
/* ------------------------------------------------------------------ */

/// 设置表键（settings 表，与任务栏网速条同款持久化通道）。
const SETTING_KEY: &str = "net:history:enabled";
static STATS_ENABLED: AtomicBool = AtomicBool::new(false);
/// 生命周期转换（写库 + 起/停线程）串行锁：快开快关不交错。
static LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());
/// 告警配置单例：set_net_alerts（经 tauri State）与采样线程共享同一实例。
static ALERTS: OnceLock<Arc<NetAlertConfig>> = OnceLock::new();

struct Sampler {
    rec: Arc<TrafficRecorder>,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

/// 采样线程持有句柄（None = 未在跑）。
static SAMPLER: Mutex<Option<Sampler>> = Mutex::new(None);

fn read_enabled_setting(app: &tauri::AppHandle) -> bool {
    let Some(state) = app.try_state::<crate::AppState>() else {
        return false;
    };
    // 纯 SELECT 走只读连接池（C-1 约定）。
    let Ok(conn) = state.read_db.acquire() else {
        return false;
    };
    crate::repositories::SettingsRepo::get(&conn, SETTING_KEY)
        .ok()
        .flatten()
        .map(|v| v == "true")
        .unwrap_or(false)
}

fn write_enabled_setting(app: &tauri::AppHandle, enabled: bool) {
    if let Some(state) = app.try_state::<crate::AppState>() {
        if let Ok(conn) = crate::db::lock_db(&state.db) {
            // 写失败静默会让本次开关在重启后回退，必须留痕。
            if let Err(e) =
                crate::repositories::SettingsRepo::set(&conn, SETTING_KEY, &enabled.to_string())
            {
                log::warn!("traffic stats setting persist failed: {e}");
            }
        }
    }
}

/// 起采样线程（调用方持有 LIFECYCLE_LOCK；已在跑则幂等返回）。
/// 每次开启都从库重载当日行 + 清理过期行，从干净状态恢复（跨「关闭期」
/// 的重启语义等价于应用刚启动）。
fn start_sampler_locked(app: &tauri::AppHandle) {
    let mut guard = SAMPLER.lock().unwrap_or_else(|p| p.into_inner());
    if guard.is_some() {
        return;
    }
    let alerts = ALERTS
        .get()
        .cloned()
        .unwrap_or_else(|| Arc::new(NetAlertConfig::default()));
    let rec = Arc::new(TrafficRecorder::new(alerts));
    if let Some(state) = app.try_state::<crate::AppState>() {
        if let Ok(conn) = crate::db::lock_db(&state.db) {
            load_today(&rec, &conn);
            cleanup(&conn, &today_key());
        }
    }
    let stop = Arc::new(AtomicBool::new(false));
    let handle = {
        let app = app.clone();
        let rec = rec.clone();
        let stop = stop.clone();
        std::thread::spawn(move || {
            loop {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                // 首个 tick 立即跑（建立计数基线），之后按采样周期循环；
                // 单帧 panic 只丢一帧，线程不退出。
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    sample_tick(&app, rec.as_ref())
                }));
                if let Err(p) = result {
                    let msg = p
                        .downcast_ref::<&str>()
                        .map(|s| s.to_string())
                        .or_else(|| p.downcast_ref::<String>().cloned())
                        .unwrap_or_else(|| "unknown".into());
                    log::error!("traffic recorder tick panic: {msg}");
                }
                // 分片睡眠（100ms）：关闭开关 ≤1 分片 + 当拍采样内退出。
                for _ in 0..(SAMPLE_SECS * 10) {
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
            }
            // 退出前冲账：未落库增量写入当日行，关闭开关不丢已产生流量。
            let day = rec.day.lock().unwrap_or_else(|p| p.into_inner()).clone();
            let prx = rec.pending_rx.swap(0, Ordering::SeqCst);
            let ptx = rec.pending_tx.swap(0, Ordering::SeqCst);
            if !archive_to_db(&app, &day, prx, ptx) {
                // 冲账失败把增量退回（下一周期/下次开启仍有账可续）。
                rec.pending_rx.fetch_add(prx, Ordering::SeqCst);
                rec.pending_tx.fetch_add(ptx, Ordering::SeqCst);
            }
        })
    };
    *guard = Some(Sampler {
        rec,
        stop,
        handle: Some(handle),
    });
}

/// 停采样线程（调用方持有 LIFECYCLE_LOCK；阻塞 join ≤1 个睡眠分片）。
fn stop_sampler_locked() {
    let taken = SAMPLER.lock().unwrap_or_else(|p| p.into_inner()).take();
    if let Some(mut s) = taken {
        s.stop.store(true, Ordering::Relaxed);
        if let Some(h) = s.handle.take() {
            let _ = h.join();
        }
    }
}

/// 当前采样器（未开启为 None）。查询命令用它拿当日内存权威值。
fn current_recorder() -> Option<Arc<TrafficRecorder>> {
    SAMPLER
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .map(|s| s.rec.clone())
}

/// 应用启动初始化：注册告警配置；上次退出时开关为开 → 恢复采样线程。
pub fn init_traffic_recorder(app: &tauri::AppHandle) {
    let alerts = Arc::new(NetAlertConfig::default());
    // 三处必须是**同一个** Arc：ALERTS 单例（start_sampler_locked 从这里取给
    // TrafficRecorder）、managed 句柄（set_net_alerts 经 State 写入）、以及
    // SharedNetAlerts 里包的那一份（P1-01）。
    let _ = ALERTS.set(alerts.clone());
    app.manage(SharedNetAlerts(alerts));
    if read_enabled_setting(app) {
        let _serial = LIFECYCLE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        STATS_ENABLED.store(true, Ordering::SeqCst);
        start_sampler_locked(app);
    }
    // 启动自检（P1-01）：manage 的类型与命令的 `State<SharedNetAlerts>` 不一致
    // 时命令会恒失败（前端阈值永不生效，界面却显示已保存）。这类漂移编译器
    // 抓不到——start_sampler_locked 走的是 ALERTS 单例而非 managed 状态——所以
    // 在启动日志里留下明确证据，而不是启动后静默零告警。
    if app.try_state::<SharedNetAlerts>().is_none() {
        log::error!(
            "net alerts state missing: manage(SharedNetAlerts) failed or was replaced; \
             set_net_alerts will always return 'state not managed'"
        );
    }
}

/* ------------------------------------------------------------------ */
/* 命令                                                                  */
/* ------------------------------------------------------------------ */

/// 流量汇总（今日 + 本月）。今日值来自记录器内存（权威、含未落库增量），
/// 本月值 = 库内当月其余天数之和 + 今日内存值。
#[derive(Serialize, Clone, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct TrafficSummary {
    /// 本地日期 "YYYY-MM-DD"。
    pub day: String,
    #[ts(type = "number")]
    pub today_rx: u64,
    #[ts(type = "number")]
    pub today_tx: u64,
    #[ts(type = "number")]
    pub month_rx: u64,
    #[ts(type = "number")]
    pub month_tx: u64,
}

#[tauri::command]
pub async fn get_traffic_summary(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<TrafficSummary> {
    // 窗口闸门：流量计数属本机网络隐私面（同 system.rs M3 族标准）。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 开关未开：没有采样器就没有「今日内存权威值」，明确报错（前端开关关
    // 状态下也不请求本命令）。
    let Some(rec) = current_recorder() else {
        return Err("流量统计未开启".into());
    };
    // async + spawn_blocking：库里查询要走写库互斥锁（备份/导入可能持有数秒），
    // 同步命令会把它搬上主线程冻结全部窗口（与 commands.rs R1 约定一致）。
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("流量汇总任务失败:{e}"))`）。
    blocking_msg(move || -> Result<TrafficSummary, String> {
        // 与跨日翻转竞态的安全快照：翻转线程在 day 锁内重置 today_* 原子，这里
        // 也必须在同一把锁内一并读出 day + today 计数——否则可能拿到「旧日 +
        // 已清零的 today」错位组合（午夜一瞬，月合计漏掉刚归档的旧行）。
        let (today, snap_rx, snap_tx) = {
            let day = rec.day.lock().unwrap_or_else(|p| p.into_inner());
            (
                day.clone(),
                rec.today_rx.load(Ordering::SeqCst),
                rec.today_tx.load(Ordering::SeqCst),
            )
        };
        // day 键由本模块 today_key() 生成（YYYYMMDD，恒 ≥7 字符），get 而非
        // 裸切片防御异常来源（DB 回填/测试桩）造成的短串 panic。
        let month_prefix = today.get(..7).unwrap_or(&today);
        let mut month_rx = 0u64;
        let mut month_tx = 0u64;
        if let Some(state) = app.try_state::<crate::AppState>() {
            // 纯 SELECT 走 WAL 读连接：不与备份/导入的写事务互锁（C-1 模式）。
            if let Ok(conn) = state.read_db.acquire() {
                // 只累计「非今日」的行：今日以内存为准（库内今日行滞后 ≤60s）。
                let q = |sql: &str| -> u64 {
                    conn.query_row(sql, rusqlite::params![month_prefix, today], |r| {
                        r.get::<_, i64>(0)
                    })
                    .unwrap_or(0)
                    .max(0) as u64
                };
                month_rx = q(
                    "SELECT COALESCE(SUM(rx_bytes),0) FROM net_traffic_daily WHERE day LIKE ?1 || '%' AND day != ?2",
                );
                month_tx = q(
                    "SELECT COALESCE(SUM(tx_bytes),0) FROM net_traffic_daily WHERE day LIKE ?1 || '%' AND day != ?2",
                );
            }
        }
        month_rx += snap_rx;
        month_tx += snap_tx;
        Ok(TrafficSummary {
            day: today,
            today_rx: snap_rx,
            today_tx: snap_tx,
            month_rx,
            month_tx,
        })
    })
    .await
}

/// 近 N 天逐日流量（升序），供历史视图/曲线。
#[derive(Serialize, Clone, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct TrafficDay {
    pub day: String,
    #[ts(type = "number")]
    pub rx: u64,
    #[ts(type = "number")]
    pub tx: u64,
}

#[tauri::command]
pub async fn get_traffic_daily(
    window: tauri::Window,
    app: tauri::AppHandle,
    days: Option<i64>,
) -> CommandResult<Vec<TrafficDay>> {
    // 同 get_traffic_summary：窗口闸门 + DB 查询不占主线程。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（JoinError 只在 command_result 翻译）。
    blocking_msg(move || -> Result<Vec<TrafficDay>, String> {
        let days = days.unwrap_or(30).clamp(1, RETAIN_DAYS);
        let mut out: Vec<TrafficDay> = Vec::new();
        if let Some(state) = app.try_state::<crate::AppState>() {
            // 纯 SELECT 走 WAL 读连接（同 get_traffic_summary）。
            if let Ok(conn) = state.read_db.acquire() {
                let mut stmt = conn
                    .prepare(
                        "SELECT day, rx_bytes, tx_bytes FROM net_traffic_daily
                         WHERE day >= date('now', 'localtime', ?1) ORDER BY day ASC",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(rusqlite::params![format!("-{} days", days - 1)], |r| {
                        Ok(TrafficDay {
                            day: r.get(0)?,
                            rx: r.get::<_, i64>(1)?.max(0) as u64,
                            tx: r.get::<_, i64>(2)?.max(0) as u64,
                        })
                    })
                    .map_err(|e| e.to_string())?;
                for row in rows.flatten() {
                    out.push(row);
                }
            }
        }
        Ok(out)
    })
    .await
}

/// 阈值换算 + clamp：`value` 按 `scale` 缩放到字节/秒（或字节），NaN 与负数
/// 归 0（= 关闭该阈值，`check_alerts` 里 `threshold > 0` 才拦），±inf/超大值由
/// `as u64` 的饱和转换落到 `u64::MAX`，不会 panic 也不会回绕。返回 u64。
fn scaled_u64(value: f64, scale: f64) -> u64 {
    let scaled = value * scale;
    // NaN 与负数都按 0 处理；注意不能只写 `scaled < 0.0`——NaN 比较恒 false。
    if scaled.is_nan() || scaled < 0.0 {
        return 0;
    }
    scaled as u64
}

/// 纯函数：把前端阈值写进告警配置（命令体只是闸门 + 调用本函数）。
///
/// 语义与旧命令体逐字一致：Mbps → 字节/秒（`* 1e6 / 8`），GB → 字节
/// （`* 1024^3`），负值/NaN 归 0。抽出来是为了能单测「写入后可读回」与
/// clamp 行为，不必构造 AppHandle。
pub(crate) fn apply_net_alerts(
    alerts: &NetAlertConfig,
    speed_enabled: bool,
    speed_mbps: f64,
    traffic_enabled: bool,
    traffic_gb: f64,
) {
    alerts.speed_enabled.store(speed_enabled, Ordering::Relaxed);
    alerts
        .speed_threshold_bps
        .store(scaled_u64(speed_mbps, 1_000_000.0 / 8.0), Ordering::Relaxed);
    alerts
        .traffic_enabled
        .store(traffic_enabled, Ordering::Relaxed);
    alerts.traffic_threshold_bytes.store(
        scaled_u64(traffic_gb, 1024.0 * 1024.0 * 1024.0),
        Ordering::Relaxed,
    );
}

/// 推送阈值告警配置（前端在设置变更与应用启动水合后各调一次）。
#[tauri::command]
pub fn set_net_alerts(
    window: tauri::Window,
    alerts: tauri::State<'_, SharedNetAlerts>,
    speed_enabled: bool,
    speed_mbps: f64,
    traffic_enabled: bool,
    traffic_gb: f64,
) -> Result<(), String> {
    // 窗口闸门：告警阈值驱动系统通知，不给 web-preview 远程页面写。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // `alerts.0` 与采样线程持有的是同一个 Arc（P1-01：manage 与 State 的类型
    // 必须同名同实例，绝不能在命令侧 clone 一份 NetAlertConfig）。
    apply_net_alerts(
        alerts.0.as_ref(),
        speed_enabled,
        speed_mbps,
        traffic_enabled,
        traffic_gb,
    );
    Ok(())
}

/// 查询流量统计总开关（设置页渲染用；以内存态为准，启动时由持久化值同步）。
#[tauri::command]
pub fn get_traffic_stats_enabled(window: tauri::Window) -> Result<bool, String> {
    crate::require_trusted(&window)?;
    Ok(STATS_ENABLED.load(Ordering::SeqCst))
}

/// 流量统计总开关：写库持久化 + 起/停采样线程。
///
/// async：写库若同步做会撞上备份/导入持有写锁数秒的窗口期把全部窗口冻住
/// （R1 约定）；整个转换（写库 + 起/停线程）在 LIFECYCLE_LOCK 下的同一次
/// spawn_blocking 里串行完成，快开快关不交错。
#[tauri::command]
pub async fn set_traffic_stats_enabled(
    window: tauri::Window,
    app: tauri::AppHandle,
    enabled: bool,
) -> CommandResult<()> {
    // 窗口闸门：起/停后台线程是真实系统副作用，只允许受信窗口驱动。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("traffic stats lifecycle failed: {e}"))`）。
    blocking_msg(move || -> Result<(), String> {
        let _serial = LIFECYCLE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        STATS_ENABLED.store(enabled, Ordering::SeqCst);
        write_enabled_setting(&app, enabled);
        if enabled {
            start_sampler_locked(&app);
        } else {
            stop_sampler_locked();
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{in_memory, MIGRATIONS};

    fn conn() -> rusqlite::Connection {
        in_memory(MIGRATIONS).expect("in-memory db")
    }

    /// 增量 UPSERT 语义：重复写入同一天必须累加而不是覆盖（落库与跨日
    /// 归档都依赖这一点）。
    #[test]
    fn flush_accumulates_per_day() {
        let c = conn();
        flush_pending(&c, "2026-09-18", 100, 50).unwrap();
        flush_pending(&c, "2026-09-18", 200, 0).unwrap();
        flush_pending(&c, "2026-09-19", 1, 1).unwrap();
        let (rx, tx): (i64, i64) = c
            .query_row(
                "SELECT rx_bytes, tx_bytes FROM net_traffic_daily WHERE day = '2026-09-18'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((rx, tx), (300, 50));
        let n: i64 = c
            .query_row("SELECT COUNT(*) FROM net_traffic_daily", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 2);
    }

    /// cleanup：过期行删除、未来日期行删除、当日与近一年保留。
    #[test]
    fn cleanup_prunes_expired_and_future_rows() {
        let c = conn();
        for day in ["2024-01-01", "2026-09-18", "2027-01-01"] {
            c.execute(
                "INSERT INTO net_traffic_daily(day, rx_bytes, tx_bytes) VALUES(?1, 1, 1)",
                [day],
            )
            .unwrap();
        }
        cleanup(&c, "2026-09-18");
        let days: Vec<String> = {
            let mut stmt = c
                .prepare("SELECT day FROM net_traffic_daily ORDER BY day")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get(0)).unwrap();
            rows.flatten().collect()
        };
        assert_eq!(days, vec!["2026-09-18".to_string()]);
    }

    /// load_today：库中已有当日行时载入为基数（重启后接着累计）。
    #[test]
    fn load_today_resumes_bucket() {
        let c = conn();
        c.execute(
            "INSERT INTO net_traffic_daily(day, rx_bytes, tx_bytes) VALUES(?1, 500, 250)",
            [today_key().as_str()],
        )
        .unwrap();
        let rec = TrafficRecorder::new(Arc::new(NetAlertConfig::default()));
        load_today(&rec, &c);
        assert_eq!(rec.today_rx.load(Ordering::SeqCst), 500);
        assert_eq!(rec.today_tx.load(Ordering::SeqCst), 250);
    }

    /// 差分基线的回落保护语义与采样线程一致：计数器变小 → checked_sub
    /// 归 0（这里是语义对齐的纯函数级验证）。
    #[test]
    fn counter_reset_yields_zero_delta() {
        let prev: (u64, u64) = (1_000_000, 2_000_000);
        let cur: (u64, u64) = (500, 300);
        assert_eq!(cur.0.saturating_sub(prev.0), 0);
        assert_eq!(cur.1.saturating_sub(prev.1), 0);
    }

    /// R5-13：换日时旧日 pending 进 carry（日键钉死在旧日），当日计数归零；
    /// 归档失败也不回拨日号——否则下一拍会把新一天增量算进旧日行。
    #[test]
    fn rollover_pins_old_day_in_carry() {
        let rec = TrafficRecorder::new(Arc::new(NetAlertConfig::default()));
        let mut day = "2026-10-25".to_string();
        let mut carry: Vec<(String, u64, u64)> = Vec::new();
        rec.pending_rx.store(100, Ordering::SeqCst);
        rec.pending_tx.store(40, Ordering::SeqCst);
        rec.today_rx.store(900, Ordering::SeqCst);
        rec.today_tx.store(300, Ordering::SeqCst);
        rec.traffic_alert_fired_today.store(true, Ordering::SeqCst);

        assert!(rollover(&mut day, &mut carry, "2026-10-26", &rec));
        assert_eq!(day, "2026-10-26", "日号必须前进（不回拨）");
        assert_eq!(carry, vec![("2026-10-25".to_string(), 100, 40)]);
        assert_eq!(rec.today_rx.load(Ordering::SeqCst), 0);
        assert_eq!(rec.today_tx.load(Ordering::SeqCst), 0);
        assert!(!rec.traffic_alert_fired_today.load(Ordering::SeqCst));
        assert_eq!(rec.pending_rx.load(Ordering::SeqCst), 0);

        // 同一拍内不会再换日（今天 == day）。
        assert!(!rollover(&mut day, &mut carry, "2026-10-26", &rec));
        assert_eq!(carry.len(), 1);
    }

    /// R5-13：归档失败的旧日残留滞留在 carry（钉住旧日键），新一天的增量走
    /// pending → 当日行；carry 同日再进来时按字节合并。
    #[test]
    fn carry_keeps_old_day_bytes_separate_from_new_day() {
        let mut carry: Vec<(String, u64, u64)> = Vec::new();
        merge_carry(&mut carry, "2026-10-25", 100, 40);
        merge_carry(&mut carry, "2026-10-25", 50, 10); // 同日合并
        merge_carry(&mut carry, "2026-10-26", 7, 7); // 另一天单列
        merge_carry(&mut carry, "2026-10-26", 0, 0); // 空增量不入表
        assert_eq!(
            carry,
            vec![
                ("2026-10-25".to_string(), 150, 50),
                ("2026-10-26".to_string(), 7, 7),
            ]
        );
    }

    /// P1-01：`apply_net_alerts` 写入后 4 个原子量都能读回（单位换算与旧命令体
    /// 一致：Mbps → 字节/秒、GB → 字节）。
    #[test]
    fn apply_net_alerts_writes_all_four_atomics() {
        let cfg = NetAlertConfig::default();
        apply_net_alerts(&cfg, true, 12.5, true, 3.0);
        assert!(cfg.speed_enabled.load(Ordering::Relaxed));
        // 12.5 Mbps = 12.5 * 1e6 / 8 = 1_562_500 B/s（精确值，无浮点误差）
        assert_eq!(
            cfg.speed_threshold_bps.load(Ordering::Relaxed),
            1_562_500,
            "Mbps → 字节/秒"
        );
        assert!(cfg.traffic_enabled.load(Ordering::Relaxed));
        assert_eq!(
            cfg.traffic_threshold_bytes.load(Ordering::Relaxed),
            3 * 1024 * 1024 * 1024,
            "GB → 字节"
        );

        // 一次性写回默认（enabled=false, 阈值 0）也是同一函数负责。
        apply_net_alerts(&cfg, false, 0.0, false, 0.0);
        assert!(!cfg.speed_enabled.load(Ordering::Relaxed));
        assert!(!cfg.traffic_enabled.load(Ordering::Relaxed));
        assert_eq!(cfg.speed_threshold_bps.load(Ordering::Relaxed), 0);
        assert_eq!(cfg.traffic_threshold_bytes.load(Ordering::Relaxed), 0);
    }

    /// P1-01：NaN / 负数阈值必须 clamp 到 0（= 该阈值不触发），且不得 panic
    /// 或写出垃圾值；enabled 标志仍按入参落（阈值 0 由 check_alerts 的
    /// `threshold > 0` 兜住，与旧实现语义一致）。
    #[test]
    fn apply_net_alerts_clamps_nan_and_negative() {
        let cfg = NetAlertConfig::default();
        apply_net_alerts(&cfg, true, f64::NAN, true, -5.0);
        assert_eq!(
            cfg.speed_threshold_bps.load(Ordering::Relaxed),
            0,
            "NaN → 0"
        );
        assert_eq!(
            cfg.traffic_threshold_bytes.load(Ordering::Relaxed),
            0,
            "负数 → 0"
        );
        assert!(cfg.speed_enabled.load(Ordering::Relaxed));
        assert!(cfg.traffic_enabled.load(Ordering::Relaxed));

        // 反向组合：网速负数、流量 NaN。
        apply_net_alerts(&cfg, false, -1.0, false, f64::NAN);
        assert_eq!(cfg.speed_threshold_bps.load(Ordering::Relaxed), 0);
        assert_eq!(cfg.traffic_threshold_bytes.load(Ordering::Relaxed), 0);
        assert!(!cfg.speed_enabled.load(Ordering::Relaxed));
        assert!(!cfg.traffic_enabled.load(Ordering::Relaxed));

        // 极端值不 panic：±inf 由饱和转换吃掉（不依赖真实 AppHandle）。
        apply_net_alerts(&cfg, true, f64::INFINITY, true, f64::NEG_INFINITY);
        assert_eq!(
            cfg.speed_threshold_bps.load(Ordering::Relaxed),
            u64::MAX,
            "+inf 饱和"
        );
        assert_eq!(
            cfg.traffic_threshold_bytes.load(Ordering::Relaxed),
            0,
            "-inf → 0"
        );
    }

    /// P1-01 核心契约：`SharedNetAlerts` 只是同一 `Arc` 的显式句柄——克隆它
    /// 不复制配置，经句柄写入的值在「采样线程侧」的 Arc 上立即可见，且
    /// `TrafficRecorder::new` 拿到的确实是这一个实例。
    ///
    /// 不依赖真实 AppHandle：`ALERTS` 是进程级 OnceLock，只可能被真实 init
    /// 写入一次，这里用测试自己构造的 Arc 验证 newtype 语义（同一实例）。
    #[test]
    fn shared_net_alerts_wraps_same_arc() {
        let sampler_side = Arc::new(NetAlertConfig::default());
        let shared = SharedNetAlerts(sampler_side.clone());
        assert!(
            Arc::ptr_eq(&shared.0, &sampler_side),
            "manage 的句柄必须包同一个 Arc"
        );

        // 命令侧经 alerts.0 写入 → 采样线程侧立即可见（同一份原子量）。
        apply_net_alerts(shared.0.as_ref(), true, 8.0, true, 1.5);
        assert!(sampler_side.speed_enabled.load(Ordering::Relaxed));
        assert_eq!(
            sampler_side.speed_threshold_bps.load(Ordering::Relaxed),
            1_000_000,
            "8 Mbps = 1_000_000 B/s"
        );
        assert!(sampler_side.traffic_enabled.load(Ordering::Relaxed));

        // 记录器持有的 alerts 也是同一个 Arc（check_alerts 读的就是它）。
        let rec = TrafficRecorder::new(shared.0.clone());
        assert!(
            Arc::ptr_eq(&rec.alerts, &sampler_side),
            "TrafficRecorder 必须与命令共享同一实例"
        );

        // 句柄克隆 = 浅拷贝（同一实例），不是配置副本。
        let cloned = shared.clone();
        assert!(Arc::ptr_eq(&cloned.0, &sampler_side));
        apply_net_alerts(cloned.0.as_ref(), false, 0.0, false, 0.0);
        assert!(
            !sampler_side.speed_enabled.load(Ordering::Relaxed),
            "经克隆句柄写入同样落到原实例"
        );
    }
}
