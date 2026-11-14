//! 监视器注册表（架构评审「次选 · 监视器注册表 ×3」）：auto_organize /
//! live_folder / shortcut_watch 三套「文件/目录监视器账本」的唯一实现。
//!
//! 为什么抽出来：三处此前各写一份 `Mutex<Option<HashMap<_, Entry>>>` +
//! `drop_window` + 「路径变了先建新的再换旧的」+ owner 改绑 + 「主动退役 vs
//! 意外死亡」的判定，规则细节各自演化（是否校验接收线程存活、是否有世代号、
//! owner 粒度、目录自愈时是否覆盖新条目），改一处忘一处就漂移——最典型的是
//! owner 改绑只在两个模块补过，第三个模块没有回收点，窗口强销后 watcher 与
//! 接收线程按实例 id 永久残留。
//!
//! 边界（刻意的）：这里只管**句柄的生命周期**——key/owner → 句柄 + 指纹 +
//! 世代 + 存活标记，以及安装/替换/按 key 销毁/按 owner 回收/owner 改绑；
//! rust `notify` 的回调、去抖、批次聚合、事件载荷与广播仍留在各模块（那部分
//! 差异是真的，合并会造出错误语义）。三者的差异用参数表达：
//! - **是否要求接收线程存活**（[`reusable`] 的 `require_alive`）：auto_organize
//!   要求（P2-17：线程退出后即使配置哈希不变也必须重建）；live_folder 不要求
//!   （目录消失后由接收线程自愈并在原地换新句柄，旧线程退出不代表条目失效）。
//! - **owner 粒度**：auto_organize / live_folder 的 owner 是窗口 label；
//!   shortcut_watch 是「单例全局 watcher」，没有窗口归属，owner 传 `""`——
//!   [`WatchRegistry::remove_owner`] 对空 owner 恒为 no-op，否则任一窗口销毁
//!   都会把全局 watcher 顺带干掉。
//! - **世代号**：只有 shortcut_watch 需要（并发 apply 的旧快照不得覆盖新落座
//!   者）；其余模块不设世代，`gen = 0` 永远不构成「更新」。
//!
//! 停止语义保持「drop 即停」：句柄被 drop → 事件 Sender 关闭 → 接收线程读到
//! Disconnected 退出。`retired` 标记在**主动**销毁（替换/移除/按 owner 回收/
//! 放弃安装）前置位——接收线程据此区分「用户要求停止」与「意外死亡」，正常
//! 拆建不会进死亡账本。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// 死亡账本上限：走丢的实例 id 只用于下次 apply 汇总提示，不必无限累积。
const MAX_DEATHS: usize = 64;

/// 一个条目的查询结果。句柄本身不对外——只能由注册表 drop，避免「复制句柄
/// 后自己 drop」把同一个接收线程的两条停止路径搞混。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SlotProbe {
    /// 指纹（配置哈希 / 归一路径哈希 / 父目录并集哈希）。
    pub(crate) fingerprint: u64,
    /// 接收线程是否仍活（线程退出记 false）。
    pub(crate) alive: bool,
}

/// 沿用判据（纯函数，可单测）：指纹相同，且在要求时接收线程仍活。
///
/// `require_alive = true` 对应 auto_organize P2-17——只看指纹会让「线程已死但
/// 配置未变」的实例被永久 `continue` 跳过，自动整理静默失效；
/// `false` 对应 live_folder / shortcut_watch，它们的接收线程只在句柄被 drop
/// 时退出（句柄一 drop 条目就被移除），把存活当判据反而会误判自愈场景。
pub(crate) fn reusable(probe: Option<SlotProbe>, fingerprint: u64, require_alive: bool) -> bool {
    match probe {
        Some(p) => p.fingerprint == fingerprint && (!require_alive || p.alive),
        None => false,
    }
}

