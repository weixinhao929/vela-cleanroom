//! 桌面层对账的**规划半段**：吃事实快照，出 [`LayerPlan`]。
//!
//! 为什么单独成层：此前 `plan_widget_layers(app: &AppHandle)` 把三件事实
//! （显示器拓扑、已存的槽位映射、三种存储形状的内容镜像）与「该建哪些窗」
//! 的组合规则搅在同一个函数里。后果是 swap / primary-bottom / dock-present
//! 这类真正的组合规则只能靠真机手测——`tauri::Monitor` 句柄在测试进程里
//! 造不出来，`LayerPlan` 这个 seam 就退化成了装饰品（14 条测试全落在叶子函数
//! 上，没有一条从拓扑 → 内容 → wanted 的链路）。
//!
//! 现在 IO 全部留在 `monitor.rs`（枚举显示器 / 读 SQLite / 写槽位表），本模块
//! 只接收纯数据（[`MonitorSnapshot`] + [`LayerContentFlags`]），组合规则因此
//! 可以逐条普通单测；`apply` 侧只保留窗口动作。

use std::collections::HashMap;

use tauri::Monitor;

/// 一块显示器的**纯数据**快照（物理像素 rect + 名字 + scale）。
///
/// 与 `tauri::Monitor` 分开的理由：句柄只能在真机上拿到，而规划与断言只需要
/// 这几个字段。`scale` 必须留着——建窗时 `inner_size` 要按它把物理尺寸折回
/// 逻辑尺寸（见 `create_widget_layer_window` 的 Q-7 注释）。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct MonitorSnapshot {
    pub name: Option<String>,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

impl MonitorSnapshot {
    /// 从 live 句柄抽快照：这是本模块唯一接触 `Monitor` 的地方，且只取字段、
    /// 不做任何枚举/IO（调用方已经把枚举结果递进来了）。
    pub(crate) fn from_monitor(m: &Monitor) -> Self {
        let p = m.position();
        let s = m.size();
        Self {
            name: m.name().cloned(),
            x: p.x,
            y: p.y,
            width: s.width,
            height: s.height,
            scale: m.scale_factor(),
        }
    }
}

/// 一个槽位在本轮拓扑里的事实：槽位号 + 它此刻落在哪块屏上。
pub(crate) struct SlotTopology {
    pub slot: usize,
    pub monitor: MonitorSnapshot,
}

/// 一屏两层的「有没有持久化内容」判定结果，由 storage reader 从三种存储形状
/// 折算出来（[`content_flags_from_shapes`]）。缺失（读库失败/没有该槽的记录）
/// 时按两层皆 false 处理：最多少建一个窗（前端下一次落盘会再触发对账自愈），
/// 不会误销——primary 的 bottom 层另有规则兜底。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct LayerContentFlags {
    pub bottom: bool,
    pub top: bool,
}

impl LayerContentFlags {
    /// 读库整体失败时的保守值：两层都当有内容。宁可多养一个空窗（前端
    /// hydrate 后自愈），也不能反向误销毁用户正在用的桌面层窗口。
    pub(crate) fn both_present() -> Self {
        Self {
            bottom: true,
            top: true,
        }
    }

    pub(crate) fn has(&self, top: bool) -> bool {
        if top {
            self.top
        } else {
            self.bottom
        }
    }
}

/// 布局镜像（`widget:layout:<slot>:<viewId>`）的内容判定：桌面层任意一件
/// 小组件即算有内容；置顶层只认 `alwaysOnTop == true` 的条目（两层各自
/// 独立存在，桌面层有内容不代表置顶层要建窗）。
pub(crate) fn layer_items_have_content(items: &[serde_json::Value], top: bool) -> bool {
    items
        .iter()
        .any(|item| !top || item.get("alwaysOnTop").and_then(|v| v.as_bool()) == Some(true))
}

