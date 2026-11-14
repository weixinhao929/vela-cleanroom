//! Multi-monitor support: enumerate the available monitors, create one widget
//! window per display, and keep the window set in sync when displays are
//! hot-plugged / unplugged or change resolution.

use crate::command_result::{blocking_msg, CommandResult};
use crate::monitor_plan::{self, LayerContentFlags, LayerPlan, MonitorSnapshot, SlotTopology};
use crate::webview_builder::SecureWebview;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager, Monitor, WebviewUrl, WebviewWindowBuilder};

/// D-审计修复：持久化「物理显示器 → 稳定槽位」映射的 settings 键。
/// `widget-<slot>` 窗口与前端 `#screen=<slot>` 布局分区都以槽位为键；
/// 没有这层映射时，热插拔/重启导致的枚举顺序变化会让两屏布局互换。
const MONITOR_SLOT_KEY: &str = "monitor:slots";

#[derive(Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct MonitorInfo {
    pub id: u32,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    /// DPI 缩放比（1.0 = 100%）。设置页显示器卡片展示；物理分辨率与逻辑
    /// 分辨率的换算依据。
    pub scale: f64,
    pub is_primary: bool,
}

/// Returns the list of connected monitors with their virtual-screen positions.
/// `id` 是稳定槽位（跨重启/换序指向同一物理屏），不是本次枚举下标。
///
/// async + spawn_blocking：`resolve_monitor_slots` 会读写 SQLite 槽位表，
/// 同步命令在主线程上等锁会在备份/导入持锁期间冻结所有窗口（R1 规则）。
#[tauri::command]
pub async fn list_monitors(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<Vec<MonitorInfo>> {
    // E-6：显示器拓扑属硬件枚举面，与 M3 族同标准收 enum 名单。
    if !crate::enum_system_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || list_monitors_blocking(&app)).await
}

fn list_monitors_blocking(app: &tauri::AppHandle) -> Result<Vec<MonitorInfo>, String> {
    let monitors = app
        .available_monitors()
        .map_err(|e| format!("无法枚举显示器: {e}"))?;
    let slotted = resolve_monitor_slots(app, &monitors);

    // B6：主屏判定按几何（位置+尺寸）比对而非按名字——两台同型号显示器
    // 的 EDID 名字可能重复，按名比较会把副屏也标成主屏（「复制主屏布局」
    // 的显隐随之错乱）。拓扑内两块屏不可能同位同尺寸，几何即唯一。
    let primary = app.primary_monitor().ok().flatten();

    let mut out = Vec::with_capacity(slotted.len());
    for (slot, monitor) in &slotted {
        let pos = monitor.position();
        let size = monitor.size();
        let name = monitor
            .name()
            .cloned()
            .unwrap_or_else(|| format!("显示器 {}", slot + 1));
        let is_primary = primary
            .as_ref()
            .map(|p| p.position() == pos && p.size() == size)
            .unwrap_or(false);
        out.push(MonitorInfo {
            id: *slot as u32,
            is_primary,
            name,
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            scale: monitor.scale_factor().max(1.0),
        });
    }

    Ok(out)
}

/// Loads the persisted {physical-name -> slot} map. Any failure (state not yet
/// managed, DB locked/poisoned, corrupt JSON) degrades to an empty map, i.e.
/// legacy enumeration-order behaviour for this one pass.
fn load_slot_map(app: &tauri::AppHandle) -> HashMap<String, usize> {
    let state = match app.try_state::<crate::AppState>() {
        Some(s) => s,
        None => return HashMap::new(),
    };
    // 读走 WAL 读连接：本函数经显示器热插拔的主线程拓扑同步调用，而写连接
    // 可能被备份/导入的整库长事务持锁——读者不阻塞，主线程不会冻结（冻结
    // 会让全部 webview 卡死、WH_MOUSE_LL 低级钩子因不泵消息被系统摘除）。
    let guard = match state.read_db.acquire() {
        Ok(g) => g,
        Err(_) => return HashMap::new(),
    };
    match crate::repositories::SettingsRepo::get(&guard, MONITOR_SLOT_KEY) {
        Ok(Some(raw)) => serde_json::from_str::<HashMap<String, usize>>(&raw).unwrap_or_default(),
        _ => HashMap::new(),
    }
}

/// 待写槽的合并状态机（RW-07）。
///
/// 旧实现用 `AtomicBool` 做「在飞」标志，而在飞那条线程持有的是**调用时克隆
/// 的 map**：命中 pending 的新映射被直接丢弃，连续拓扑变化后落盘的
/// `monitor:slots` 可能落后一轮（重启后副屏槽位错位）。这里改成「最新值槽 +
/// 在飞标志」：后到的映射覆盖待写槽，写线程每轮取走最新值，收尾时若又有
/// 新值就继续写——合并语义成立，最新映射永不丢。
struct SlotSaveQueue {
    /// 尚未落盘的最新映射（None = 无可写）。
    pending: Option<HashMap<String, usize>>,
    /// 是否有写线程在飞。
    running: bool,
}

impl SlotSaveQueue {
    const fn new() -> Self {
        SlotSaveQueue {
            pending: None,
            running: false,
        }
    }

    /// 提交一份映射。返回 true = 调用方负责起写线程；false = 已有线程在飞
    /// （它会在本轮收尾时取到刚提交的这份**最新**值）。
    fn submit(&mut self, map: &HashMap<String, usize>) -> bool {
        self.pending = Some(map.clone());
        if self.running {
            return false;
        }
        self.running = true;
        true
    }

    /// 写线程取下一份；返回 None 表示队列已空并释放「在飞」职责（此后的
    /// submit 会重新起线程）。取值与释放同在一个临界区内，不会丢提交。
    fn next_or_release(&mut self) -> Option<HashMap<String, usize>> {
        match self.pending.take() {
            Some(map) => Some(map),
            None => {
                self.running = false;
                None
            }
        }
    }

    /// 线程起不来（spawn 失败）时复位，不留「永远在飞」的假象。
    fn abort(&mut self) {
        self.pending = None;
        self.running = false;
    }
}

/// 进程级待写槽（见 [`SlotSaveQueue`]）。
static SLOT_SAVE_QUEUE: Mutex<SlotSaveQueue> = Mutex::new(SlotSaveQueue::new());

