//! 指数退避的**单一来源**。
//!
//! 此前「失败一次等 base，之后每次乘 factor，封顶 cap」这套算术在五处各写一遍
//! （`audio.rs` 的采集重连、`audio_events.rs` 的端点监听重试、`clipboard.rs`
//! 的监听泵重建、`global_input.rs` 的钩子重装、`todoist.rs` 的轮询重试），
//! 形态都是同一句 `d = (d * factor).min(cap)` 或 `base << streak`。各处的
//! base / factor / cap **不同且有意义**（自域决定），但算术不该有五个版本：
//! 溢出、factor=1、streak=0 这类边角每份实现都各答一次，迟早答得不一样。
//!
//! 本模块只提供两样东西：
//!
//! 1. [`backoff_delay`]：纯函数，`(base, factor, cap, streak)` → 延迟。
//!    **streak 从 1 起**（第 1 次失败等 base），便于直接在「失败计数」上用。
//! 2. [`Backoff`]：把同一个纯函数包成带游标的状态机（`next()` / `reset()`），
//!    给循环里的 `let mut backoff = ...` 用，省掉每处自己维护计数与复位。
//!
//! 触发条件、日志与线程模型**留在各域**：Win32 消息泵与钩子循环的「何时重试、
//! 重试前打什么日志」是行为契约，本模块只回答「下一跳等多久」。

use std::time::Duration;

/// 指数退避的纯函数形态：第 `streak` 次连续失败后应等待多久。
///
/// - `streak` 从 1 起：`1`（以及 `0`，防御性归一到首次）→ `base`；
/// - 每多失败一次乘 `factor`，**封顶** `cap`；
/// - `factor <= 1` 或 `base` 为 0 时退化成「恒定 `min(base, cap)`」——
///   循环里不会出现「乘到天上」或「空转 u32::MAX 次」的边角；
/// - 全程用 `checked_mul`，超大 streak 不会 panic（溢出即按封顶处理）。
///
/// 与旧实现逐处对齐：`audio.rs` 的 `(500ms << fails.min(6)).min(30s)`、
/// `audio_events.rs` / `clipboard.rs` / `global_input.rs` 的
/// `(d * 2).min(cap)`、`todoist.rs` 的 `streak.min(6)` 循环倍翻——在各自
/// base/factor/cap 下结果完全一致（封顶值本就先到，`.min(6)` 只是防溢出的
/// 早停，不是独立语义）。
pub fn backoff_delay(base: Duration, factor: u32, cap: Duration, streak: u32) -> Duration {
    let base = base.min(cap);
    if base.is_zero() || factor <= 1 {
        return base;
    }
    let mut delay = base;
    // 第 1 次失败已经取了 base，故只再翻 (streak - 1) 次；streak = 0 同样返回 base。
    for _ in 1..streak {
        let Some(next) = delay.checked_mul(factor) else {
            return cap;
        };
        if next >= cap {
            return cap;
        }
        delay = next;
    }
    delay
}

/// 带游标的退避状态机：给「失败 → 等待 → 再试」的循环用。
///
/// `next()` 前进一格并返回**本次**该等的时长；成功之后调 `reset()` 回到起点
/// （下一轮失败重新从 `base` 起算）。语义与旧循环里的
/// `let mut backoff = base; ... sleep(backoff); backoff = (backoff * f).min(cap);`
/// 等价：旧写法「先睡当前值再翻倍」= 本结构「先取 next()（= 当前值）再睡」。
#[derive(Debug, Clone)]
pub struct Backoff {
    base: Duration,
    factor: u32,
    cap: Duration,
    /// 已连续失败的次数（0 = 尚未失败 / 刚 reset）。
    streak: u32,
}

impl Backoff {
    /// 以 `base` 起步、每次乘 `factor`、封顶 `cap`。
    pub fn new(base: Duration, factor: u32, cap: Duration) -> Self {
        Self {
            base,
            factor,
            cap,
            streak: 0,
        }
    }

    /// 记一次失败，返回本次该等待的时长（首次返回 `base`）。
    pub fn next(&mut self) -> Duration {
        self.streak = self.streak.saturating_add(1);
        backoff_delay(self.base, self.factor, self.cap, self.streak)
    }

