/* eslint-disable react-refresh/only-export-components -- 本文件是专注域的纯副作用 handler 集合（组件一律 render null），没有 HMR 边界可拆；模块级导出 pomodoroAutoSuspend 同时供测试复位仲裁状态（同 DeadlinePanel / TaskbarNetView 惯例）。 */
/**
 * F7（组合根瘦身）：专注（番茄钟）域全局 handler。全部组件只做副作用/订阅、
 * 渲染 null；primary-only 的组件由 App 按窗口角色挂载（D-1：事件只 emit
 * 一次，动作/媒体指令不重复执行）。职责原居 App.tsx，按域拆出；行为与
 * 注释原样迁移。
 */
import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke, isTauri } from "../../lib/tauri";
import { useTauriEvent } from "../../lib/use-tauri-event";
import { useSettingsStore } from "../../store/settings-store";
import { useAppStore, getPomodoroControlEpoch } from "../../store/app-store";
import { createAutoSuspendArbiter } from "../../domain/auto-suspend";
import { setupPomodoroAutomation } from "../../lib/automation-engine";
import { setupPomodoroMediaLink } from "../../lib/pomodoro-media";
import { setTickActive } from "../../lib/chimes";
import { startAmbienceMediaGuard } from "../../lib/ambience";
import { subscribePresence } from "../../lib/presence-facts";

/**
 * 专注计时器的自动挂起仲裁器（C12）：游戏与空闲两路自动暂停共享同一份理由
 * 集合与控制纪元。暂停/续跑都以 `togglePomodoro` 表达（同一动作的两个方向），
 * 判定规则（用户接管 / 2h 过期 / 来源叠加去重）见 domain/auto-suspend.ts。
 *
 * 模块级单例：两个来源对的是同一个计时器，各持一份会让理由集合分裂——叠加
 * 时重复 toggle、退出一个就续跑另一个还挂着的段。导出供测试复位。
 */
export const pomodoroAutoSuspend = createAutoSuspendArbiter({
  isRunning: () => useAppStore.getState().pomodoro.isRunning,
  pause: () => {
    useAppStore.getState().togglePomodoro();
  },
  resume: () => {
    useAppStore.getState().togglePomodoro();
  },
  // 用户重置 / 停止 / 手动继续都会自增该纪元：自动暂停之后的任何接管动作
  // 都让「退出即续跑」失效（游戏暂停此前完全不看它，重置被静默吞掉）。
  readEpoch: getPomodoroControlEpoch
});

/**
 * Global 1-second ticker for the Pomodoro timer. Lives at the app level so
 * the timer keeps running even when the Pomodoro widget is hidden or on
 * another view. The store action handles session recording internally.
 *
 * A-tick failover（审计修复，二期下沉 Rust）：
 *  1. 主时钟下沉 Rust 心跳（app:heartbeat，原生线程每秒定向 widget-0 广播，
 *     事件派发不受隐藏 WebView 的 Chromium 定时器节流影响——此前副屏倒计时
 *     分钟级跳动）；
 *  2. primary 每拍回 heartbeat_ack，Rust 检测失联（>5s）后把心跳切换为全
 *     widget 窗口 + 设置窗广播，副屏接管不再依赖自身被节流的 JS interval
 *     轮询 localStorage 竞选；primary 恢复应答自动回到定向模式；
 *  3. JS interval 仅作兜底；tickPomodoro 按墙钟锚点幂等计算，双源重复触发
 *     无副作用。
 */
