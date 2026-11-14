import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { useSettingsStore } from "../store/settings-store";
import { isTauri } from "./tauri";
import { createAutoSuspendArbiter, type AutoSuspendArbiter } from "../domain/auto-suspend";

/**
 * 全屏应用（游戏）接管屏幕时自动暂停计时器，退出全屏后恢复倒计时。
 * 保证用户不在桌面前时计时诚实；由「游戏时暂停」设置
 * （`general.pauseDuringGaming`）门控。
 *
 * C12：本 hook 只报告「游戏进入 / 退出」两个事实，暂停与续跑交给每个调用方
 * 私有的 {@link AutoSuspendArbiter}——理由集合、控制纪元采样与 2h 过期规则
 * 只写在 domain/auto-suspend.ts 一处（app 级的 GlobalGamePause 走同一套，
 * 只是仲裁的是番茄钟而不是本 hook 的目标计时器）。
 *
 * `isRunning`/`toggle` 经 ref 每次渲染同步（P2 修复：此前只在挂载时赋值
 * 一次会拿到过期闭包），hook 因此永不重订阅原生事件通道。
 *
 * @param opts - `isRunning`：读取计时是否运行中（实时调用）；`toggle`：
 *                切换运行状态（暂停/恢复都靠它）；`readEpoch`（可选）：目标
 *                计时器的控制纪元读取器，用于「自动暂停后用户是否接管过」
 *                的判定，缺省视为目标无纪元语义（只保留「已在运行就不反向
 *                toggle」这道守卫）。
 * @returns 无（副作用型 hook）；浏览器模式为 no-op。
 * @throws 无（listen 失败静默忽略）。
 *
 * @example
 * ```tsx
 * useGamePause({ isRunning: () => pomodoro.isRunning, toggle: () => togglePomodoro() });
 * ```
 */
export function useGamePause(opts: { isRunning: () => boolean; toggle: () => void; readEpoch?: () => number }) {
  // P2（审计修复）：refs 此前只在挂载 effect 里赋值一次——注释声称
  // "Keep the latest callbacks in refs"，实际之后传入的新闭包永不更新，
  // 任何按直觉传普通箭头函数的调用方都会拿到过期状态。改为每次渲染同步。
  const isRunningRef = useRef(opts.isRunning);
  const toggleRef = useRef(opts.toggle);
  const readEpochRef = useRef(opts.readEpoch);
  isRunningRef.current = opts.isRunning;
  toggleRef.current = opts.toggle;
  readEpochRef.current = opts.readEpoch;

  /* 仲裁器随组件生命周期存在（每实例一份：多实例各有自己的计时器），端口
     经 ref 现读，因此不会因为 prop 换新闭包而重建。 */
  const arbiterRef = useRef<AutoSuspendArbiter | null>(null);
  if (arbiterRef.current === null) {
    arbiterRef.current = createAutoSuspendArbiter({
      isRunning: () => isRunningRef.current(),
      pause: () => toggleRef.current(),
      resume: () => toggleRef.current(),
      readEpoch: () => (readEpochRef.current ? readEpochRef.current() : 0)
    });
  }
  const arbiter = arbiterRef.current;

  useEffect(() => {
    if (!isTauri()) return;

    let unEnter: (() => void) | undefined;
    let unExit: (() => void) | undefined;
    let disposed = false;

    void listen<unknown>("focus:game-paused-entered", () => {
      if (!useSettingsStore.getState().general.pauseDuringGaming) return;
      arbiter.beginAutoSuspend("game");
    })
      .then((f) => {
        if (disposed) f();
        else unEnter = f;
      })
      /* MF-2（U-18 孤例收口）：监听注册失败不留未处理 rejection（同款样板
         focus.tsx/notify.tsx 均有，此处此前是全仓手写链里唯一漏网）。 */
      .catch((err: unknown) => console.error("[game-pause] listen entered failed:", err));
    void listen<unknown>("focus:game-paused-exited", () => {
      arbiter.endAutoSuspend("game");
    })
      .then((f) => {
        if (disposed) f();
        else unExit = f;
      })
      .catch((err: unknown) => console.error("[game-pause] listen exited failed:", err));

    return () => {
      disposed = true;
      unEnter?.();
      unExit?.();
    };
    // arbiter 由 useRef 惰性创建后引用恒定，重订阅只会重挂原生通道。
  }, [arbiter]);
}