/// Best-effort persist; a failed write only costs mapping continuity.
/// 写入挪后台线程：调用方（热插拔拓扑同步）在主线程上，写锁可能被
/// 备份/导入长事务持有，同步等待会冻结 UI（与 load 的读连接理由成对）。
///
/// P2-11：原来的三层 `if let` 让「取不到 state / 拿不到写锁 / 序列化失败」
/// 三种情况都静默返回——用户看到的是「每次插拔后槽位互换」，日志里一个字
/// 都没有。逐层补 `log::warn!`；并发保存用 [`SlotSaveQueue`] 合并（RW-07：
/// 后到的映射覆盖待写槽，写线程收尾取最新值，不再丢最新一轮）。
fn save_slot_map(app: &tauri::AppHandle, map: &HashMap<String, usize>) {
    let duty = {
        let mut queue = SLOT_SAVE_QUEUE.lock().unwrap_or_else(|p| p.into_inner());
        queue.submit(map)
    };
    if !duty {
        // 已有写线程在飞：它下一轮会取到刚覆盖进去的最新映射。
        log::debug!("monitor: slot map save coalesced (latest value queued)");
        return;
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("monitor-slot-save".into())
        .spawn(move || loop {
            let next = SLOT_SAVE_QUEUE
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .next_or_release();
            let Some(next) = next else { break };
            if let Err(e) = write_slot_map(&app, &next) {
                log::warn!("persisting monitor slot map failed: {e}（显示器槽位可能重排）");
            }
        });
    if let Err(e) = spawned {
        SLOT_SAVE_QUEUE
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .abort();
        log::warn!("monitor: spawn slot-save thread failed: {e}");
    }
}

/// 落盘一份槽位映射（写线程内执行；错误上抛给调用方记日志）。
fn write_slot_map(app: &tauri::AppHandle, map: &HashMap<String, usize>) -> Result<(), String> {
    let Some(state) = app.try_state::<crate::AppState>() else {
        return Err("AppState 未就绪".into());
    };
    let guard = crate::db::lock_db(&state.db).map_err(|e| e.to_string())?;
    let json = serde_json::to_string(map).map_err(|e| e.to_string())?;
    crate::repositories::SettingsRepo::set(&guard, MONITOR_SLOT_KEY, &json)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Physical identity key for a monitor. Tauri exposes the display device name
/// on Windows/macOS; nameless adapters fall back to a geometry-derived tag so
/// they at least stay stable within a session.
fn monitor_key(m: &Monitor) -> String {
    match m.name() {
        Some(n) if !n.trim().is_empty() => n.clone(),
        _ => {
            let p = m.position();
            let s = m.size();
            format!("anon:{}x{}@{},{}", s.width, s.height, p.x, p.y)
        }
    }
}

/// Resolves the CURRENT enumeration into stable per-display slots:
/// known physical names keep their persisted slot, unseen displays take the
/// lowest free slot, stale entries are retained so re-plugging restores the
/// original assignment. Output is sorted by slot and pairs each slot with its
/// live Monitor handle.
pub fn resolve_monitor_slots(
    app: &tauri::AppHandle,
    monitors: &[Monitor],
) -> Vec<(usize, Monitor)> {
    let keys: Vec<String> = monitors.iter().map(monitor_key).collect();
    let unique_keys = dedupe_monitor_keys(keys);

    let mut saved = load_slot_map(app);
    // Prune unbounded growth: drop stale entries beyond a sane display count.
    if saved.len() > 16 {
        saved.retain(|k, _| unique_keys.contains(k));
    }
    let saved_before = saved.clone();

    let by_key: HashMap<&String, &Monitor> = unique_keys.iter().zip(monitors.iter()).collect();
    let assigned = assign_slots(&saved, &unique_keys);
    let mut claimed: Vec<(usize, Monitor)> = assigned
        .iter()
        .map(|(k, slot)| (*slot, by_key[*k].clone()))
        .collect();
    claimed.sort_by_key(|(s, _)| *s);

    // Persist the full merged map (stale entries survive for future re-plugs).
    // P3-03：落盘必须写**去重键**（unique_keys）而不是 monitor_key(m)——同名
    // 显示器（如两块「通用即插即用监视器」）经去重后是 `name` / `name#1`，
    // 两者各占一个槽；写回原始键会让后写覆盖先写，下次启动两块屏互换槽位。
    // P1：reconcile 每次都走这里，拓扑没变时不再空写 SQLite（save 线程 +
    // WAL 写全免）。
    for (k, slot) in &assigned {
        saved.insert((*k).clone(), *slot);
    }
    if saved != saved_before {
        save_slot_map(app, &saved);
    }
    claimed
}

/// P3-03：同名显示器（如两块「通用即插即用监视器」）按出现顺序加 `#1`、`#2`
/// 后缀去重，得到**槽位身份**。分配与落盘都必须用这份键：用原始键会让两条
/// 记录互相覆盖，下次启动两块屏槽位互换。
fn dedupe_monitor_keys(keys: Vec<String>) -> Vec<String> {
    let mut seen = HashMap::new();
    keys.into_iter()
        .map(|k| {
            let n = seen.entry(k.clone()).or_insert(0);
            *n += 1;
            if *n == 1 {
                k
            } else {
                format!("{k}#{}", *n - 1)
            }
        })
        .collect()
}

/// E-5 抽出的槽位分配纯函数（显示器增删同步状态机的核心，无持久化/句柄）：
///  - 已保存且该槽未被本轮占用 → 保住原槽（重插拔恢复原分配）；
///  - 其余（新屏，或保存表里两条撞同一槽的损坏态）→ 最低空闲槽；
///  - 输入 saved 只读：陈旧条目原样保留在调用方的持久化表里。
fn assign_slots<'a>(
    saved: &HashMap<String, usize>,
    keys: &'a [String],
) -> Vec<(&'a String, usize)> {
    let mut claimed: Vec<(&String, usize)> = Vec::new();
    let mut pending: Vec<&String> = Vec::new();
    for key in keys {
        match saved.get(key) {
            Some(&slot) if !claimed.iter().any(|(_, s)| *s == slot) => claimed.push((key, slot)),
            _ => pending.push(key),
        }
    }
    // Lowest free slot per unseen display.
    for key in pending {
        let mut slot = 0;
        while claimed.iter().any(|(_, s)| *s == slot) {
            slot += 1;
        }
        claimed.push((key, slot));
    }
    claimed
}

/// P1 storage reader：把「某屏有没有内容」的三种存储形状读成两层的 flags，
/// 作为“空屏不建 widget 窗”的依据。数据源是前端 localStorage 权威源的 SQLite
/// 镜像（每次布局/dock 落盘都同步镜像，见 widget-store 的 writeInstancesNow /
/// saveDock）：
/// - `widget:layout:<N>:*`：任一布局数组非空 → 该层有内容（按前缀直接扫，
///   不依赖 `widget:views:<N>` 索引——views 镜像只在用户编辑视图清单时写，
///   布局镜像是每次布局落盘都写的更强信号；views 缺键时走索引会把
///   “有小组件的屏”误判成空屏，关灵动岛即触发误销毁，见 2026-10-03 案例）；
/// - `widget:dock:<N>`：灵动岛 `enabled` 且 `tiles` 非空 → 该层有内容；
/// - `widget:shelf:<N>`：环绕球 `bottom` / `top`（前端按该屏所有视图汇总）
///   → 对应层有内容。只有一颗悬浮球的屏也能建对窗口。
///
/// 这层是本模块唯一的「存储形状 → 事实」翻译：形状解析与合并口径在
/// `monitor_plan::content_flags_from_shapes`（纯函数、可单测），规划本身
/// （`monitor_plan::plan_widget_layers`）只吃结果，因此组合规则不再被 IO 绑住。
///
/// 读走只读连接池（与 load_slot_map 同理：不阻塞写连接，也不被备份/导入
/// 长事务卡住）。镜像陈旧（localStorage 被清后未触发回写）时最多误建一个
/// 空窗：该窗 hydrate 后前端发 reconcile 对账销毁，自愈收敛。
fn read_layer_content(app: &tauri::AppHandle, slot: usize) -> LayerContentFlags {
    let Some(state) = app.try_state::<crate::AppState>() else {
        // 状态不可用（理论不可达：setup 先 manage 再建窗）宁可保持旧行为。
        return LayerContentFlags::both_present();
    };
    let Ok(conn) = state.read_db.acquire() else {
        return LayerContentFlags::both_present();
    };
    let get = |key: &str| {
        crate::repositories::SettingsRepo::get(&conn, key)
            .ok()
            .flatten()
    };
    let dock = get(&format!("widget:dock:{slot}"));
    let shelf = get(&format!("widget:shelf:{slot}"));

    // 布局镜像按前缀直扫（不经过 views 索引）：键形如 `widget:layout:<slot>:<viewId>`，
    // 前缀末位的 `:` 保证不会匹配到 slot 12 一类更长槽位号。
    let layouts = match crate::repositories::SettingsRepo::list_by_prefix(
        &conn,
        &format!("widget:layout:{slot}:"),
    ) {
        Ok(rows) => rows.into_iter().map(|(_, raw)| raw).collect::<Vec<_>>(),
        Err(e) => {
            // 扫描失败宁可误判“两层都有内容”（多养一个空窗，前端 hydrate 后
            // 自愈），不能反向误销毁用户正在用的桌面层窗口。
            log::warn!("read_layer_content: layout prefix scan failed for slot {slot}: {e}");
            return LayerContentFlags::both_present();
        }
    };

    crate::monitor_plan::content_flags_from_shapes(dock.as_deref(), shelf.as_deref(), &layouts)
}

pub fn widget_window_slot(label: &str) -> Option<usize> {
    label
        .strip_prefix("widget-top-")
        .or_else(|| label.strip_prefix("widget-"))?
        .parse()
        .ok()
}

/// 采集一轮对账所需的全部事实，然后交给纯函数规划。
///
/// **不得在主线程调用**：枚举显示器 + 读写 SQLite（槽位表 / 三种内容镜像）。
/// 组合规则一行都不在函数里——`LayerPlan` 由 `monitor_plan::plan_widget_layers`
/// 从 `topology + content` 推出来，这里只负责把「live 句柄 + 库里的行」翻译成
/// 那两样纯数据。这样 apply 侧就只剩窗口动作，swap / primary-bottom /
/// dock-present 之类的规则也能在普通单测里覆盖。
fn plan_widget_layers(app: &tauri::AppHandle) -> LayerPlan {
    let monitors = app.available_monitors().unwrap_or_default();
    let slotted = resolve_monitor_slots(app, &monitors);
    // 拓扑快照：槽位分配（已持久化）在这一步定死，后面不再碰 Monitor 句柄。
    let topology: Vec<SlotTopology> = slotted
        .iter()
        .map(|(slot, m)| SlotTopology {
            slot: *slot,
            monitor: MonitorSnapshot::from_monitor(m),
        })
        .collect();
    let mut content: HashMap<usize, LayerContentFlags> = HashMap::with_capacity(topology.len());
    for slot in topology.iter().map(|t| t.slot) {
        content.insert(slot, read_layer_content(app, slot));
    }
    monitor_plan::plan_widget_layers(&topology, &content)
}

/// 现存的 `widget-*` label 里哪些应当销毁：其稳定槽位已不在本轮拓扑中
/// （纯函数，单测覆盖——RW-04 的核心判定，拔屏残留与空屏僵尸窗都靠它收口）。
fn labels_outside_topology(existing: &[String], planned_slots: &[usize]) -> Vec<String> {
    existing
        .iter()
        .filter(|label| match widget_window_slot(label) {
            Some(slot) => !planned_slots.contains(&slot),
            // 前缀已由调用方筛过；解析不出的 label 不在这里销毁（交给计划条目
            // 的 wanted 判定，避免误杀）。
            None => false,
        })
        .cloned()
        .collect()
}

/// 执行一轮窗口对账（必须在主线程调用：建窗/销窗/落几何）。
///
/// RW-04：本函数是**幂等**的收尾器，按计划做四件事：
///
/// 1. 销毁不在本轮拓扑里的 `widget-*`（[`labels_outside_topology`]）；
/// 2. 有计划且缺失 → 建（应用前复核该屏仍在，防拔屏交错建僵尸窗）；
/// 3. 有计划但 `wanted == false` → 销；
/// 4. 有计划且存在 → 按槽位把物理几何落正（改分辨率 / 挪屏后纠偏），并只
///    show 本来就可见的窗口（B4：用户关掉的层不被热插拔复活）。
///
/// 热插拔同步（`sync_widget_windows`）与异步 pending 重跑共用本实现体，
/// 因此 pending 重跑同样会销毁僵尸窗、纠正几何。
fn apply_widget_layer_plan(app: &tauri::AppHandle, plan: &LayerPlan) {
    /* RW-04 的安全阀：拓扑枚举为空几乎只可能是驱动/会话切换时的瞬时失败
    （Windows 始终至少有一块虚拟屏）。此时按「槽位集合为空」执行会把所有
    widget 窗都判成僵尸窗销毁——整层闪没，等下一次事件再重建。宁可本轮不动：
    下一次拓扑事件 / 30s 兜底轮询会重算。 */
    if plan.slots.is_empty() {
        log::warn!("widget reconcile: monitor enumeration empty — keeping existing widget windows");
        crate::widget::refresh_geometry_all(app);
        crate::windows::emit_primary_widget_changed(app);
        return;
    }
    /* R10-P3：plan 在阻塞池算完后拓扑可能已变（拔屏与轮次交错）——应用前按
    当前 available_monitors() 复核该槽位的屏仍存在，过期项跳过，否则会给
    已拔的显示器重建僵尸窗（下次拓扑变化/前端落盘前不消失）。 */
    let live: Vec<(Option<String>, i32, i32, u32, u32)> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let p = m.position();
            let s = m.size();
            (m.name().cloned(), p.x, p.y, s.width, s.height)
        })
        .collect();
    let mut changed = Vec::new();

    // 1) 僵尸窗收尾：现存窗口的槽位已不在本轮拓扑里 → 销毁。这一步此前只在
    //    同步路径做过，异步 pending 重跑会漏（RW-04）。
    let existing_labels: Vec<String> = app
        .webview_windows()
        .into_keys()
        .filter(|label| label.starts_with("widget-"))
        .collect();
    for label in labels_outside_topology(&existing_labels, &plan.slots) {
        if let Some(w) = app.get_webview_window(&label) {
            log::info!("destroying widget window '{label}' (slot no longer in topology)");
            let _ = w.destroy();
            changed.push(format!("-{label}"));
        }
    }

    for item in &plan.items {
        let label = if item.top {
            format!("widget-top-{}", item.slot)
        } else {
            format!("widget-{}", item.slot)
        };
        let window = app.get_webview_window(&label);
        if item.wanted && window.is_none() {
            let mon = &item.monitor;
            // P3-04：size 也要比。plan→apply 之间用户改了分辨率时几何已变，
            // 按旧几何建的窗会露出条带（下半截点不到）；size 不一致就跳过，
            // 交给下一轮用新拓扑重算（30s 兜底轮询 / 系统事件都会再来）。
            let still_connected = live.iter().any(|(name, x, y, w, h)| {
                *x == mon.x
                    && *y == mon.y
                    && *w == mon.width
                    && *h == mon.height
                    && (mon.name.is_none() || *name == mon.name)
            });
            if !still_connected {
                log::debug!("widget window {label}: monitor unplugged since plan — skip create");
                continue;
            }
            match create_widget_layer_window(app, item.slot, mon, item.top) {
                Ok(_) => changed.push(format!("+{label}")),
                Err(e) => log::warn!("widget window {label} failed to create: {e}"),
            }
        } else if !item.wanted {
            if let Some(w) = window {
                let _ = w.destroy();
                changed.push(format!("-{label}"));
            }
        } else if let Some(w) = window {
            // 4) 已存在且仍需要：按槽位落几何（幂等——只在真的不一致时才写，
            //    避免每轮对账都触发一次 Moved/Resized 风暴）。
            //    Q-7 口径：显示器 position/size 本就是物理像素，直接落物理几何
            //    就不存在「按哪块屏的 scale 回乘」的问题。
            let want_pos = tauri::PhysicalPosition::new(item.monitor.x, item.monitor.y);
            if w.outer_position().map(|p| p != want_pos).unwrap_or(true) {
                let _ = w.set_position(want_pos);
            }
            let want_size = tauri::PhysicalSize::new(item.monitor.width, item.monitor.height);
            if w.outer_size().map(|s| s != want_size).unwrap_or(true) {
                let _ = w.set_size(want_size);
            }
            // B4：只 show 本来就可见的窗口。用户「关闭」桌面层 = 隐藏
            //（CloseRequested → hide），任何其它屏的热插拔/改分辨率不该
            // 把它强制复活；几何照常同步（隐藏窗参与重定位，恢复时就在
            // 新位置）。查询失败时保守沿旧行为（show）。
            if w.is_visible().unwrap_or(true) {
                let _ = w.show();
            }
        }
    }
    if !changed.is_empty() {
        log::info!("widget windows reconciled: {}", changed.join(" "));
    }
    // P2：建/销后重采几何——销毁走 Destroyed 事件有刷新，但新建/重显不一定
    // 伴随窗口事件（show 不发 Moved/Resized），显式收尾兜住命中缓存。
    crate::widget::refresh_geometry_all(app);
    // 窗口集变了主屏职责可能易主（销毁掉最小槽位窗时），通知幸存窗刷新
    // primary 缓存（见 windows::EVENT_PRIMARY_CHANGED）。
    crate::windows::emit_primary_widget_changed(app);
}