/// 注册表里的一个条目：句柄 + 指纹 + 归属 + 世代 + 两个标记。
pub(crate) struct WatchSlot {
    /// 句柄私有：drop 它才等于「停止监视」（关闭事件 Sender）。
    watcher: notify::RecommendedWatcher,
    fingerprint: u64,
    owner: String,
    gen: u64,
    alive: Arc<AtomicBool>,
    retired: Arc<AtomicBool>,
}

impl WatchSlot {
    /// `fingerprint` 是「这份配置 / 这组路径」的指纹，`owner` 是注册来源窗口
    /// label（无窗口归属的全局单例传 `""`）。
    pub(crate) fn new(watcher: notify::RecommendedWatcher, fingerprint: u64, owner: &str) -> Self {
        Self {
            watcher,
            fingerprint,
            owner: owner.to_string(),
            gen: 0,
            alive: Arc::new(AtomicBool::new(true)),
            retired: Arc::new(AtomicBool::new(false)),
        }
    }

    /// 带上世代号（只有需要「旧快照不得覆盖新落座者」的模块用）。
    pub(crate) fn with_gen(mut self, gen: u64) -> Self {
        self.gen = gen;
        self
    }

    /// 接收线程持有的存活标记：线程退出前置 false。
    pub(crate) fn alive_flag(&self) -> Arc<AtomicBool> {
        self.alive.clone()
    }

    /// 接收线程持有的退役标记：置位后本次退出不算「意外死亡」。
    pub(crate) fn retired_flag(&self) -> Arc<AtomicBool> {
        self.retired.clone()
    }

    fn probe(&self) -> SlotProbe {
        SlotProbe {
            fingerprint: self.fingerprint,
            alive: self.alive.load(Ordering::Relaxed),
        }
    }

    /// 主动退役：先立标记再 drop 句柄（接收线程随 Sender 关闭退出）。
    fn retire(self) {
        self.retired.store(true, Ordering::Relaxed);
    }
}

/// 一个域的监视器注册表。三个域各持一个 static 实例——**不共用一个全局表**：
/// 各域的 key 语义与生命周期策略不同（见模块注释），混表只会让「按 owner 回收」
/// 与「按 key 销毁」互相误伤。
pub(crate) struct WatchRegistry {
    slots: Mutex<Option<HashMap<String, WatchSlot>>>,
    /// 意外退出的 key 账本（只有用得上存活判定的域会写）。
    deaths: Mutex<Option<Vec<String>>>,
    /// 世代号发生器。
    gen: AtomicU64,
}

impl WatchRegistry {
    pub(crate) const fn new() -> Self {
        Self {
            slots: Mutex::new(None),
            deaths: Mutex::new(None),
            gen: AtomicU64::new(0),
        }
    }

    /// 闭包式访问（锁的生命周期明确，避免返回借用守卫的引用）。
    fn with_slots<T>(&self, f: impl FnOnce(&mut HashMap<String, WatchSlot>) -> T) -> T {
        let mut guard = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        f(map)
    }

    /// 查询条目的指纹与存活状态（不存在返回 None）。
    pub(crate) fn probe(&self, key: &str) -> Option<SlotProbe> {
        self.with_slots(|m| m.get(key).map(WatchSlot::probe))
    }

    /// 条目是否存在（诊断/单测用：生产路径一律走 probe/install/remove）。
    #[allow(dead_code)]
    pub(crate) fn contains(&self, key: &str) -> bool {
        self.with_slots(|m| m.contains_key(key))
    }

    pub(crate) fn len(&self) -> usize {
        self.with_slots(|m| m.len())
    }

    /// 安装/替换（重复安装不会叠加条目）：同 key 的旧条目**主动退役后 drop**，
    /// 否则旧接收线程会把这次正常拆建记成意外死亡。返回是否替换了旧条目。
    pub(crate) fn install(&self, key: &str, slot: WatchSlot) -> bool {
        self.with_slots(|m| match m.insert(key.to_string(), slot) {
            Some(old) => {
                old.retire();
                true
            }
            None => false,
        })
    }