/// 环绕球的分层存在性（前端 `saveShelf` 汇总写入 `{ "bottom": bool, "top": bool }`）。
/// 坏载荷按「无内容」处理：镜像损坏时最多少建一个窗（前端下一次保存自愈），
/// 不据此销毁任何正在使用的窗口——销毁决策仍由 [`layer_wanted`] 统一做。
pub(crate) fn shelf_layer_present(raw: &str, top: bool) -> bool {
    serde_json::from_str::<serde_json::Value>(raw)
        .ok()
        .and_then(|v| {
            v.get(if top { "top" } else { "bottom" })
                .and_then(|x| x.as_bool())
        })
        == Some(true)
}

/// 应用 Dock 栏镜像 `{ "enabled": bool, "tiles": [...], "alwaysOnTop": bool }`。
/// `enabled` 缺键视为开（历史数据没有该字段），`tiles` 非空才算有内容；
/// 置顶层额外要求 `alwaysOnTop == true`——同层语义：一条 bottom 栏不该替
/// top 层建窗（那正是「启动栏盖住普通窗口」的老 bug）。
pub(crate) fn dock_layer_present(raw: &str, top: bool) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
        return false;
    };
    let enabled = v.get("enabled").and_then(|x| x.as_bool()).unwrap_or(true);
    let has_tiles = v
        .get("tiles")
        .and_then(|x| x.as_array())
        .is_some_and(|a| !a.is_empty());
    enabled && has_tiles && (!top || v.get("alwaysOnTop").and_then(|x| x.as_bool()) == Some(true))
}

/// 三种存储形状 → 两层 flags。单独成纯函数，是为了让「什么算有内容」的口径
/// （坏载荷 / 缺键 / 置顶过滤）能脱离 SQLite 单测；reader 只负责取原始串。
///
/// 口径与迁移前逐层查询等价：任一形状命中该层即为 true。
pub(crate) fn content_flags_from_shapes(
    dock: Option<&str>,
    shelf: Option<&str>,
    layouts: &[String],
) -> LayerContentFlags {
    let dock_at = |top| dock.is_some_and(|raw| dock_layer_present(raw, top));
    let shelf_at = |top| shelf.is_some_and(|raw| shelf_layer_present(raw, top));
    let layout_at = |top| {
        layouts.iter().any(|raw| {
            match serde_json::from_str::<serde_json::Value>(raw) {
                // 非数组（坏载荷 / 旧格式）忽略：与迁移前的前缀扫描同口径。
                Ok(serde_json::Value::Array(items)) => layer_items_have_content(&items, top),
                _ => false,
            }
        })
    };
    LayerContentFlags {
        bottom: dock_at(false) || shelf_at(false) || layout_at(false),
        top: dock_at(true) || shelf_at(true) || layout_at(true),
    }
}

/// 单层窗口的期望状态：primary 槽位的 bottom 层永远要有（D-1：番茄钟主时钟 /
/// 通知 / 便签提醒 / 命令面板 / 更新调度都挂在 primary 上），其余（含 top 层）
/// 由「该层是否有持久化内容」决定。
///
/// **应用 Dock 栏不是例外**：它和桌面小组件同层（bottom，锚定 Progman 正上方），
/// 由 bottom 层窗口自己渲染。此前把它当例外、为它建 primary 的 top 层，结果是
/// 一整条启动栏盖在普通应用窗口之上——那不是小组件层的语义。现在没有“为了
/// 空栏养一个置顶 WebView”这条路径，副屏也不会因为它白建一层。
pub(crate) fn layer_wanted(
    top: bool,
    slot: usize,
    primary: Option<usize>,
    has_content: bool,
) -> bool {
    (!top && Some(slot) == primary) || has_content
}

/// 一轮窗口对账的规划结果：一个「屏 × 层级」的期望状态 + 该屏的几何快照。
/// 规划与执行拆开还有一个线程理由：采集段要读 SQLite，得能放进阻塞线程池
/// （R1 规则，同 `list_monitors`），否则备份/导入持锁期间主线程会冻结所有窗口。
pub(crate) struct LayerPlanItem {
    pub slot: usize,
    pub top: bool,
    pub monitor: MonitorSnapshot,
    pub wanted: bool,
}