/// 启动 / 热插拔路径专用：调用点本身就在主线程（setup 在建消息循环前、
/// 托盘回调在主线程）且每轮只跑一次，直接同步规划 + 执行。
pub fn reconcile_widget_windows_blocking(app: &tauri::AppHandle) {
    let plan = plan_widget_layers(app);
    apply_widget_layer_plan(app, &plan);
}

/// 请求一轮窗口对账：**规划在阻塞线程池、建/销窗在主线程**。合并并发请求
/// （一轮在跑时新请求只置 pending，跑完再补一轮），避免连续落盘把「读库 +
/// 建窗」堆成一串任务压在窗口线程上。
///
/// 这是替代「同步命令 + 内联 run_on_main_thread」的关键：同步命令本身就跑在
/// 主线程，`run_on_main_thread` 会**内联**执行——即 plan 里的 DB 扫描与
/// WebView2 建窗全部发生在调用方 WebView 的 IPC 消息回调里，主线程被整段
/// 堵死（用户报的「经常无响应」）。改由异步线程派发后，主线程只在自己的
/// 事件循环里执行建销窗，不再嵌在 WebView2 回调内部。
pub fn request_widget_window_reconcile(app: &tauri::AppHandle) {
    if RECONCILE_RUNNING.swap(true, Ordering::SeqCst) {
        RECONCILE_PENDING.store(true, Ordering::SeqCst);
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // 守卫负责复位标志与补跑：panic / 提前 return 都不能让
        // RECONCILE_RUNNING 卡在 true——那会让对账**永久失效**（窗口再也不建，
        // 正是用户看到的「组件消失」）。
        let _guard = ReconcileGuard(app.clone());
        loop {
            RECONCILE_PENDING.store(false, Ordering::SeqCst);
            let plan_app = app.clone();
            let planned =
                tauri::async_runtime::spawn_blocking(move || plan_widget_layers(&plan_app)).await;
            let plan = match planned {
                Ok(plan) => plan,
                Err(e) => {
                    // 规划线程 panic（DB 扫描 / FFI 枚举）：本轮什么都不做。
                    // 绝不能拿「空计划」去 apply——空计划的槽位集合为空，执行
                    // 侧会把所有 widget 窗都判成僵尸窗销毁（RW-04 语义下）。
                    log::error!("widget window reconcile planning failed: {e}");
                    break;
                }
            };
            let apply_app = app.clone();
            let _ = app.run_on_main_thread(move || apply_widget_layer_plan(&apply_app, &plan));
            if !RECONCILE_PENDING.load(Ordering::SeqCst) {
                break;
            }
        }
    });
}

/// 对账任务的作用域守卫：退出作用域（含 panic 展开）时释放 running 标志，
/// 并按需补跑一轮挂起的请求。
struct ReconcileGuard(tauri::AppHandle);

impl Drop for ReconcileGuard {
    fn drop(&mut self) {
        RECONCILE_RUNNING.store(false, Ordering::SeqCst);
        // 收尾竞态：清标志前后脚到达的请求归属下一轮，不能丢。
        if RECONCILE_PENDING.swap(false, Ordering::SeqCst) {
            request_widget_window_reconcile(&self.0);
        }
    }
}

/// 前端布局/dock 持久化后的窗口对账入口（P1）：widget-store 每次落盘
/// （镜像写完成后、经内容边沿门控）调用，Rust 按镜像内容建/销副屏窗口。
/// 命令级门控与命令族一致。async：见 [`request_widget_window_reconcile`]。
#[tauri::command]
pub async fn reconcile_widget_windows(
    app: tauri::AppHandle,
    window: tauri::Window,
) -> Result<(), String> {
    crate::require_trusted(&window)?;
    request_widget_window_reconcile(&app);
    Ok(())
}

/// With one widget window per monitor, this brings the widget layer for the
/// given monitor to the foreground (a "show this screen's widgets" action).
/// P2：命令面补 require_trusted 闸门（自定义命令不受 capability 门控，任意
/// webview 都能 invoke——show/set_focus 的窗口编排不该开放给 web-preview
/// 一类低信任窗）；托盘"显示器"菜单在原生侧直接调 [`set_monitor_impl`]
///（天然受信，且没有 Window 形参可验）。
#[tauri::command]
pub fn set_monitor(window: tauri::Window, app: tauri::AppHandle, id: u32) -> Result<(), String> {
    crate::require_trusted(&window)?;
    set_monitor_impl(&app, id)
}

/// set_monitor 的实现体（托盘菜单与命令面共用）。
pub(crate) fn set_monitor_impl(app: &tauri::AppHandle, id: u32) -> Result<(), String> {
    let label = format!("widget-{id}");
    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("显示器 {id} 不存在"))?;
    /* P3-01：这是「显示路径」——必须 bump 显隐代际（RW-02）。否则刚按过隐藏
    热键（淡出线程 240ms 才 hide）时点托盘「显示器 N」，窗口在 200ms 后被
    那条在飞线程再藏一次，表现为「点了没反应」。
    同理必须补发 `layer:fade-in`（P2-01）：窗口隐藏时前端挂了
    `.layer-vanishing`（CSS 常驻 opacity:0），只有 fade-in 回调会摘除——
    漏发就成了「可见、命中生效、但全透明」的窗。 */
    crate::windows::mark_layer_show();
    let _ = window.show();
    let top_label = format!("widget-top-{id}");
    let mut shown: Vec<&str> = vec![label.as_str()];
    match app.get_webview_window(&top_label) {
        Some(top) => {
            let _ = top.show();
            shown.push(top_label.as_str());
        }
        // top 窗缺失（此前对账没建出来 / 被销毁过 / 建窗失败）：只 show 已存在的
        // 窗口会漏掉它，该屏的置顶组件永远回不来。补一次异步对账——规划在阻塞
        // 池、建窗在主线程，本函数（托盘回调 / 命令，都在主线程）立即返回。
        None => request_widget_window_reconcile(app),
    }
    for l in shown {
        let _ = tauri::Emitter::emit_to(app, l, "layer:fade-in", ());
    }
    let _ = window.set_focus();
    // P2：show 后立即重采几何——隐藏窗口不参与命中（widget.rs 的 visible
    // 标记），不重采的话该屏要等 30s 兜底刷新才恢复点击命中。托盘回调在
    // 主线程，直调安全。
    crate::widget::refresh_geometry_all(app);
    Ok(())
}