export function GlobalPomodoroTicker() {
  const isRunning = useAppStore((s) => s.pomodoro.isRunning);
  const tick = useAppStore((s) => s.tickPomodoro);
  /* 公共 hook（浏览器模式 no-op + 静默失败），替代手写的「动态 import →
     listen → disposed 守卫」样板——手写版漏了 .catch，浏览器开发模式每次
     开始计时都产生一条 unhandled rejection 并被记入崩溃日志（P3-9）。 */
  useTauriEvent<number>("app:heartbeat", (beat) => {
    tick(typeof beat === "number" ? beat : undefined);
    // 喂狗：Rust 以此判定 primary WebView 存活（见 lib.rs failover 注释）。
    void invoke("heartbeat_ack").catch(() => {});
  });
  /* P3：把番茄钟运行态同步给 Rust 心跳线程——没在跑时线程在 Condvar 上
     真挂起（每秒一次的原生唤醒 + 事件序列化全免），跑起来再唤醒。
     组件只在 primary 挂载，所以「谁消费心跳谁开关」。失败静默：心跳
     保持默认开启，行为不劣化。 */
  useEffect(() => {
    if (!isTauri()) return;
    void invoke("set_heartbeat_enabled", { enabled: isRunning }).catch(() => {});
  }, [isRunning]);
  useEffect(() => {
    if (!isRunning) return;
    // 兜底节拍（Rust 心跳失联且尚未 failover 的空窗期）。
    const interval = window.setInterval(tick, 1000);
    // A-1：从后台节流/睡眠恢复可见时立即重算一次，把倒计时拉回墙钟真实值。
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [isRunning, tick]);
  return null;
}

/**
 * A-tick failover 副屏/设置窗候补：二期改为纯事件驱动——Rust 检测 primary
 * 失联后把 app:heartbeat 广播到全部 widget 窗口与设置窗，本组件收到即 tick
 * （tickPomodoro 幂等，短暂双主无副作用）。primary 恢复定向投递后本窗口
 * 自然收不到心跳，无需让位协议；原先的 localStorage liveness/claim 轮询
 * 在隐藏 WebView 里会被 Chromium 节流到 ~1 次/分，接管检测本身分钟级迟到。
 */
export function StandbyPomodoroTicker() {
  const isRunning = useAppStore((s) => s.pomodoro.isRunning);
  const tick = useAppStore((s) => s.tickPomodoro);
  useTauriEvent<number>("app:heartbeat", (beat) => {
    // 读即时态而非闭包：failover 期间本窗可能刚好暂停了专注。拍号透传给
    // tickPomodoro，双主同拍完成时按拍号跨窗去重落库。
    if (useAppStore.getState().pomodoro.isRunning) tick(typeof beat === "number" ? beat : undefined);
  });
  /* primary 失联期间由本窗接管计时：用户在此窗停止专注时也要把心跳线程
     挂起（幂等 IPC，与 primary 并发表态同一值无副作用）。 */
  useEffect(() => {
    if (!isTauri()) return;
    void invoke("set_heartbeat_enabled", { enabled: isRunning }).catch(() => {});
  }, [isRunning]);
  return null;
}

/**
 * App-level "游戏时暂停" handler. Lives here (not inside the Pomodoro widget)
 * so a fullscreen game pauses the countdown even when the Pomodoro widget is
 * hidden or on another view — otherwise the timer keeps running under a
 * covered screen and records misleading durations.
 *
 * C12：本组件只报告「全屏游戏进入 / 退出」两个事实，暂停、续跑与「能否续跑」
 * 全部由 {@link pomodoroAutoSuspend} 仲裁。此前这里自持一个 `autoPaused`
 * 布尔且不看控制纪元：游戏期间用户点过「重置 / 停止」，退出游戏仍会凭空
 * 开一段新计时。
 */
export function GlobalGamePause() {
  useEffect(() => {
    if (!isTauri()) return;
    let unEnter: (() => void) | undefined;
    let unExit: (() => void) | undefined;
    let disposed = false;
    void listen<unknown>("focus:game-paused-entered", () => {
      if (!useSettingsStore.getState().general.pauseDuringGaming) return;
      pomodoroAutoSuspend.beginAutoSuspend("game");
    })
      .then((f) => {
        if (disposed) f();
        else unEnter = f;
        /* U-18：监听失败兜底，不留未处理 rejection（游戏暂停只是增强行为）。 */
      })
      .catch((err: unknown) => console.error("[focus] listen game-paused-entered failed:", err));
    void listen<unknown>("focus:game-paused-exited", () => {
      pomodoroAutoSuspend.endAutoSuspend("game");
    })
      .then((f) => {
        if (disposed) f();
        else unExit = f;
        /* U-18：监听失败兜底，不留未处理 rejection。 */
      })
      .catch((err: unknown) => console.error("[focus] listen game-paused-exited failed:", err));
    return () => {
      disposed = true;
      unEnter?.();
      unExit?.();
    };
  }, []);
  return null;
}

/** §4.6 空闲打断阈值：无键鼠输入达到该秒数（且"空闲时暂停"开启）时暂停专注。 */
const IDLE_PAUSE_SECS = 5 * 60;

/**
 * §4.6 presence「空闲时暂停」handler：与 GlobalGamePause 同型——只报告
 * 「空闲理由进入 / 退出」。空闲秒数越过阈值即登记理由（Rust 侧 Idle 稳态每
 * 30s 重发一次快照，理由集合天然去重，重复登记不会重复暂停）；恢复 active
 * 注销理由，是否续跑由仲裁器判定（用户接管 / 2h 过期见
 * `AUTO_RESUME_MAX_MS`）。
 *
 * F8-03：自动续跑必须只在「用户没动过表」时发生。此前 `autoPaused` 是纯
 * 局部标记，自动暂停期间点「重置 / 停止」都不清它——用户刚重置，下一拍
 * （≤1s）presence 翻 active 就自动开新段，重置被静默吞掉。控制纪元的采样
 * 与比对现在收在仲裁器里（游戏暂停同享）。
 */
export function GlobalIdlePause() {
  useEffect(() => {
    if (!isTauri()) return;
    const un = subscribePresence((p) => {
      if (p.state === "idle") {
        if (!useSettingsStore.getState().general.pauseWhenIdle || p.idleSecs < IDLE_PAUSE_SECS) return;
        pomodoroAutoSuspend.beginAutoSuspend("idle");
      } else if (p.state === "active") {
        pomodoroAutoSuspend.endAutoSuspend("idle");
      }
    });
    return un;
  }, []);
  return null;
}

/**/
export function GlobalActivityGate() {
  useEffect(() => {
    const un = subscribePresence((p) => {
      if (p.state !== "active") return;
      const st = useAppStore.getState();
      if (!st.pomodoro.awaitingActivity || st.pomodoro.isRunning) return;
      if (!st.togglePomodoro()) st.clearAwaitingActivity();
    });
    return un;
  }, []);
  return null;
}

/**/
export function PomodoroAutomationHost() {
  useEffect(() => setupPomodoroAutomation(), []);
  useEffect(() => setupPomodoroMediaLink(), []);
  return null;
}

/**/
export function AmbienceMediaGuard() {
  useEffect(() => startAmbienceMediaGuard(), []);
  return null;
}

/**/
export function FocusTickPlayer() {
  const tickSound = useSettingsStore((s) => s.notifications.pomodoroTickSound ?? "none");
  const tickVolume = useSettingsStore((s) => s.notifications.pomodoroTickVolume ?? 50);
  const isRunning = useAppStore((s) => s.pomodoro.isRunning);
  const mode = useAppStore((s) => s.pomodoro.mode);
  useEffect(() => {
    const active = isRunning && mode === "focus" && tickSound !== "none";
    setTickActive(tickSound, tickVolume / 100, active);
    return () => setTickActive("none", 0, false);
  }, [tickSound, tickVolume, isRunning, mode]);
  return null;
}