/// 一整轮对账计划（RW-04）。
///
/// 除了「屏 × 层级」的期望条目，还带上**本轮拓扑里存在的槽位集合**：执行侧
/// 据此把不在集合里的 `widget-*` 一律销毁（拔屏残留 / 空屏僵尸窗）。此前
/// plan 只为枚举到的屏生成条目，apply 又对已存在窗口不做几何纠正，于是
/// 「对账在飞时排的 pending 重跑」既不销毁僵尸窗也不纠正几何——旧屏窗口
/// 留在原位直到下次拓扑变化或重启。现在这段判断由 plan 携带、执行侧复用。
pub(crate) struct LayerPlan {
    pub items: Vec<LayerPlanItem>,
    /// 本轮拓扑的槽位（升序、去重）。
    pub slots: Vec<usize>,
}

/// 规划一轮窗口对账：**纯函数**，只吃事实快照，无 AppHandle、无 IO。
///
/// - `topology`：槽位 → 显示器快照（调用方已用 [`crate::monitor::resolve_monitor_slots`]
///   按持久化映射分配好槽位，并按槽位升序传入）；
/// - `content`：槽位 → 两层内容 flags；**缺槽位按「两层都无内容」回退**，
///   这样读库漏项的后果只有「少建一个窗」，而不是把别的屏的窗口判成僵尸。
pub(crate) fn plan_widget_layers(
    topology: &[SlotTopology],
    content: &HashMap<usize, LayerContentFlags>,
) -> LayerPlan {
    // 本轮「存在哪些屏」以拓扑本身为唯一真相：排序去重后既用于 primary 判定
    // （最小槽位），也用于执行侧销毁槽位已消失的僵尸窗。
    let mut slots: Vec<usize> = topology.iter().map(|t| t.slot).collect();
    slots.sort_unstable();
    slots.dedup();
    // 用 Option 比较而非下标访问，避免「主屏槽位」判定依赖 `slots[0]` 这类
    // 越界隐患写法；拓扑为空时 primary = None（apply 会整轮不动）。
    let primary = slots.first().copied();

    let mut items = Vec::with_capacity(topology.len() * 2);
    for t in topology {
        let flags = content.get(&t.slot).copied().unwrap_or_default();
        for top in [false, true] {
            items.push(LayerPlanItem {
                slot: t.slot,
                top,
                monitor: t.monitor.clone(),
                wanted: layer_wanted(top, t.slot, primary, flags.has(top)),
            });
        }
    }
    LayerPlan { items, slots }
}

#[cfg(test)]
mod tests {
    use super::{
        content_flags_from_shapes, dock_layer_present, layer_items_have_content, layer_wanted,
        plan_widget_layers, shelf_layer_present, LayerContentFlags, MonitorSnapshot, SlotTopology,
    };
    use std::collections::HashMap;

    /// 快照构造器：测试只关心「哪块屏占哪个槽」，几何取简单可辨的值。
    fn mon(name: &str, x: i32) -> MonitorSnapshot {
        MonitorSnapshot {
            name: Some(name.to_string()),
            x,
            y: 0,
            width: 1920,
            height: 1080,
            scale: 1.0,
        }
    }

    fn topology(rows: &[(usize, MonitorSnapshot)]) -> Vec<SlotTopology> {
        rows.iter()
            .map(|(slot, m)| SlotTopology {
                slot: *slot,
                monitor: m.clone(),
            })
            .collect()
    }

    fn content(rows: &[(usize, LayerContentFlags)]) -> HashMap<usize, LayerContentFlags> {
        rows.iter().copied().collect()
    }

    fn flags(bottom: bool, top: bool) -> LayerContentFlags {
        LayerContentFlags { bottom, top }
    }

    /// 取某个「屏 × 层」的期望位：测试的主断言口（label 语义见 monitor.rs 的
    /// `widget_window_slot`，这里只按槽位 + 层查）。
    fn wanted(plan: &super::LayerPlan, slot: usize, top: bool) -> bool {
        plan.items
            .iter()
            .find(|i| i.slot == slot && i.top == top)
            .unwrap_or_else(|| panic!("plan missing item slot={slot} top={top}"))
            .wanted
    }

