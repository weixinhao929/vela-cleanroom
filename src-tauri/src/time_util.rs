//! 墙钟时间戳的**单一来源**。
//!
//! 此前 `SystemTime::now().duration_since(UNIX_EPOCH)` 这段样板在六个模块里
//! 各抄一份（`clipboard.rs` 的 `now_unix_ms`、`lib.rs` / `sysnotify.rs` /
//! `taskbar_net.rs` / `taskbar::injector` 的 `now_ms`、`logging.rs` 的
//! `now_ms`），彼此只在返回类型（u64 / i64）上不同——改容错口径要动六处，
//! 且已出现过「一处 saturating、一处裸减」的漂移风险。收敛到这里后：
//!
//! - 单位恒为**毫秒**（epoch ms），没有秒/纳秒变体；
//! - 时钟回拨 / 系统时间早于 epoch 时**回 0**（不 panic、不 `unwrap`）——
//!   与六份旧实现完全一致，调用方的「0 = 未知 / 从未发生」哨兵语义不变。
//!
//! 需要**单调**时间的场景（心跳判死、超时计时）不要用本模块，那类判断请用
//! `std::time::Instant`（见 `taskbar::injector::mono_ms` 的注释：墙钟在睡眠
//! 唤醒 / NTP 校时下会跳变，会把健康会话误判成死亡）。

use std::time::{SystemTime, UNIX_EPOCH};

/// 当前墙钟时间戳：自 Unix epoch 起的**毫秒数**（u64）。
///
/// 取时间失败（系统时钟早于 1970）时回 `0`：调用方普遍把 0 当「从未发生」
/// 的哨兵（心跳 ack、窗口出生时刻、抑制窗截止），回 0 天然落到该语义。
pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// [`now_unix_ms`] 的 i64 变体（崩溃记录时间戳、历史排序等用有符号毫秒）。
///
/// 语义与 u64 版本逐字相同（失败回 0），只是类型不同——转一次而不是再写一遍
/// 取时钟的样板，避免两份实现的容错口径分叉。
pub fn now_unix_ms_i64() -> i64 {
    now_unix_ms() as i64
}

#[cfg(test)]
mod tests {
    use super::{now_unix_ms, now_unix_ms_i64};

    /// 粗断言：时间戳必须落在「当前时刻附近」的合理区间——既不回 0（容错分支
    /// 被误触发），也不是秒/纳秒口径（单位写错）。不写精确相等：两次取时钟
    /// 之间必然有差。
    #[test]
    fn now_is_close_to_current_time_in_milliseconds() {
        // 2020-01-01T00:00:00Z 与 2100-01-01T00:00:00Z 的 epoch 毫秒。
        const LOWER: u64 = 1_577_836_800_000;
        const UPPER: u64 = 4_102_444_800_000;

        let now = now_unix_ms();
        assert!(now > LOWER, "时间戳必须是毫秒口径的当下值，实际 {now}");
        assert!(now < UPPER, "时间戳异常偏大，检查单位是否写错：{now}");

        // 同一时刻附近的两次取值只应差毫秒级（不精确相等，也不假设单调：
        // 墙钟可能被 NTP 校时，所以用绝对值比较）。
        let again = now_unix_ms();
        assert!(
            now.abs_diff(again) < 60_000,
            "两次相邻取样差了 {} ms，单位或时钟源可疑",
            now.abs_diff(again)
        );

        // i64 变体与 u64 变体同源同单位。
        let now_i64 = now_unix_ms_i64();
        assert!(
            (now_i64 - now as i64).abs() < 60_000,
            "i64 与 u64 变体必须是同一口径"
        );
    }

    /// 容错语义：取时钟失败的唯一表现是 0，两个变体都必须是 0（而不是负数
    /// 偏移或 panic）。
    #[test]
    fn both_variants_share_the_zero_fallback() {
        // 容错分支无法在正常机器上触发，只断言函数契约：非负且 i64 版本可表示。
        assert!(now_unix_ms() <= i64::MAX as u64);
        assert!(now_unix_ms_i64() >= 0);
    }
}