    /// 成功后复位：下一次失败重新从 `base` 起算。
    pub fn reset(&mut self) {
        self.streak = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::{backoff_delay, Backoff};
    use std::time::Duration;

    const BASE: Duration = Duration::from_secs(10);
    const CAP: Duration = Duration::from_secs(300);

    /// 增长：每失败一次翻倍，直到封顶。
    #[test]
    fn doubles_from_base_until_cap() {
        assert_eq!(backoff_delay(BASE, 2, CAP, 1), Duration::from_secs(10));
        assert_eq!(backoff_delay(BASE, 2, CAP, 2), Duration::from_secs(20));
        assert_eq!(backoff_delay(BASE, 2, CAP, 3), Duration::from_secs(40));
        assert_eq!(backoff_delay(BASE, 2, CAP, 4), Duration::from_secs(80));
        assert_eq!(backoff_delay(BASE, 2, CAP, 5), Duration::from_secs(160));
    }

    /// 封顶：一旦到 cap 就不再增长，且超大 streak 不 panic（checked_mul）。
    #[test]
    fn caps_and_never_overflows() {
        assert_eq!(backoff_delay(BASE, 2, CAP, 6), CAP);
        assert_eq!(backoff_delay(BASE, 2, CAP, 7), CAP);
        assert_eq!(backoff_delay(BASE, 2, CAP, u32::MAX), CAP);
        // 毫秒级 base 走满也是封顶（audio.rs 的 500ms → 30s 形状）。
        let d = backoff_delay(
            Duration::from_millis(500),
            2,
            Duration::from_secs(30),
            u32::MAX,
        );
        assert_eq!(d, Duration::from_secs(30));
    }

    /// factor = 1：恒定 base，不增长也不空转。
    #[test]
    fn factor_one_stays_at_base() {
        for streak in [0u32, 1, 2, 9, u32::MAX] {
            assert_eq!(backoff_delay(BASE, 1, CAP, streak), BASE, "streak={streak}");
        }
        // factor = 0 同样退化（防御性：没人这么配，但不能死循环）。
        assert_eq!(backoff_delay(BASE, 0, CAP, 5), BASE);
    }

    /// streak 0 / 1 都是 base（0 是防御性归一：调用方传「失败计数」而非
    /// 「失败计数+1」时不该给出 0 延迟）。
    #[test]
    fn streak_zero_and_one_both_use_base() {
        assert_eq!(backoff_delay(BASE, 2, CAP, 0), BASE);
        assert_eq!(backoff_delay(BASE, 2, CAP, 1), BASE);
    }

    /// base 已经大于 cap：直接按 cap（老代码 `.min(cap)` 在同一位置生效）。
    #[test]
    fn base_above_cap_is_clamped() {
        assert_eq!(
            backoff_delay(Duration::from_secs(600), 2, CAP, 1),
            Duration::from_secs(300)
        );
        // base = 0 也不能把循环变成 u32::MAX 次乘法。
        assert_eq!(
            backoff_delay(Duration::ZERO, 2, CAP, u32::MAX),
            Duration::ZERO
        );
    }

    /// 五个真实调用点的参数组合逐一钉住，防止迁移时把某处的 base/cap 抄错。
    #[test]
    fn real_call_sites_are_preserved() {
        // audio.rs：500ms ×2，30s 封顶（旧 `500ms << fails.min(6)`）。
        let audio = |streak| {
            backoff_delay(
                Duration::from_millis(500),
                2,
                Duration::from_secs(30),
                streak,
            )
        };
        assert_eq!(audio(1), Duration::from_millis(500));
        assert_eq!(audio(7), Duration::from_secs(30));
        // audio_events.rs：5s ×2，60s 封顶。
        let events =
            |streak| backoff_delay(Duration::from_secs(5), 2, Duration::from_secs(60), streak);
        assert_eq!(events(1), Duration::from_secs(5));
        assert_eq!(events(5), Duration::from_secs(60));
        // clipboard.rs：10s ×2，300s 封顶。
        assert_eq!(backoff_delay(BASE, 2, CAP, 2), Duration::from_secs(20));
        // global_input.rs：2s ×2，60s 封顶。
        let input =
            |streak| backoff_delay(Duration::from_secs(2), 2, Duration::from_secs(60), streak);
        assert_eq!(input(1), Duration::from_secs(2));
        assert_eq!(input(6), Duration::from_secs(60));
        // todoist.rs：30s ×2，300s 封顶。
        let todo = |streak| backoff_delay(Duration::from_secs(30), 2, CAP, streak);
        assert_eq!(todo(1), Duration::from_secs(30));
        assert_eq!(todo(5), CAP);
    }

    /// 状态机：next() 递增，reset() 回到 base（成功后的复位语义）。
    #[test]
    fn state_machine_next_and_reset() {
        let mut b = Backoff::new(BASE, 2, CAP);
        assert_eq!(b.streak, 0);
        assert_eq!(b.next(), Duration::from_secs(10));
        assert_eq!(b.streak, 1);
        assert_eq!(b.next(), Duration::from_secs(20));
        assert_eq!(b.next(), Duration::from_secs(40));
        assert_eq!(b.streak, 3);

        b.reset();
        assert_eq!(b.streak, 0);
        assert_eq!(
            b.next(),
            Duration::from_secs(10),
            "reset 后必须从 base 重新起算"
        );
    }

    /// 状态机与纯函数必须同源：同一 streak 序列逐项相等。
    #[test]
    fn state_machine_matches_pure_function() {
        let mut b = Backoff::new(BASE, 2, CAP);
        for streak in 1..=8u32 {
            assert_eq!(b.next(), backoff_delay(BASE, 2, CAP, streak));
        }
    }

    /// streak 饱和：连续失败到 u32::MAX 也不 panic。
    #[test]
    fn streak_saturates() {
        let mut b = Backoff::new(BASE, 2, CAP);
        b.streak = u32::MAX - 1;
        assert_eq!(b.next(), CAP);
        assert_eq!(b.streak, u32::MAX);
        assert_eq!(b.next(), CAP, "饱和后仍按封顶返回");
    }
}