/// 单块显示器的校准结果（设置页「校准此屏」）。
#[derive(Serialize)]
pub struct MonitorCalibration {
    pub id: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    /// 该校准涉及的层数（0 = 该屏是空屏、按设计没有 widget 窗口）。
    pub layers: u32,
    /// 是否至少有一层被重建。
    pub rebuilt: bool,
    /// R1-03：重建/销毁彻底失败的层 label（此刻该层**没有窗口**）。命令本身
    /// 仍返回 Ok（其余层已重建，用户不该看到整条失败），但调用方据此把提示
    /// 升级为「可重试」——Rust 侧已按 250/750/1500ms 退避重投对账，前端再次
    /// 点「校准此屏」或任意布局落盘（`reconcile_widget_windows`）都是重试入口。
    pub failed_layers: Vec<String>,
    pub warnings: Vec<String>,
}

/// 设置页「校准此屏」：销毁并重建该屏的小组件窗口（隐藏建窗 + 物理落位），
/// 同时清命中态、重采几何。
///
/// 为什么不是只 `set_position/set_size`：反馈里的偏移/边缘点不到，根因是
/// 窗口从创建起 DPI/WebView 视口就没对齐；对已存在的窗口重复设置相同
/// 物理尺寸不一定触发 WM_DPICHANGED，WebView 的 CSS 视口可能仍停在旧比例。
/// 重建是唯一能确定性拿到“新窗口 + 正确 DPI + 新视口”的路径。
///
/// 两段式（销毁 → 短暂等待 → 重建）：避免同 label 在 destroy 尚未从窗口
/// 管理器摘除时立刻 build 失败。等待不在主线程上做。
#[tauri::command]
pub async fn calibrate_monitor(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: u32,
) -> CommandResult<MonitorCalibration> {
    // R1-06：本条会按任意 `id` 反复销毁/重建 widget 窗，不该开放给低信任窗。
    // 此前用 `require_trusted`，而 trusted 名单含 `snip` / `taskbar-net`（两者
    // 各自只持有专属档）；改按能力档声明（与同批 `set_interactive_regions`
    // 同口径）：`Cap::Ui` = settings + widget-* + launcher，排除 snip /
    // taskbar-net。注意自定义命令不受 capability 门控，这里是唯一防线。
    crate::require_cap(&window, crate::Cap::Ui)?;

    // 第一段（主线程）：确认槽位存在、记录现存层的可见性并销毁。
    let (tx, rx) = std::sync::mpsc::channel::<Result<CalibrationDestroyed, String>>();
    let destroy_app = app.clone();
    if let Err(e) = app.run_on_main_thread(move || {
        let _ = tx.send(calibrate_destroy(&destroy_app, id));
    }) {
        // R1-03：投递失败 = 第一段没跑（窗口还在），但仍请求一轮对账让窗口
        // 集合与当前布局对齐；命令照旧返回错误（前端提示不变）。
        request_widget_window_reconcile(&app);
        return Err(format!("校准调度失败：{e}").into());
    }
    // 第四轮候选 09：等主线程段回包的阻塞收包改走 [`blocking_msg`]；
    // 超时文案保持在闭包里（业务判定，不是 JoinError）。
    let destroyed_result = blocking_msg(move || {
        rx.recv_timeout(Duration::from_secs(10))
            .map_err(|_| "校准超时：窗口线程未响应".to_string())
    })
    .await?;
    let destroyed = match destroyed_result {
        Ok(d) => d,
        Err(e) => {
            // R1-03：第一段是否已执行不确定（可能已 destroy 完就卡住），
            // 兜底请求对账——否则这一段空窗期没人补建。
            request_widget_window_reconcile(&app);
            return Err(e.into());
        }
    };

    if destroyed.layers.is_empty() {
        return Ok(MonitorCalibration {
            id,
            name: destroyed.name,
            width: destroyed.width,
            height: destroyed.height,
            scale: destroyed.scale,
            layers: 0,
            rebuilt: false,
            failed_layers: Vec::new(),
            warnings: vec!["该屏暂无小组件窗口（空屏不建窗）".into()],
        });
    }
    // R1-03：第一段里销毁失败的层仍占着 label（窗口还在），重建必然同样失败，
    // calibrate_rebuild 会把这些层跳过并把告警并进最终结果（见 `destroyed.
    // warnings` 的消费点）。

    // 让窗口管理器完成 destroy 摘除，再回主线程重建。150ms 足够且不阻塞
    // IPC/主线程；等待在阻塞池里做（第四轮候选 09：统一走 [`blocking_msg`]）。
    if let Err(e) = blocking_msg(|| {
        std::thread::sleep(Duration::from_millis(150));
        Ok::<_, String>(())
    })
    .await
    {
        // R1-03：此刻窗口已销毁、重建段还没投递——同一兜底：请求对账。
        request_widget_window_reconcile(&app);
        return Err(e);
    }

    let (tx2, rx2) = std::sync::mpsc::channel::<Result<MonitorCalibration, String>>();
    let rebuild_app = app.clone();
    if let Err(e) = app.run_on_main_thread(move || {
        let _ = tx2.send(calibrate_rebuild(&rebuild_app, id, destroyed));
    }) {
        // R1-03：窗口已销毁而重建段根本没跑——必须请求对账，否则该屏的
        // widget 层要一直等到下一次布局落盘/热插拔才回来。
        request_widget_window_reconcile(&app);
        return Err(format!("校准重建调度失败：{e}").into());
    }
    // 第四轮候选 09：同第一段，收包改走 [`blocking_msg`]（后面还有代码，
    // 故 `.await?` 只解掉 JoinError 面）。
    let rebuilt = blocking_msg(move || {
        rx2.recv_timeout(Duration::from_secs(15))
            .map_err(|_| "校准超时：窗口重建未响应".to_string())
    })
    .await?;
    if rebuilt.is_err() {
        // R1-03：重建超时/失败后同样补一次对账（窗口已销毁、无窗口可显示）。
        request_widget_window_reconcile(&app);
    }
    rebuilt.map_err(Into::into)
}

/// 第一段结果：显示器身份 + 每层的销毁记账（跨线程只传纯数据，不传
/// Monitor / 窗口句柄）。
struct CalibrationDestroyed {
    name: String,
    width: u32,
    height: u32,
    scale: f64,
    layers: Vec<CalibrationLayer>,
    /// 第一段自身产生的告警（销毁失败等），并进最终结果。
    warnings: Vec<String>,
}

/// R1-03：单层销毁记账。`destroyed == false` 表示 `destroy()` 返回 Err、窗口
/// 可能仍然存在——该层不参与重建（同 label 建窗必失败），重建段保持原状。
struct CalibrationLayer {
    on_top: bool,
    was_visible: bool,
    destroyed: bool,
}

/// 第一段（必须在主线程）：销毁现存层。返回空 layers = 该屏没有窗口。
fn calibrate_destroy(app: &tauri::AppHandle, id: u32) -> Result<CalibrationDestroyed, String> {
    let monitors = app
        .available_monitors()
        .map_err(|e| format!("无法枚举显示器：{e}"))?;
    let slotted = resolve_monitor_slots(app, &monitors);
    let (_, m) = slotted
        .iter()
        .find(|(slot, _)| *slot as u32 == id)
        .ok_or_else(|| format!("显示器 {id} 不存在"))?;
    let size = m.size();
    let name = m
        .name()
        .cloned()
        .unwrap_or_else(|| format!("显示器 {}", id + 1));
    let scale = m.scale_factor().max(1.0);

    let mut layers = Vec::new();
    let mut warnings = Vec::new();
    for on_top in [false, true] {
        let label = calibration_label(id, on_top);
        let Some(w) = app.get_webview_window(&label) else {
            continue;
        };
        let was_visible = w.is_visible().unwrap_or(true);
        let destroyed = match w.destroy() {
            Ok(()) => true,
            Err(e) => {
                // R1-03：销毁失败此前只记日志，随后重建段用同一 label 建窗必然
                // 失败 → 「销毁失败 + 重建失败」双重告警，却没有一句说明该层
                // 窗口其实还在原处。现在记账并透出，重建段跳过该层。
                log::warn!("calibrate {label}: destroy failed: {e}");
                warnings.push(format!("{label}: 销毁失败（{e}），已保留原窗口"));
                false
            }
        };
        crate::widget::reset_interaction_memory(&label);
        layers.push(CalibrationLayer {
            on_top,
            was_visible,
            destroyed,
        });
    }
    // 销毁后立刻重采一次，避免旧窗口几何残留在命中缓存里（Destroyed 事件
    // 也会重采；这里显式收尾，重建前的这段空窗期不产生幽灵命中）。
    crate::widget::refresh_geometry_all(app);

    Ok(CalibrationDestroyed {
        name,
        width: size.width,
        height: size.height,
        scale,
        layers,
        warnings,
    })
}

