import { useEffect, useLayoutEffect, useRef } from "react";
import { isTauri } from "./tauri";

/**
 * `@tauri-apps/api/event` 的模块级单次导入（Promise 也只求值一次）。
 *
 * 为什么不让每个订阅各 `import()` 一次：同一轮挂载里多个 `useTauriEvent`
 * 会并发发起同一个 specifier 的动态导入，Vite 的依赖预打包下第二个调用可能
 * 拿到**另一份**模块实例（测试里表现为绕过 `vi.mock`、落到真实实现并抛
 * `transformCallback is not a function`，订阅静默丢失）。缓存后只有一次解析，
 * 顺带省掉每次挂载的解析开销。
 */
let eventApi: Promise<typeof import("@tauri-apps/api/event")> | null = null;
function loadEventApi(): Promise<typeof import("@tauri-apps/api/event")> {
  eventApi ??= import("@tauri-apps/api/event");
  return eventApi;
}

/**
 * 订阅 Tauri 事件；浏览器开发模式下为 no-op。
 *
 * 模块职责：统一收口各组件手写的「动态 import → listen → disposed/unlisten
 * 守卫」样板（适配器模式）。卸载后才到达的订阅会立即被取消，动态导入失败
 * 静默忽略。
 *
 * handler 经 ref 持有，始终为**已提交**渲染的闭包——回调身份变化不会触发
 * 重订阅（原样板中依赖数组里塞业务 id 导致的反复解绑/重绑随之消失）。
 *
 * FF-12：ref 的写入放在 `useLayoutEffect`，**不在渲染期**。项目约定「React
 * 渲染期零副作用」：并发渲染下被丢弃或重放的渲染可能把从未提交的闭包写进
 * ref，事件回调于是读到与已提交 UI 不一致的状态；StrictMode 双跑也会与单跑
 * 不一致。layout effect 在 DOM 提交后同步执行（早于绘制、也早于任何事件
 * 派发），语义与原意图相同但只作用于提交结果（`CommandPalette` 同款写法）。
 *
 * @typeParam T - 事件负载类型（与 Rust 侧 `emit` 的 JSON 结构对应）。
 * @param event - Tauri 事件名；变更时自动退订旧事件、订阅新事件。
 * @param handler - 收到事件的同步回调，每次派发取最新**已提交**闭包。
 * @returns 无（副作用型 hook）。
 * @throws 无（listen 失败仅静默忽略——桌面端缺失属正常场景）。
 *
 * @example
 * ```tsx
 * useTauriEvent<{ instanceId: string }>("tray:taskbar-enabled", (p) => {
 *   if (p.instanceId === id) reload();
 * });
 * ```
 */
export function useTauriEvent<T = unknown>(event: string, handler: (payload: T) => void): void {
  const handlerRef = useRef(handler);
  useLayoutEffect(() => {
    handlerRef.current = handler;
  }, [handler]);
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void loadEventApi()
      .then(({ listen }) => listen<T>(event, (e) => handlerRef.current(e.payload)))
      .then((f) => {
        if (disposed) f();
        else unlisten = f;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [event]);
}