    fn monitor_at(plan: &super::LayerPlan, slot: usize, top: bool) -> MonitorSnapshot {
        plan.items
            .iter()
            .find(|i| i.slot == slot && i.top == top)
            .map(|i| i.monitor.clone())
            .expect("monitor snapshot present")
    }

    /// 组合场景 primary-bottom：双屏、两层都没持久化内容时，**只有** slot 0
    /// 的 bottom 层被要求存在（D-1 全局职责挂在 primary 上），置顶层与副屏
    /// 都不能白建窗。
    #[test]
    fn single_and_dual_without_content_opens_only_primary_bottom() {
        let topo = topology(&[(0, mon("DELL-27", 0)), (1, mon("LG-34", 1920))]);
        let plan = plan_widget_layers(&topo, &content(&[]));

        assert_eq!(plan.slots, vec![0, 1], "槽位集合就是 topological 事实");
        assert_eq!(plan.items.len(), 4, "每屏两层各一条");
        assert!(wanted(&plan, 0, false), "primary bottom 永远要");
        assert!(!wanted(&plan, 0, true), "空置顶层不建窗");
        assert!(!wanted(&plan, 1, false), "空副屏不建窗");
        assert!(!wanted(&plan, 1, true));
        // 几何跟着槽位走：slot 1 的条目带的是副屏快照，不是枚举首个屏。
        assert_eq!(monitor_at(&plan, 1, false).x, 1920);
        assert_eq!(monitor_at(&plan, 0, true).width, 1920);
    }