/// 第二段（必须在主线程）：按当前拓扑重新建窗并恢复原可见性。
fn calibrate_rebuild(
    app: &tauri::AppHandle,
    id: u32,
    destroyed: CalibrationDestroyed,
) -> Result<MonitorCalibration, String> {
    let monitors = app
        .available_monitors()
        .map_err(|e| format!("无法枚举显示器：{e}"))?;
    let slotted = resolve_monitor_slots(app, &monitors);
    let Some((_, m)) = slotted.iter().find(|(slot, _)| *slot as u32 == id) else {
        // R1-03：窗口已在第一段销毁、而该屏此刻不在拓扑里 —— 请求一轮对账
        // 让后续布局落盘（或热插拔）能补建，而不是停在「窗口已销毁」的状态。
        request_widget_window_reconcile(app);
        // 拔屏抖动（拔出又插回）是这条分支的常见成因，按退避再重投几轮。
        schedule_reconcile_retry(app);
        return Ok(MonitorCalibration {
            id,
            name: destroyed.name,
            width: destroyed.width,
            height: destroyed.height,
            scale: destroyed.scale,
            layers: destroyed.layers.len() as u32,
            rebuilt: false,
            // 这些层的窗口此刻确实不存在，调用方据此提供「重试」入口。
            failed_layers: destroyed
                .layers
                .iter()
                .filter(|l| l.destroyed)
                .map(|l| calibration_label(id, l.on_top))
                .collect(),
            warnings: vec!["校准期间该显示器已断开；未重建窗口".into()],
        });
    };

    let mut warnings = destroyed.warnings;
    let mut failed_layers: Vec<String> = Vec::new();
    let mut rebuilt = false;
    let mut any_visible = false;
    // 校准重建同样把该屏折成快照再建窗：建窗只有一种输入形状（快照），
    // 避免「句柄版 / 快照版」两条路径几何口径漂移。
    let snapshot = MonitorSnapshot::from_monitor(m);
    for layer in &destroyed.layers {
        any_visible |= layer.was_visible;
        let label = calibration_label(id, layer.on_top);
        if !layer.destroyed {
            // 第一段销毁失败：窗口还在原处（可见性也未变），不能对同 label
            // 再建窗。告警已由第一段带出，这里不再重复。
            if !layer.was_visible {
                // 隐藏态时补发隐藏信号（R1-05 同源）：Win32 hide 不同步
                // WebView2 visibilityState，漏发就等于「看不见却仍在产帧」。
                let _ = app.emit_to(label.as_str(), "layer:fade-out", ());
            }
            continue;
        }
        match create_widget_layer_window(app, id as usize, &snapshot, layer.on_top) {
            Ok(w) => {
                rebuilt = true;
                // 恢复原可见性：用户关掉的层不能被“校准”复活。
                if layer.was_visible {
                    let _ = w.show();
                } else {
                    let _ = w.hide();
                    // R1-05：建窗时层可见、重建后按原状态藏起——补发隐藏信号。
                    let _ = app.emit_to(&label, "layer:fade-out", ());
                }
                crate::widget::reset_interaction_memory(&label);
                let _ = app.emit_to(&label, "widget:calibrate", ());
            }
            Err(e) => {
                // R1-03：建窗失败（WebView2 建窗出错 / 同 label 尚未从管理器
                // 摘除）意味着这一层**已经没有窗口**，而命令仍返回 Ok。把它
                // 列进 failed_layers（可见状态透出）+ 立刻请求一轮对账 + 退避
                // 重投（单次对账可能正撞上同 label 未摘除的窗口期）。
                warnings.push(format!("{label}: 重建失败：{e}"));
                failed_layers.push(label);
                request_widget_window_reconcile(app);
            }
        }
    }
    if !failed_layers.is_empty() {
        schedule_reconcile_retry(app);
        log::warn!(
            "monitor {id} calibration: {} layer(s) failed to rebuild, retry scheduled",
            failed_layers.len()
        );
    }
    if any_visible {
        // 与显示路径同口径：bump 代际，避免 240ms 前在飞的 hide 把新窗再藏掉。
        crate::windows::mark_layer_show();
    }
    crate::widget::refresh_geometry_all(app);

    let size = m.size();
    log::info!(
        "monitor {id} calibration: rebuilt={rebuilt} layers={} warnings={}",
        destroyed.layers.len(),
        warnings.len()
    );
    Ok(MonitorCalibration {
        id,
        name: destroyed.name,
        width: size.width,
        height: size.height,
        scale: m.scale_factor().max(1.0),
        layers: destroyed.layers.len() as u32,
        rebuilt,
        failed_layers,
        warnings,
    })
}

/// 层 label 的唯一构造点（校准两段共用，避免 top/bottom 前缀写歪）。
fn calibration_label(id: u32, on_top: bool) -> String {
    if on_top {
        format!("widget-top-{id}")
    } else {
        format!("widget-{id}")
    }
}

/// R1-03：建窗/销毁失败后的**自动重试入口**（一次性，合并并发请求）。
///
/// 单次对账常撞上「同 label 还没从窗口管理器摘除」的窗口期，立刻重跑会以
/// 同样的错误失败，所以按 250/750/1500ms 退避重投三轮；三轮都失败就放弃，
/// 留给下一次布局落盘 / 拓扑事件，或用户再点一次「校准此屏」（该命令本身
/// 也是重试入口）。`RECONCILE_RETRY_SCHEDULED` 保证任一时刻只有一条重试线程。
fn schedule_reconcile_retry(app: &tauri::AppHandle) {
    if RECONCILE_RETRY_SCHEDULED.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("widget-reconcile-retry".into())
        .spawn(move || {
            for wait_ms in [250u64, 750, 1500] {
                std::thread::sleep(Duration::from_millis(wait_ms));
                request_widget_window_reconcile(&app);
            }
            RECONCILE_RETRY_SCHEDULED.store(false, Ordering::SeqCst);
        });
    if spawned.is_err() {
        // 线程起不来（极端资源紧张）不能留下「永远在重试」的假象。
        RECONCILE_RETRY_SCHEDULED.store(false, Ordering::SeqCst);
    }
}