    /// 带世代号守卫的安装（并发 apply 的旧快照不得覆盖新落座者）：已落座条目
    /// 的世代更新则拒绝本次并 drop 传入句柄（其接收线程随即退出）。返回是否落座。
    pub(crate) fn install_newer_gen(&self, key: &str, slot: WatchSlot) -> bool {
        self.with_slots(|m| match m.get(key) {
            Some(cur) if cur.gen > slot.gen => {
                // 主动放弃：立退役标记再 drop，避免被当成意外死亡。
                slot.retire();
                false
            }
            _ => {
                if let Some(old) = m.insert(key.to_string(), slot) {
                    old.retire();
                }
                true
            }
        })
    }

    /// 按 key 销毁（退役 + drop 句柄）。key 不存在 = no-op。
    pub(crate) fn remove(&self, key: &str) -> bool {
        let old = self.with_slots(|m| m.remove(key));
        match old {
            Some(e) => {
                e.retire();
                true
            }
            None => false,
        }
    }

    /// 按 owner（窗口 label）回收名下全部条目，返回被回收的 key（供调用方记日志）。
    ///
    /// 空 owner 恒 no-op：无窗口归属的单例（shortcut_watch）不得被任一窗口的
    /// 销毁顺带干掉。退役在锁内完成——取出与标记原子，不会与并发的 apply 抢条目。
    pub(crate) fn remove_owner(&self, owner: &str) -> Vec<String> {
        if owner.is_empty() {
            return Vec::new();
        }
        let taken: Vec<(String, WatchSlot)> = self.with_slots(|m| {
            let keys: Vec<String> = m
                .iter()
                .filter(|(_, e)| e.owner == owner)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter()
                .filter_map(|k| m.remove(&k).map(|e| (k, e)))
                .collect()
        });
        for (_, e) in &taken {
            e.retired.store(true, Ordering::Relaxed);
        }
        taken.into_iter().map(|(k, _)| k).collect()
    }

    /// owner 改绑：路径/配置未变、只是换了登记窗口时不拆建句柄。
    /// 不改绑的话，旧窗口销毁会按 label 把新窗口正在用的条目一起回收。
    pub(crate) fn rebind_owner(&self, key: &str, owner: &str) -> bool {
        self.with_slots(|m| match m.get_mut(key) {
            Some(e) => {
                e.owner = owner.to_string();
                true
            }
            None => false,
        })
    }

    /// 只换句柄、不动归属与指纹：指纹仍一致才替换（目录自愈场景——期间用户
    /// 已换绑别的目录或已注销时不得覆盖新状态）。未命中则丢弃新句柄（其接收
    /// 线程随 Sender drop 退出）。返回是否替换。
    pub(crate) fn replace_watcher_if(
        &self,
        key: &str,
        fingerprint: u64,
        watcher: notify::RecommendedWatcher,
    ) -> bool {
        self.with_slots(|m| match m.get_mut(key) {
            Some(e) if e.fingerprint == fingerprint => {
                // 旧句柄被 drop → 旧 Sender 关闭 → 旧接收线程退出。
                e.watcher = watcher;
                true
            }
            _ => false,
        })
    }