    /// 组合场景 dock-present：副屏只有一条 bottom 层 dock 栏（有 tiles）时，
    /// 该屏 bottom 层要建窗、置顶层不建；空的主屏 top 层也不会因为 dock 而建。
    #[test]
    fn dock_present_opens_bottom_layer_only() {
        let dock = r#"{"enabled":true,"tiles":[{"id":"a"}],"alwaysOnTop":false}"#;
        let f = content_flags_from_shapes(Some(dock), None, &[]);
        assert_eq!(f, flags(true, false), "bottom 层 dock 不替 top 层建窗");

        let topo = topology(&[(0, mon("DELL-27", 0)), (1, mon("LG-34", 1920))]);
        let plan = plan_widget_layers(&topo, &content(&[(1, f)]));
        assert!(wanted(&plan, 1, false), "有 dock 内容的副屏要建 bottom 层");
        assert!(!wanted(&plan, 1, true), "置顶层仍无内容");
        assert!(wanted(&plan, 0, false), "primary bottom 照旧");
        assert!(!wanted(&plan, 0, true), "dock 在副屏，不该给主屏置顶层建窗");

        // 关掉的 dock（enabled=false）与空 tiles 都不算内容：只剩 primary bottom。
        let disabled =
            content_flags_from_shapes(Some(r#"{"enabled":false,"tiles":[{}]}"#), None, &[]);
        assert_eq!(disabled, flags(false, false));
        let empty = content_flags_from_shapes(Some(r#"{"tiles":[]}"#), None, &[]);
        assert_eq!(empty, flags(false, false));

        // 置顶 dock（alwaysOnTop=true）在底层与置顶层都算内容。
        let on_top = content_flags_from_shapes(
            Some(r#"{"tiles":[{"id":"a"}],"alwaysOnTop":true}"#),
            None,
            &[],
        );
        assert_eq!(on_top, flags(true, true));
    }

    /// 组合场景 swap：持久化映射把两块屏的槽位对调（DELL→1、LG→0）后，窗口
    /// 几何必须跟着**槽位**而不是枚举顺序——这是「重启后两屏布局互换」的
    /// 回归点：plan 的每个条目都得带对自己槽位那块屏的快照。
    #[test]
    fn swapped_slots_keep_geometry_with_their_slot() {
        // 入参按槽位升序：slot 0 = LG（右屏），slot 1 = DELL（左屏）。
        let topo = topology(&[(0, mon("LG-34", 1920)), (1, mon("DELL-27", 0))]);
        let plan = plan_widget_layers(&topo, &content(&[(0, flags(true, true))]));

        assert_eq!(plan.slots, vec![0, 1]);
        assert_eq!(
            monitor_at(&plan, 0, false).name.as_deref(),
            Some("LG-34"),
            "slot 0 的窗口落在 LG 上（虽然 DELL 才是左屏）"
        );
        assert_eq!(monitor_at(&plan, 1, false).name.as_deref(), Some("DELL-27"));
        // 内容只挂在 slot 0：该屏两层都要，slot 1 只剩 primary 规则（它不是 primary）。
        assert!(wanted(&plan, 0, false));
        assert!(wanted(&plan, 0, true));
        assert!(!wanted(&plan, 1, false), "副屏无内容 → 不建");

        // 反过来（DELL→0、LG→1）结果对称：谁拿 0 谁承担 primary bottom。
        let topo = topology(&[(0, mon("DELL-27", 0)), (1, mon("LG-34", 1920))]);
        let plan = plan_widget_layers(&topo, &content(&[(1, flags(true, false))]));
        assert!(wanted(&plan, 0, false), "slot 0 换屏后仍是 primary");
        assert!(!wanted(&plan, 0, true));
        assert!(wanted(&plan, 1, false));
    }

    /// 空拓扑（所有屏都拔了 / 驱动瞬时枚举失败）：计划为空。执行侧据此整轮
    /// 不动（`slots` 为空 = 别把所有窗口判成僵尸），所以这里必须真的空。
    #[test]
    fn empty_topology_plans_nothing() {
        let plan = plan_widget_layers(&[], &content(&[(0, flags(true, true))]));
        assert!(plan.items.is_empty());
        assert!(plan.slots.is_empty(), "空槽位集合是执行侧的安全阀信号");
    }

    /// 缺槽位回退：内容表里没有该槽的条目（读库漏项 / 新插的屏）时按「两层
    /// 皆无内容」处理——后果只有不建窗；而它是 primary 时 bottom 仍有规则兜底。
    #[test]
    fn missing_content_entry_falls_back_to_no_content() {
        let topo = topology(&[(0, mon("DELL-27", 0)), (2, mon("AOC-新屏", 3840))]);
        // 只给了 slot 0 的内容，slot 2 缺席。
        let plan = plan_widget_layers(&topo, &content(&[(0, flags(false, true))]));

        assert!(wanted(&plan, 0, true), "已知槽位的 top 内容生效");
        assert!(wanted(&plan, 0, false), "primary bottom 规则兜底");
        assert!(!wanted(&plan, 2, false), "缺槽位 → 无内容");
        assert!(!wanted(&plan, 2, true));
        assert_eq!(plan.slots, vec![0, 2]);
    }

    /// 主屏规则只看「最小槽位」，与枚举顺序无关；拓扑里只有一块屏时它就是
    /// primary，多屏时最小的那个是（历史遗留槽位有空洞也不影响）。
    #[test]
    fn primary_is_lowest_slot_regardless_of_input_order() {
        let topo = topology(&[(3, mon("C", 3840)), (1, mon("A", 0)), (2, mon("B", 1920))]);
        let plan = plan_widget_layers(&topo, &content(&[]));
        assert_eq!(plan.slots, vec![1, 2, 3], "槽位集合升序去重");
        assert!(wanted(&plan, 1, false), "最小槽位承担 primary bottom");
        assert!(!wanted(&plan, 2, false));
        assert!(!wanted(&plan, 3, false));
    }

    /// Dock 的坏载荷 / 缺键口径：坏 JSON 与缺 tiles 都不算内容，但 `enabled`
    /// 缺键要按开处理（历史数据没这个字段）。
    #[test]
    fn dock_shape_tolerates_missing_keys_but_not_bad_json() {
        assert!(dock_layer_present(r#"{"tiles":[{}]}"#, false));
        assert!(!dock_layer_present(r#"{"tiles":[{}]}"#, true));
        assert!(!dock_layer_present("not json", false));
        assert!(!dock_layer_present("[]", false));
        assert!(!dock_layer_present(r#"{"tiles":"x"}"#, false));
        assert!(!dock_layer_present(
            r#"{"enabled":false,"tiles":[{}]}"#,
            false
        ));
    }

    /// 三种存储形状合并成两层 flags 的口径。环绕球严格分层（只有 bottom 的球
    /// 不该替置顶层建窗）；布局与 dock 的方向相反——置顶条目本身也活在桌面层
    /// 布局里，所以它同时算 bottom 有内容，而普通条目永远不替置顶层建窗。
    #[test]
    fn content_flags_combine_three_storage_shapes_per_layer() {
        let shelf_bottom = r#"{"bottom":true,"top":false}"#;
        assert_eq!(
            content_flags_from_shapes(None, Some(shelf_bottom), &[]),
            flags(true, false)
        );

        let layout_top = vec![r#"[{"id":"a","alwaysOnTop":true}]"#.to_string()];
        assert_eq!(
            content_flags_from_shapes(None, None, &layout_top),
            flags(true, true),
            "置顶小组件本身也在桌面层布局里 → 两层都算有内容（与迁移前同口径）"
        );

        let layout_bottom = vec![r#"[{"id":"a"}]"#.to_string()];
        assert_eq!(
            content_flags_from_shapes(None, None, &layout_bottom),
            flags(true, false),
            "普通小组件不替置顶层建窗"
        );

        // 坏行（非数组 / 非法 JSON）跳过，不影响其它行。
        let mixed = vec![
            "not json".to_string(),
            r#"{"id":"a"}"#.to_string(),
            r#"[{"id":"b","alwaysOnTop":true}]"#.to_string(),
        ];
        assert_eq!(
            content_flags_from_shapes(None, None, &mixed),
            flags(true, true)
        );

        // 什么都没有 → 两层皆 false（primary bottom 由规则而非内容兜底）。
        assert_eq!(
            content_flags_from_shapes(None, None, &[]),
            flags(false, false)
        );
        // 读库失败的保守值：两层都当有内容（多养空窗 > 误销用户窗口）。
        assert!(LayerContentFlags::both_present().has(false));
        assert!(LayerContentFlags::both_present().has(true));
        assert_eq!(LayerContentFlags::default(), flags(false, false));
    }

    /// 环绕球的坏载荷仍按「无内容」：不误建窗、也不影响另一层已命中的事实。
    #[test]
    fn shelf_shape_is_layer_scoped_and_fail_safe() {
        let bottom = r#"{"bottom":true,"top":false}"#;
        assert!(shelf_layer_present(bottom, false));
        assert!(!shelf_layer_present(bottom, true));
        assert!(!shelf_layer_present("not json", true));
        assert!(!shelf_layer_present(r#"{"top":"true"}"#, true));
    }

    /// layer_wanted 的叶子口径（组合场景上面的测试已覆盖，这里守住边界值）。
    #[test]
    fn layer_wanted_keeps_primary_bottom_only() {
        assert!(layer_wanted(false, 0, Some(0), false));
        assert!(!layer_wanted(false, 1, Some(0), false));
        assert!(layer_wanted(false, 1, Some(0), true));
        assert!(!layer_wanted(true, 0, Some(0), false));
        assert!(layer_wanted(true, 0, Some(0), true));
        // 拓扑枚举为空：无 primary，全部按内容判定，不越界。
        assert!(!layer_wanted(false, 0, None, false));
        assert!(layer_wanted(true, 0, None, true));
    }

    /// 布局条目判定：桌面层任意一件即算；置顶层只认 alwaysOnTop == true
    /// （字符串 "true" 不算——镜像里出现过手写字符串）。
    #[test]
    fn layout_items_are_layer_scoped() {
        let ordinary = vec![serde_json::json!({"id": "a"})];
        assert!(layer_items_have_content(&ordinary, false));
        assert!(!layer_items_have_content(&ordinary, true));
        let mixed = vec![
            ordinary[0].clone(),
            serde_json::json!({"id": "b", "alwaysOnTop": true}),
        ];
        assert!(layer_items_have_content(&mixed, true));
        assert!(!layer_items_have_content(
            &[serde_json::json!({"alwaysOnTop": "true"})],
            true
        ));
        assert!(!layer_items_have_content(&[], true));
    }
}