/// 建一层的 widget 窗口。几何取 `MonitorSnapshot` 而不是 live 句柄：planning
/// 阶段已经把「这块屏在哪、多大、什么缩放」定成事实快照，建窗只消费它——
/// 这样建窗时序与迁移前完全一致（同一轮 plan 的 scale/rect，不会因为 apply
/// 前的一次 DPI 抖动改口径），也让 apply 无需为几何再接触 `Monitor`。
fn create_widget_layer_window(
    app: &tauri::AppHandle,
    slot: usize,
    m: &MonitorSnapshot,
    on_top: bool,
) -> Result<tauri::WebviewWindow, tauri::Error> {
    let label = if on_top {
        format!("widget-top-{slot}")
    } else {
        format!("widget-{slot}")
    };
    // 快照里的 position/size 是 PHYSICAL 像素，但 `WebviewWindowBuilder::position()`/
    // `inner_size()` 取 LOGICAL 像素。Failing to divide by the scale factor made
    // each widget window scale-factor× too large and offset on non-100% DPI monitors.
    let sf = m.scale.max(1.0);
    let pos = tauri::PhysicalPosition::new(m.x, m.y);
    let size = tauri::PhysicalSize::new(m.width, m.height);
    // 层级由窗口角色固定决定，不再继承旧的整层置顶偏好。

    let mut builder = WebviewWindowBuilder::new(
        app,
        &label,
        WebviewUrl::App(
            format!(
                "index.html#screen={slot}&layer={}",
                if on_top { "top" } else { "bottom" }
            )
            .into(),
        ),
    )
    .title("Vela Widgets")
    // P1-3：widget-* 是最高价值的受信 label，导航守卫必须在这里就挂上。
    .harden()
    // Q-7（第四轮审查修复）：builder 的 position/inner_size 是逻辑单位，tao
    // 创建期按【主屏】scale 回乘物理坐标——混合 DPI（主屏 100% + 副屏 150%）
    // 下「除以目标屏 scale」的坐标会被主屏 scale 错误换算，副屏 widget 窗出
    // 生即错位错尺寸（≈1.5×，同 DPI 双屏两套 scale 相等故历轮未暴露）。对齐
    // snip.rs / windows.rs（quick-note）已两次验证的范式：builder 只给中立
    // 位置，建窗后（visible(false) 期间）用【物理】坐标精确落位（见 build 之
    // 后的 set_position/set_size）。单屏与同 DPI 下物理落位结果与旧逻辑的
    // 回乘结果完全一致，行为不变。
    .inner_size(size.width as f64 / sf, size.height as f64 / sf)
    .position(0.0, 0.0)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .skip_taskbar(true)
    .resizable(false)
    .maximizable(false)
    // 去掉 WS_MINIMIZEBOX：Win+D 与任务栏「显示桌面」按可最小化窗口筛选，
    // 小组件层要留在桌面上，不能进图标态（tao 的 skip_taskbar 只删任务栏
    // 按钮，不加 WS_EX_TOOLWINDOW，挡不住最小化）。
    .minimizable(false)
    .focused(false)
    // Q-7（续）：先隐藏创建，物理落位后再 show——窗口从不以错误几何可见，
    // 正常路径下用户不会看到「先出现在 (0,0) 再跳位」；三条建窗链（启动
    // reconcile / 热插拔 sync / 前端落盘 reconcile）的最终可见性语义与修
    // 复前一致（建成即显示）。
    .visible(false);
    // 拖放目标补注册：页面 load 完成后 WebView2 深层窗口树（真正的 OLE
    // 拖拽命中窗口）已就绪，此时把 wry 注册在宿主窗口上的 IDropTarget 补
    // 挂到全部后代——根因与机制见 dragdrop_patch 模块注释。60s 周期兜底
    // 在 lib.rs setup 处挂。
    builder = builder.on_page_load(move |w, payload| {
        if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
            crate::dragdrop_patch::ensure_widget_drop_targets(w.app_handle());
            /* R1-05：隐藏态建出来的窗从未 show 过，**收不到** `layer:fade-out`
            ——`windows.rs` 的隐藏编排只遍历「当时已存在」的窗口。而 Win32 的
            hide 不会同步 WebView2 的 `visibilityState`，前端 `layerHidden` 初值
            又是 false：这扇看不见的窗会一直跑 rAF / useNow 节拍 / 5s 命中重采。
            页面 load 完成后按期望位补发一次隐藏信号。 */
            if !crate::windows::layer_want_visible() {
                let _ = tauri::Emitter::emit_to(w.app_handle(), w.label(), "layer:fade-out", ());
            }
        }
    });
    // 底层不用 tao 的 always_on_bottom：它的实现是在 WM_WINDOWPOSCHANGING 里
    // 无条件把 hwndInsertAfter 写成 HWND_BOTTOM（绝对最底，与 Progman 抢同一个
    // 槽位），桌面被 shell 提起一次就永久沉到桌面之下——点「显示桌面」后整层
    // 被盖住。改由 desktop_anchor 锚定到 Progman 正上方（相对锚点，桌面浮则
    // 窗口跟随），既不被桌面压住，也不会跑到普通窗口上面去。
    if on_top {
        builder = builder.always_on_top(true);
    }
    let win = builder.build()?;
    let _ = win.set_ignore_cursor_events(true);
    // RW-03：建窗即清掉该 label 的命中态记忆（PREV_INTERACTIVE / LAST_MOVE）。
    // 热插拔/空屏对账重建会复用同一个 label，旧窗留下的「上拍是交互态」让
    // 新窗（此处刚置为穿透）在光标正停交互区时永远等不到那一次 `false`
    // 下发——该屏组件点不动，必须把鼠标移出再移回。清理后首拍必然重发。
    crate::widget::reset_interaction_memory(&label);
    // Q-7（第四轮审查修复）：物理精确落位——`Monitor::position()`/`size()` 本
    // 就是物理像素，直接落到窗口，不经过任何按屏换算（换算基准的坑见上方
    // builder 注释）。落位与显示之间的顺序保证：set_position/set_size 在
    // visible(false) 期间同步完成，show() 之后的首帧几何已正确。
    let _ = win.set_position(tauri::PhysicalPosition::new(pos.x, pos.y));
    let _ = win.set_size(tauri::PhysicalSize::new(size.width, size.height));
    // 建窗即锚定：此刻窗口还是 visible(false)，锚定过程不可见，show 出来的
    // 首帧就已经在桌面正上方。top 层 Z 序由 always_on_top 管（topmost band，
    // 桌面本来就压不住），但仍要装 subclass 拦最小化。
    let anchor_mode = if on_top {
        crate::desktop_anchor::AnchorMode::TopmostOnly
    } else {
        crate::desktop_anchor::AnchorMode::Desktop
    };
    crate::desktop_anchor::install(&win, anchor_mode);
    /* Wallpaper Engine 兼容：全屏透明层会被「其他应用全屏时暂停」误判，
    WS_EX_TOOLWINDOW 让壁纸引擎把它当工具窗口而不是全屏应用。放在
    set_ignore_cursor_events / install 之后：前者会整包重写扩展样式，
    后者装好的 WM_STYLECHANGED 子类负责在后续每次样式变更时补回该位。
    show 之前落定，首帧就带标记。 */
    crate::wallpaper_compat::mark_tool_window(&win);
    // [ANTICAPTURE]：开关开启时新窗口出生即带防截屏属性（窗口 affinity 随
    // HWND 存续，几何重放 / show 不影响，无需在 sync 路径重复应用）。
    // Q-7（续）：affinity 在 show 之前应用——比旧 visible(true) 路径更严，
    // 窗口从不以「无防截屏属性」的状态可见。
    crate::anticapture::apply_if_enabled(&win);
    // Q-7（续）：visible(false) 创建的对偶收尾——物理落位完成后恢复原「建
    // 窗即显示」语义（focused(false) 的 WS_EX_NOACTIVATE 随 HWND 存续，
    // show 不激活窗口，与旧行为一致）。
    //
    // P2-15：可见性看**层期望位**（`LAYER_WANT_VISIBLE` 只读查询），不看任何
    // 窗口的瞬时可见性——旧条件 `!on_top || widget_layer_visible(app)` 对底层
    // （on_top == false）恒真：用户隐藏小组件层后插屏 / 重接，新窗直接出现在
    // 桌面上，`toggle_widget_layer` 的 any_visible 判定随即翻成「可见」，再按
    // 热键方向相反（要按两次）。期望位由显示/隐藏编排统一维护（见
    // [`crate::windows::mark_layer_show`] / [`crate::windows::mark_layer_hide`]），
    // 用户藏掉的层因此不会被热插拔复活；等下一次显示层时新窗一并显示。
    if crate::windows::layer_want_visible() {
        let _ = win.show();
        // show 之后补一次：`WS_VISIBLE` 首次生效可能不经过
        // WM_WINDOWPOSCHANGING，首帧会短暂落在普通 band 顶部。
        crate::desktop_anchor::resnap(&win, anchor_mode);
    } else {
        /* R1-05 的竞态兜底：`on_page_load` 里的补发可能早于前端 listen 注册
        （`installLayerFade` 走动态 import）。这里再延迟重发一次——仍处于
        「期望隐藏 + 窗口不可见」才发（幂等：前端只会重挂 `.layer-vanishing`
        并 `setLayerHidden(true)`）。前端另有 `get_widget_state().layer_want_visible`
        开机态查询作为第三条兜底（见 `WidgetState` 注释）。 */
        let retry = win.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(1200));
            if crate::windows::layer_want_visible() || retry.is_visible().unwrap_or(false) {
                return;
            }
            let _ =
                tauri::Emitter::emit_to(retry.app_handle(), retry.label(), "layer:fade-out", ());
        });
    }
    // The widget layer must never close: hiding it on close keeps the desktop
    // widgets available and the app resident in the tray.
    let close_handler_win = win.clone();
    // R5：窗口移动/缩放（拓扑重排、DPI 变化）即时刷新几何缓存——事件在
    // 主线程回调里直接采集（同线程无跨线程 IPC），取代 1.5s 轮询的常态开销。
    let geometry_win = win.clone();
    win.clone().on_window_event(move |event| {
        match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = close_handler_win.hide();
                /* P2-15：单窗 Alt+F4 / 前端 close 也是「用户隐藏」，必须与托盘
                隐藏同一入口记期望位——此前只 hide 不记账，热插拔 / 空屏对账
                新建的窗会按「层可见」把用户刚关掉的屏重新点亮。 */
                crate::windows::mark_layer_hide();
                /* P2-02：面板正开着时按 Alt+F4 / 前端主动 close → 窗口只是
                hide，`command-palette:closed` 永远不会来。此前这里不释放
                编排，主窗停在 topmost 且脱离桌面锚定，要等下一次隐藏层或
                120s 后再呼出面板才撤销（用户看到「窗口一直盖着别的应用」）。
                与 Destroyed 分支同口径：只有所有者窗才释放。 */
                crate::windows::release_palette_window_if_owner(
                    close_handler_win.app_handle(),
                    close_handler_win.label(),
                );
                // 隐藏不影响几何，但销毁（拔屏）需要清缓存——Destroyed 覆盖。
                // P2：隐藏即刻重采——隐藏窗口不参与命中（widget.rs 的 visible
                // 标记），显式翻状态不等 30s 兜底。
                crate::widget::refresh_geometry_all(close_handler_win.app_handle());
            }
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                crate::widget::refresh_geometry_now(&geometry_win);
            }
            /* 纯 DPI 变化（Windows 缩放档位切换）不一定发 Moved/Resized：
            窗口物理 rect 没变，只有 scale 变。漏掉会让命中缓存的 scale
            停在旧值，直到 30s 兜底——期间边缘点不到。这里显式重采。 */
            tauri::WindowEvent::ScaleFactorChanged { .. } => {
                crate::widget::refresh_geometry_now(&geometry_win);
                // 让前端重报实际 CSS 视口（innerWidth 随 DPI 变化），
                // 命中换算立即切到新比例，不必等下一轮 DOM 变化。
                let _ = geometry_win.emit("widget:calibrate", ());
            }
            tauri::WindowEvent::Destroyed => {
                crate::widget::refresh_geometry_now(&geometry_win);
            }
            _ => {}
        }
    });
    Ok(win)
}

/// 单块显示器的拓扑签名：(物理名, x, y, w, h, scale×1000)。
type MonitorSig = (String, i32, i32, u32, u32, u32);

/// 两轮签名之间的变化类型（R1-04）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TopologyDelta {
    /// 无变化。
    Unchanged,
    /// **只有** DPI 缩放变了：物理 rect 与屏集合都没动（拖缩放滑杆 / RDP
    /// 会话切换 / 唤醒后系统偶尔重报）。
    DpiOnly,
    /// 屏增删 / 挪位 / 改分辨率：必须跑一轮完整对账（建销窗 + 落几何）。
    Layout,
}

/// R1-04 的纯判定（单测覆盖）：把「纯 DPI」摘出来，别再让它走全量对账。
///
/// 为什么重要：全量对账的规划段 `plan_widget_layers` 自带「不得在主线程调用」
/// 约定（要读 SQLite 槽位表 + 逐屏扫布局镜像）。此前签名把 scale 纳进来后，
/// 拖一次缩放滑杆就会在**主线程**内联跑这套扫描 —— 库被备份/导入长事务持锁
/// 时整层窗口冻结。纯 DPI 变化不需要建销窗，只要重采几何 + 让前端重报视口
/// （与窗口 `ScaleFactorChanged` 分支同口径）。
fn classify_topology_change(prev: &[MonitorSig], next: &[MonitorSig]) -> TopologyDelta {
    if prev == next {
        return TopologyDelta::Unchanged;
    }
    // 签名在两侧都已按物理名排序，等长逐位比对即可判定「只差 scale」。
    let same_geometry = prev.len() == next.len()
        && prev
            .iter()
            .zip(next.iter())
            .all(|(a, b)| a.0 == b.0 && a.1 == b.1 && a.2 == b.2 && a.3 == b.3 && a.4 == b.4);
    if same_geometry {
        TopologyDelta::DpiOnly
    } else {
        TopologyDelta::Layout
    }
}

/// Geometry + identity signature for topology change detection. Sorted by
/// physical name so a pure REORDER of the enumeration does not trigger churn —
/// slot mapping already keeps windows on their physical displays; only
/// arrival/removal/move/resolution changes need a resync.
fn monitor_signature(monitors: &[Monitor]) -> Vec<MonitorSig> {
    let mut sig: Vec<_> = monitors
        .iter()
        .map(|m| {
            let p = m.position();
            let s = m.size();
            // 纯缩放变化（物理 rect 不变）也必须触发对账：窗口 DPI / WebView
            // 视口随之变化，命中缓存与几何都要重采。千分位取整避免 f64 比较。
            let scale_milli = (m.scale_factor().max(0.0) * 1000.0).round() as u32;
            (
                m.name().cloned().unwrap_or_default(),
                p.x,
                p.y,
                s.width,
                s.height,
                scale_milli,
            )
        })
        .collect();
    sig.sort();
    sig
}