    /// 取一个新世代号（单调递增，只在同一注册表内比较）。
    pub(crate) fn next_gen(&self) -> u64 {
        self.gen.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// 登记一次「意外死亡」（非主动退役的接收线程退出）：下一次 apply 取走并
    /// 汇总给前端，否则实例死了而用户既不重放配置也看不到任何提示。
    pub(crate) fn record_death(&self, key: &str) {
        let mut guard = self.deaths.lock().unwrap_or_else(|p| p.into_inner());
        let deaths = guard.get_or_insert_with(Vec::new);
        if deaths.iter().any(|id| id == key) {
            return;
        }
        if deaths.len() >= MAX_DEATHS {
            deaths.remove(0);
        }
        deaths.push(key.to_string());
    }

    /// 取走死亡账本（取出即清空，不重复上报）。
    pub(crate) fn take_deaths(&self) -> Vec<String> {
        let mut guard = self.deaths.lock().unwrap_or_else(|p| p.into_inner());
        std::mem::take(guard.get_or_insert_with(Vec::new))
    }
}

/// FNV-1a 64 位指纹器：三个域的指纹（配置哈希 / 归一路径哈希 / 父目录并集
/// 哈希）共用同一份常数与循环——此前各写一遍，改动一处忘一处就会让「指纹
/// 未变」的判定对同一路径在不同模块里给出不同答案。只用于进程内「是否变化」
/// 的比较，不做安全用途（不需要抗碰撞）。
pub(crate) struct Fnv1a {
    hash: u64,
}

impl Fnv1a {
    pub(crate) const fn new() -> Self {
        Self {
            hash: 0xcbf2_9ce4_8422_2325,
        }
    }

    /// 逐字节吞入一个字符串。
    pub(crate) fn feed(&mut self, s: &str) {
        for b in s.bytes() {
            self.feed_byte(b);
        }
    }

    /// 吞入单个分隔字节（多段指纹用分隔符避免「拼接歧义」）。
    pub(crate) fn feed_byte(&mut self, b: u8) {
        self.hash ^= b as u64;
        self.hash = self.hash.wrapping_mul(0x0000_0100_0000_01b3);
    }