/// Brings the set of `widget-<slot>` windows in line with the currently connected
/// monitors: creates windows for new displays, destroys windows for removed
/// displays, and repositions/resizes windows whose monitor moved or changed
/// resolution. Slots come from the persisted physical-name mapping, so each
/// window always tracks the same PHYSICAL display.
///
/// R1-04：本函数此前在调用线程（热插拔 watcher 内是**主线程**）内联跑
/// `plan_widget_layers`，与该函数「不得在主线程调用」的约定直接矛盾：库被
/// 备份/导入持写锁、或布局镜像很多时，整层窗口跟着主线程一起冻住。现在统一
/// 走既有异步通道（[`request_widget_window_reconcile`]：规划在阻塞池、建销窗
/// 回主线程），合并/补跑语义不变；调用方不再需要关心自己在哪个线程。
pub fn sync_widget_windows(app: &tauri::AppHandle) {
    request_widget_window_reconcile(app);
}

/// R1-04：纯 DPI 变化的主线程收尾（与 widget 窗口的 `ScaleFactorChanged`
/// 分支同口径）：重采几何缓存 + 逐窗让前端重报 CSS 视口。不做全量对账——
/// 屏集合与物理 rect 都没变，没有窗口要建/销/挪。
fn recalibrate_widget_dpi(app: &tauri::AppHandle) {
    crate::widget::refresh_geometry_all(app);
    for (label, _) in app.webview_windows() {
        if !label.starts_with("widget-") {
            continue;
        }
        let _ = tauri::Emitter::emit_to(app, label.as_str(), "widget:calibrate", ());
    }
    log::info!("widget dpi recalibrated (scale-only topology change)");
}

/// 拓扑事件唤醒通道（WM_DISPLAYCHANGE → wallpaper 监听窗 → 本 watcher）。
/// R4：3s 轮询事件化后，waker 让热插拔仍即时可见，轮询只留 30s 低频兜底
/// （事件通道可能丢播：投屏驱动抖动、会话切换等场景）。
static TOPOLOGY_WAKE: std::sync::OnceLock<std::sync::mpsc::Sender<()>> = std::sync::OnceLock::new();
/// 同一时刻至多一轮窗口对账在跑；跑动期间新请求只置 pending，跑完再补一轮
/// （见 [`request_widget_window_reconcile`]）。
static RECONCILE_RUNNING: AtomicBool = AtomicBool::new(false);
static RECONCILE_PENDING: AtomicBool = AtomicBool::new(false);
/// R1-03：是否已有一条「失败后自动重试」线程在飞（见
/// [`schedule_reconcile_retry`]）。合并并发失败，避免每次校准失败都起线程。
static RECONCILE_RETRY_SCHEDULED: AtomicBool = AtomicBool::new(false);

/// 通知拓扑 watcher 立即重查一次（幂等，可并发调用）。
pub fn wake_monitor_watcher() {
    if let Some(tx) = TOPOLOGY_WAKE.get() {
        let _ = tx.send(());
    }
}

/// Polls the monitor topology and resyncs the widget windows when it changes
/// (hot-plug, unplug, resolution change, monitor reorder).
/// The frontend also gets a `monitors-changed` event to refresh its displays.
///
/// R4：拓扑变化以事件为主（wallpaper.rs 监听窗收 WM_DISPLAYCHANGE 后调
/// wake_monitor_watcher），轮询降为 30s 兜底——此前常驻 0.33Hz 的
/// available_monitors FFI 枚举 + 签名比对纯属空转。
pub fn start_monitor_watcher(app: tauri::AppHandle) {
    let initial = app.available_monitors().unwrap_or_default();
    let mut last_sig = monitor_signature(&initial);
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let _ = TOPOLOGY_WAKE.set(tx);
    std::thread::spawn(move || loop {
        // 事件唤醒即时返回；超时即兜底轮询节拍。
        let _ = rx.recv_timeout(Duration::from_secs(30));
        // available_monitors 内部走 unsafe FFI；一次 panic 就会杀死本 watcher
        // 线程，之后显示器热插拔永远不再重建窗口。逐拍兜住 panic 并继续。
        let monitors = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            app.available_monitors()
        })) {
            Ok(Ok(m)) => m,
            Ok(Err(_)) => continue,
            Err(p) => {
                log::error!("monitor watcher panic: {:?}", panic_msg(&p));
                continue;
            }
        };
        let sig = monitor_signature(&monitors);
        let delta = classify_topology_change(&last_sig, &sig);
        if delta == TopologyDelta::Unchanged {
            continue;
        }
        last_sig = sig;
        match delta {
            TopologyDelta::Unchanged => continue,
            TopologyDelta::DpiOnly => {
                /* R1-04：纯 DPI 变化（屏集合/物理 rect 都没动）**不走**全量
                对账——那要在主线程内联 `plan_widget_layers`（读 SQLite + 扫
                布局镜像），而这一点变化不需要建销窗。与窗口的
                `ScaleFactorChanged` 分支同口径：重采几何 + 让前端重报视口。 */
                log::info!("monitor scale changed ({} display(s))", monitors.len());
                let app2 = app.clone();
                let res = app.run_on_main_thread(move || recalibrate_widget_dpi(&app2));
                if res.is_ok() {
                    let _ = app.emit_to("settings", "monitors-changed", monitors.len());
                }
                continue;
            }
            TopologyDelta::Layout => {}
        }
        log::info!("monitor topology changed ({} display(s))", monitors.len());
        /* R1-04：对账本身异步（规划在阻塞池、建销窗回主线程），这里只负责
        在窗口集收敛后刷新托盘菜单（菜单项按槽位派生，与窗口存在性无关，
        先刷不产生错项）。 */
        let app2 = app.clone();
        let res = app.run_on_main_thread(move || {
            crate::tray::refresh_monitor_menu(&app2);
        });
        sync_widget_windows(&app);
        if res.is_ok() {
            // D-6：仅设置窗口（DisplayPage）消费此事件，定向投递避免对无监听窗口的无效序列化。
            let _ = app.emit_to("settings", "monitors-changed", monitors.len());
        }
    });
}

fn panic_msg(p: &Box<dyn std::any::Any + Send>) -> String {
    p.downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown".into())
}

#[cfg(test)]
mod tests {
    use super::{
        assign_slots, calibration_label, classify_topology_change, dedupe_monitor_keys,
        labels_outside_topology, widget_window_slot, MonitorSig, SlotSaveQueue, TopologyDelta,
    };
    // 组合规则的叶子口径已迁到 monitor_plan 的单测；这里只做「持久化槽位 → 拓扑
    // 快照 → 计划」的串联验证（swap 场景），因此仍要引用规划侧的类型。
    use crate::monitor_plan::{
        plan_widget_layers, LayerContentFlags, MonitorSnapshot, SlotTopology,
    };
    use std::collections::HashMap as Map;

    /// R1-04：纯 DPI 变化（只有 scale 变）不能再触发全量对账（其规划段自带
    /// 「不得在主线程调用」约定）；屏增删/挪位/改分辨率必须走全量对账。
    #[test]
    fn topology_delta_separates_dpi_from_layout() {
        let base: Vec<MonitorSig> = vec![
            ("DELL-27".to_string(), 0, 0, 1920, 1080, 1000),
            ("LG-34".to_string(), 1920, 0, 2560, 1440, 1500),
        ];
        assert_eq!(
            classify_topology_change(&base, &base),
            TopologyDelta::Unchanged
        );

        // 拖缩放滑杆：只有副屏 scale 1000→1250，物理 rect 不变。
        let mut dpi = base.clone();
        dpi[1].5 = 1250;
        assert_eq!(
            classify_topology_change(&base, &dpi),
            TopologyDelta::DpiOnly
        );

        // 改分辨率：必须全量对账（窗口要按新尺寸落几何）。
        let mut resized = base.clone();
        resized[0].3 = 2560;
        assert_eq!(
            classify_topology_change(&base, &resized),
            TopologyDelta::Layout
        );

        // 挪屏位置。
        let mut moved = base.clone();
        moved[0].1 = -1920;
        assert_eq!(
            classify_topology_change(&base, &moved),
            TopologyDelta::Layout
        );

        // 拔屏 / 插屏。
        assert_eq!(
            classify_topology_change(&base, &base[..1]),
            TopologyDelta::Layout
        );
        let mut extra = base.clone();
        extra.push(("AOC".to_string(), 4480, 0, 1920, 1080, 1000));
        assert_eq!(
            classify_topology_change(&base, &extra),
            TopologyDelta::Layout
        );

        // 尺寸变了同时 scale 也变：仍属 Layout（不能只看 scale 一条）。
        let mut both = base.clone();
        both[1].4 = 1600;
        both[1].5 = 1250;
        assert_eq!(
            classify_topology_change(&base, &both),
            TopologyDelta::Layout
        );
    }

    /// R1-03：层 label 的唯一构造点——两段校准必须落在同一 label 上。
    #[test]
    fn calibration_labels_match_window_labels() {
        assert_eq!(calibration_label(2, false), "widget-2");
        assert_eq!(calibration_label(2, true), "widget-top-2");
        assert_eq!(widget_window_slot(&calibration_label(7, true)), Some(7));
    }

    /// RW-04：plan 携带「本轮拓扑槽位」，执行侧据此把不在集合里的 widget-*
    /// 全部判成僵尸窗销毁。拔屏残留（旧槽位窗留在原位）与空屏僵尸窗，以及
    /// 「widget-top-N 也要一起清」都覆盖到；非编号 label 不误杀。
    #[test]
    fn plan_drops_widgets_outside_topology() {
        let existing = vec![
            "widget-0".to_string(),
            "widget-1".to_string(),
            "widget-top-1".to_string(),
            "widget-2".to_string(),     // 拔掉的那块屏留下的僵尸窗
            "widget-top-3".to_string(), // 同上（置顶层）
            "settings".to_string(),     // 调用方已按前缀筛掉，这里不该出现也不该匹配
        ];
        let planned = vec![0usize, 1usize];
        let mut dropped = labels_outside_topology(&existing, &planned);
        dropped.sort();
        assert_eq!(dropped, vec!["widget-2", "widget-top-3"]);

        // 拓扑稳定时一个都不销毁（幂等：重跑 pending 不会误杀）。
        assert!(labels_outside_topology(&existing[..3], &planned).is_empty());

        // 拓扑为空（所有屏都拔了）→ 现存 widget 窗全部收口。
        assert_eq!(
            labels_outside_topology(&["widget-0".to_string()], &[]),
            vec!["widget-0".to_string()]
        );
    }