    pub(crate) fn finish(&self) -> u64 {
        self.hash
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 不依赖 AppHandle 的最小条目：真 watcher（创建不触盘）+ 可断言的标记。
    fn slot(fingerprint: u64, owner: &str) -> WatchSlot {
        let watcher = notify::recommended_watcher(|_r: notify::Result<notify::Event>| {})
            .expect("创建监视器");
        WatchSlot::new(watcher, fingerprint, owner)
    }

    #[test]
    fn install_never_stacks_and_replaces_last_write_wins() {
        let reg = WatchRegistry::new();
        assert!(!reg.install("k", slot(1, "win-a")), "首次安装不算替换");
        assert_eq!(reg.len(), 1);
        // 重复安装同一 key：不叠加，最后写入者生效。
        assert!(reg.install("k", slot(2, "win-a")));
        assert_eq!(reg.len(), 1, "重复安装不得叠加条目");
        assert_eq!(reg.probe("k").map(|p| p.fingerprint), Some(2));
    }

    #[test]
    fn remove_by_key_retires_handle_and_spares_other_keys() {
        let reg = WatchRegistry::new();
        let a = slot(1, "win-a");
        let retired_a = a.retired_flag();
        reg.install("a", a);
        reg.install("b", slot(1, "win-a"));
        assert!(reg.remove("a"));
        assert!(!reg.contains("a"));
        assert!(reg.contains("b"), "按 key 销毁不得牵连其它 key");
        assert!(retired_a.load(Ordering::Relaxed), "销毁必须立退役标记");
        assert!(!reg.remove("a"), "重复销毁是 no-op");
    }

    #[test]
    fn path_change_replaces_old_handle_and_retires_it() {
        // 路径变化 = 同一 key 装新指纹：旧句柄必须被替换并标记退役（不是
        // 「再叠一条」），旧接收线程因此退出且不算意外死亡。
        let reg = WatchRegistry::new();
        let old = slot(11, "win-a");
        let retired_old = old.retired_flag();
        reg.install("inst", old);
        let new = slot(22, "win-a");
        assert!(reg.install("inst", new));
        assert_eq!(reg.len(), 1);
        assert_eq!(reg.probe("inst").map(|p| p.fingerprint), Some(22));
        assert!(retired_old.load(Ordering::Relaxed), "旧句柄须标记退役");
    }

    #[test]
    fn two_watchers_same_path_different_owner_do_not_interfere() {
        // 互不串扰：两个条目同一路径（同指纹）但归属不同窗口，回收其一不得
        // 动另一个——这正是「按 owner 回收」最容易误伤的场景。
        let reg = WatchRegistry::new();
        let a = slot(7, "win-a");
        let retired_a = a.retired_flag();
        let b = slot(7, "win-b");
        let retired_b = b.retired_flag();
        reg.install("inst-a", a);
        reg.install("inst-b", b);

        let taken = reg.remove_owner("win-a");
        assert_eq!(taken, vec!["inst-a".to_string()]);
        assert!(retired_a.load(Ordering::Relaxed));
        assert!(
            !retired_b.load(Ordering::Relaxed),
            "另一窗口的条目不得被牵连"
        );
        assert!(reg.contains("inst-b"), "同路径不同 owner 互不串扰");
        assert!(
            reg.remove_owner("no-such-window").is_empty(),
            "未知 owner 是 no-op"
        );
        assert!(reg.contains("inst-b"));
    }

    #[test]
    fn empty_owner_is_never_collected_by_window_drop() {
        // shortcut_watch 的单例全局 watcher 没有窗口归属（owner = ""）：
        // 任何窗口销毁都不得把它回收掉。
        let reg = WatchRegistry::new();
        let g = slot(1, "");
        let retired_g = g.retired_flag();
        reg.install("global", g);
        assert!(reg.remove_owner("").is_empty(), "空 owner 回收必须 no-op");
        assert!(reg.remove_owner("win-a").is_empty());
        assert!(reg.contains("global"));
        assert!(!retired_g.load(Ordering::Relaxed));
    }

    #[test]
    fn rebind_owner_spares_entry_from_old_window_drop() {
        // 路径未变换了登记窗口：改绑后旧窗销毁不得带走条目，新窗销毁才是回收点。
        let reg = WatchRegistry::new();
        reg.install("inst", slot(3, "win-old"));
        assert!(reg.rebind_owner("inst", "win-new"));
        assert!(reg.remove_owner("win-old").is_empty());
        assert!(reg.contains("inst"), "改绑后旧窗销毁不得误回收");
        assert_eq!(reg.remove_owner("win-new"), vec!["inst".to_string()]);
        assert!(!reg.contains("inst"));
        assert!(
            !reg.rebind_owner("missing", "win-new"),
            "未知 key 改绑是 no-op"
        );
    }

    #[test]
    fn reusable_requires_liveness_only_when_asked() {
        // auto_organize 口径：哈希相同但线程已死必须重建。
        let live = Some(SlotProbe {
            fingerprint: 7,
            alive: true,
        });
        let dead = Some(SlotProbe {
            fingerprint: 7,
            alive: false,
        });
        assert!(reusable(live, 7, true));
        assert!(!reusable(dead, 7, true), "哈希相同但已死：必须重建");
        assert!(!reusable(live, 8, true), "指纹变了要重建");
        assert!(!reusable(None, 7, true), "没有条目要新建");
        // live_folder / shortcut_watch 口径：只看指纹。
        assert!(reusable(dead, 7, false));
        assert!(!reusable(live, 8, false));
        assert!(!reusable(None, 7, false));
    }

    #[test]
    fn install_newer_gen_rejects_stale_generation() {
        // 并发 apply：旧快照（更小世代）不得覆盖已落座的新条目。
        let reg = WatchRegistry::new();
        let new_gen = reg.next_gen();
        assert!(reg.install_newer_gen("global", slot(1, "").with_gen(new_gen)));
        let newer = reg.next_gen();
        let stale = slot(2, "").with_gen(new_gen - 1);
        let retired_stale = stale.retired_flag();
        assert!(
            !reg.install_newer_gen("global", stale),
            "世代更旧的安装必须被拒绝"
        );
        assert_eq!(reg.probe("global").map(|p| p.fingerprint), Some(1));
        assert!(
            retired_stale.load(Ordering::Relaxed),
            "被拒的句柄按主动放弃处理"
        );
        // 更新的世代可以覆盖。
        assert!(reg.install_newer_gen("global", slot(3, "").with_gen(newer)));
        assert_eq!(reg.probe("global").map(|p| p.fingerprint), Some(3));
    }

    #[test]
    fn replace_watcher_if_keeps_owner_and_respects_fingerprint() {
        // 目录自愈的口径：指纹仍一致才换句柄（不换归属）；期间已换绑别的目录
        // 时不得覆盖，且传入的新句柄被丢弃。
        let reg = WatchRegistry::new();
        reg.install("inst", slot(5, "win-a"));
        let w = notify::recommended_watcher(|_r: notify::Result<notify::Event>| {}).unwrap();
        assert!(reg.replace_watcher_if("inst", 5, w));
        assert_eq!(reg.probe("inst").map(|p| p.fingerprint), Some(5));
        assert!(reg.contains("inst"), "换句柄不得移除条目");
        let stale = notify::recommended_watcher(|_r: notify::Result<notify::Event>| {}).unwrap();
        assert!(
            !reg.replace_watcher_if("inst", 6, stale),
            "指纹不一致不得覆盖"
        );
        let missing = notify::recommended_watcher(|_r: notify::Result<notify::Event>| {}).unwrap();
        assert!(!reg.replace_watcher_if("nope", 5, missing));
    }

    /// drop 条目 = 关掉事件通道 → 接收线程退出（三处共用的停止语义）。
    #[test]
    fn removing_entry_stops_receiver_thread() {
        let dir = std::env::temp_dir().join(format!("vela-reg-thread-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let crate::watcher_pool::WatchChannel { watcher, rx } =
            crate::watcher_pool::watch_one(&dir, false).expect("建监视器");

        let reg = WatchRegistry::new();
        let alive = {
            let s = WatchSlot::new(watcher, 1, "win-a");
            let alive = s.alive_flag();
            reg.install("inst", s);
            alive
        };
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let thread_alive = alive.clone();
        let handle = std::thread::spawn(move || {
            // 与各域接收线程同构：通道断连即退出并标记死亡。
            for _ in rx {}
            thread_alive.store(false, Ordering::Relaxed);
            let _ = done_tx.send(());
        });

        assert!(alive.load(Ordering::Relaxed));
        assert!(reg.remove("inst"), "按 key 销毁");
        assert!(
            done_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .is_ok(),
            "句柄 drop 后接收线程必须退出"
        );
        handle.join().unwrap();
        assert!(!alive.load(Ordering::Relaxed), "退出时必须标记不再存活");
        // 退役条目不再被视为可沿用。
        assert!(!reusable(reg.probe("inst"), 1, false));
        assert!(!reusable(reg.probe("inst"), 1, true));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn deaths_are_recorded_once_and_drained() {
        let reg = WatchRegistry::new();
        reg.record_death("dead-inst");
        reg.record_death("dead-inst");
        assert_eq!(reg.take_deaths(), vec!["dead-inst".to_string()]);
        assert!(reg.take_deaths().is_empty(), "取出后清空（不重复上报）");
    }

    #[test]
    fn fnv1a_matches_reference_sequence() {
        // 与三处旧实现逐字节等价（偏移基 + FNV 素数 + wrapping_mul）。
        let mut h = Fnv1a::new();
        h.feed("ab");
        h.feed_byte(1);
        let mut expected: u64 = 0xcbf2_9ce4_8422_2325;
        for b in [b'a', b'b', 0x1u8] {
            expected ^= b as u64;
            expected = expected.wrapping_mul(0x100000001b3);
        }
        assert_eq!(h.finish(), expected, "分发指纹算法不得偏离旧实现");
    }
}