    /// RW-07：`SlotSaveQueue` 的合并语义——在飞期间的多次提交不丢最新值，
    /// 写线程逐轮取到的是「最后一次提交」，取空即释放职责。
    #[test]
    fn slot_save_queue_keeps_latest_value() {
        let mut queue = SlotSaveQueue::new();
        let first = map(&[("DELL-27", 0)]);
        assert!(queue.submit(&first), "首次提交由调用方起线程");

        // 线程在飞期间连续两次提交：都只是覆盖待写槽，不再起线程。
        let second = map(&[("DELL-27", 0), ("LG-34", 1)]);
        assert!(!queue.submit(&second));
        let third = map(&[("DELL-27", 0), ("LG-34", 2)]);
        assert!(!queue.submit(&third));

        // 写线程取到的是最后一份（RW-07 的核心：最新映射不丢）。
        assert_eq!(queue.next_or_release(), Some(third.clone()));
        // 已无待写 → 释放职责；此后的提交重新起线程。
        assert_eq!(queue.next_or_release(), None);
        assert!(!queue.running);
        assert!(queue.submit(&first), "释放后新的提交重新起线程");
        assert_eq!(queue.next_or_release(), Some(first));
        assert_eq!(queue.next_or_release(), None);
    }

    /// RW-07：spawn 失败时 abort 复位，不留下「永远在飞」的假象（否则后续
    /// 槽位变化再也不会落盘）。
    #[test]
    fn slot_save_queue_abort_recovers() {
        let mut queue = SlotSaveQueue::new();
        assert!(queue.submit(&map(&[("A", 0)])));
        queue.abort();
        assert!(!queue.running);
        assert!(queue.next_or_release().is_none());
        assert!(queue.submit(&map(&[("A", 1)])), "复位后可重新起线程");
        assert_eq!(queue.next_or_release(), Some(map(&[("A", 1)])));
    }

    /// 组合场景（swap）的串联验证：`assign_slots`（已持久化槽位 → 本轮槽位）
    /// 与 `plan_widget_layers`（拓扑 + 内容 → 计划）串起来跑——这是 planning
    /// 去 AppHandle 之后才有的一条从「事实」到「计划」的完整链路。
    ///
    /// 场景：用户把两块屏的槽位对调过（DELL 记成 1、LG 记成 0），重启后
    /// 枚举顺序又变了。断言窗口几何始终跟着**槽位**走：`widget-0` 建到 LG
    /// 上、`widget-1` 建到 DELL 上，且 primary bottom 职责归最小槽位（0）。
    #[test]
    fn saved_slot_swap_keeps_windows_on_their_physical_display() {
        // 物理屏：DELL 在 (0,0)，LG 在 (1920,0)；持久化映射已被对调。
        let saved = map(&[("DELL-27", 1), ("LG-34", 0)]);
        // 本轮枚举顺序故意与槽位顺序相反：LG 先出现。
        let enumeration = keys(&["LG-34", "DELL-27"]);
        let assigned = assign_slots(&saved, &enumeration);
        assert_eq!(slots_of(&assigned, "LG-34"), vec![0]);
        assert_eq!(slots_of(&assigned, "DELL-27"), vec![1]);

        // 槽位 → 几何（生产侧由 Monitor 句柄提供，这里用同样的事实）。
        let geometry = |name: &str| MonitorSnapshot {
            name: Some(name.to_string()),
            x: if name == "DELL-27" { 0 } else { 1920 },
            y: 0,
            width: 1920,
            height: 1080,
            scale: 1.0,
        };
        let mut topology: Vec<SlotTopology> = assigned
            .iter()
            .map(|(key, slot)| SlotTopology {
                slot: *slot,
                monitor: geometry(key.as_str()),
            })
            .collect();
        topology.sort_by_key(|t| t.slot);

        // 内容事实：只有 LG 那块屏（slot 0）有桌面组件。
        let mut content: Map<usize, LayerContentFlags> = Map::new();
        content.insert(
            0,
            LayerContentFlags {
                bottom: true,
                top: false,
            },
        );
        let plan = plan_widget_layers(&topology, &content);

        assert_eq!(plan.slots, vec![0, 1], "槽位集合来自分配结果");
        let at = |slot: usize, top: bool| {
            plan.items
                .iter()
                .find(|i| i.slot == slot && i.top == top)
                .expect("item present")
        };
        assert_eq!(
            at(0, false).monitor.name.as_deref(),
            Some("LG-34"),
            "widget-0 仍落在 LG 上（槽位被对调，几何跟着槽位）"
        );
        assert_eq!(at(1, false).monitor.name.as_deref(), Some("DELL-27"));
        assert!(at(0, false).wanted, "内容在 slot 0，bottom 层要建");
        assert!(!at(0, true).wanted, "该屏没有置顶组件");
        assert!(!at(1, false).wanted, "slot 1 无内容且不是 primary");
    }

    /// 层 label 的唯一构造点——两段校准必须落在同一 label 上，且 label 能被
    /// `widget_window_slot` 反解回槽位（执行侧靠它做僵尸窗收尾）。
    #[test]
    fn independent_top_layer_content_and_labels() {
        assert_eq!(widget_window_slot("widget-12"), Some(12));
        assert_eq!(widget_window_slot("widget-top-12"), Some(12));
        assert_eq!(widget_window_slot("widget-top-invalid"), None);
        assert_eq!(widget_window_slot("settings"), None);
        assert_eq!(widget_window_slot(&calibration_label(12, false)), Some(12));
        assert_eq!(widget_window_slot(&calibration_label(12, true)), Some(12));
    }

    use std::collections::HashMap;

    fn map(pairs: &[(&str, usize)]) -> HashMap<String, usize> {
        pairs.iter().map(|(k, v)| (k.to_string(), *v)).collect()
    }

    fn keys(names: &[&str]) -> Vec<String> {
        names.iter().map(|s| s.to_string()).collect()
    }

    fn slots_of(out: &[(&String, usize)], key: &str) -> Vec<usize> {
        out.iter()
            .filter(|(k, _)| k.as_str() == key)
            .map(|(_, s)| *s)
            .collect()
    }

    /// E-5：显示器增删同步状态机核心语义——已知屏保住持久化槽位（重插拔
    /// 恢复原分配），新屏拿最低空闲槽。
    #[test]
    fn known_monitors_keep_slots_and_new_take_lowest_free() {
        let saved = map(&[("DELL-27", 0), ("LG-34", 2)]);
        // LG 拔掉了，新插了一块未知屏：DELL 保 0，未知屏拿最低空闲 1
        // （2 是 LG 的历史槽，保留给重插拔）。
        let cur = keys(&["DELL-27", "AOC-新屏"]);
        let out = assign_slots(&saved, &cur);
        assert_eq!(slots_of(&out, "DELL-27"), vec![0]);
        assert_eq!(slots_of(&out, "AOC-新屏"), vec![1]);
    }

    /// 全新装机（保存表为空）：按顺序拿 0,1,2…，无冲突。
    #[test]
    fn empty_saved_assigns_sequential_slots() {
        let cur = keys(&["A", "B", "C"]);
        let out = assign_slots(&HashMap::new(), &cur);
        let mut slots: Vec<usize> = out.iter().map(|(_, s)| *s).collect();
        slots.sort();
        assert_eq!(slots, vec![0, 1, 2]);
    }

    /// 损坏态：保存表里两条记录撞同一槽（手工改库/历史 bug）——先到者保槽，
    /// 后到者重分配到最低空闲，绝不产生两个 widget-{N} 同槽窗口。
    #[test]
    fn corrupt_saved_with_duplicate_slots_reassigns_latter() {
        let saved = map(&[("A", 0), ("B", 0)]);
        let cur = keys(&["A", "B"]);
        let out = assign_slots(&saved, &cur);
        assert_eq!(slots_of(&out, "A"), vec![0]);
        assert_eq!(slots_of(&out, "B"), vec![1]);
    }

    /// 保存表是纯函数输入：陈旧条目（当前枚举里不存在的屏）不被修改/删除，
    /// 调用方据此做「保留以备重插拔」的持久化合并。
    #[test]
    fn stale_entries_in_saved_are_untouched() {
        let saved = map(&[("A", 0), ("拔掉的屏", 3)]);
        let before = saved.clone();
        let cur = keys(&["A"]);
        let out = assign_slots(&saved, &cur);
        assert_eq!(slots_of(&out, "A"), vec![0]);
        assert_eq!(saved, before, "纯函数：输入表原样");
    }

    /// 空枚举（理论边界）：无分配。
    #[test]
    fn no_monitors_yields_no_slots() {
        let saved = map(&[("A", 0)]);
        assert!(assign_slots(&saved, &[]).is_empty());
    }

    /// P3-03：同名显示器去重后是**独立身份**，按去重键落盘不会互相覆盖
    /// （旧实现用原始键，后写覆盖先写 → 下次启动两块屏槽位互换）。
    #[test]
    fn duplicate_monitor_names_get_distinct_persisted_keys() {
        let uniq = dedupe_monitor_keys(keys(&["P&P", "P&P", "DELL"]));
        assert_eq!(uniq, keys(&["P&P", "P&P#1", "DELL"]));
        let mut saved = HashMap::new();
        for (k, slot) in &assign_slots(&saved, &uniq) {
            saved.insert((*k).clone(), *slot);
        }
        assert_eq!(saved.len(), 3);
        let pnp: Vec<usize> = uniq
            .iter()
            .filter(|k| k.starts_with("P&P"))
            .map(|k| saved[k.as_str()])
            .collect();
        assert_eq!(pnp, vec![0, 1], "同名两屏各占一槽且互不覆盖");
    }
}
