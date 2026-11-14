/**
 * Tauri API 测试替身工厂（P3）。
 *
 * 各测试文件此前各写一份 `vi.mock("@tauri-apps/api/core", () => ({ invoke: … }))`
 * 与 event mock；同一能力换命令名就要全仓改。这里收敛三类工厂：
 *
 *   1. `coreMock` / `noopCoreMock` —— 替换 `@tauri-apps/api/core`；
 *   2. `eventMock`               —— 替换 `@tauri-apps/api/event`；
 *   3. `tauriModuleMock`         —— 替换 `lib/tauri` 的 isTauri / invoke /
 *      currentWindowLabel 等常用导出（可选合并原模块，等价 `...mod` 写法）。
 *
 * 用法：
 *
 *   vi.mock("@tauri-apps/api/core", async () => (await import("../../test/tauri-mock")).coreMock());
 *   vi.mock("@tauri-apps/api/event", async () => (await import("../../test/tauri-mock")).eventMock());
 *
 *   // 合并原模块（等价 `{ ...mod, isTauri: () => true }`）
 *   vi.mock("../../lib/tauri", async (importOriginal) =>
 *     (await import("../../test/tauri-mock")).tauriModuleMock(importOriginal, { isTauri: true })
 *   );
 *   // 最小替身（等价 `() => ({ isTauri: () => false, invoke: async () => null })`）
 *   vi.mock("../lib/tauri", async () => (await import("../../test/tauri-mock")).tauriModuleMock());
 *
 * 注意 `vi.mock` 工厂会被提升到文件顶部，**必须**用动态 import 取本模块，
 * 不能先 `import { coreMock }` 再在工厂里引用（会触发 TDZ / 未定义）。
 * `importOriginal` 是工厂入参，透传进来即可——本模块**不能**自己
 * `import("../lib/tauri")`：vi.mock 注册后该路径在本模块内也会解析成 mock 自身。
 *
 * 需要断言 invoke 调用、或用可变的 hoisted spy 的用例，仍自建 `vi.hoisted` spy 并
 * 以 `invoke:` 注入；本工厂只收敛「默认静默」的样板，不改变各测试的断言方式。
 *
 * **工厂必须是同步的时候**：`lib/tauri` 的 `invoke` 内部是
 * `await import("@tauri-apps/api/core")`。若某个用例在**假定时器**下断言
 * 「命令在超时之前已经发出」（如 `pending-ingest.test.ts` 的 10s 超时回归），
 * 异步工厂会让这次动态 import 排到超时之后，命令看起来从没发出过。这类文件
 * 先把适配器取进 `vi.hoisted`，工厂只做同步调用：
 *
 *   const { tauriMock, invoke } = await vi.hoisted(async () => ({
 *     tauriMock: await import("../../test/tauri-mock"),
 *     invoke: vi.fn()
 *   }));
 *   vi.mock("@tauri-apps/api/core", () => tauriMock.coreMock((c, a) => invoke(c, a)));
 */
import { vi } from "vitest";

type InvokeImpl = (cmd: string, args?: Record<string, unknown>) => unknown;

/** `@tauri-apps/api/core` 的最小替身：invoke 默认返回 null。 */
export function coreMock(impl: InvokeImpl = async () => null) {
  return { invoke: vi.fn(impl) };
}

/**
 * 语义显式的静默 core 替身（≡ `coreMock()`）：本用例不关心 IPC 返回值，
 * 也不断言调用次数。与 `coreMock(async () => null)` 完全等价，只是读起来一眼
 * 看得出「这里只是把 IPC 门堵上」。
 */
export function noopCoreMock() {
  return coreMock();
}

type TauriEvent = { event: string; id: number; payload: unknown };
export type EventHandler = (event: TauriEvent) => void;

/**
 * `@tauri-apps/api/event` 的最小替身：listen 登记、emit 按事件名回放。
 * 返回的 `listeners` 可直接用于测试内触发（等价于真实事件到达）。
 */
export function eventMock() {
  const listeners = new Map<string, Set<EventHandler>>();

  const listen = vi.fn(async (name: string, cb: EventHandler) => {
    let set = listeners.get(name);
    if (!set) {
      set = new Set();
      listeners.set(name, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  });

  const emit = vi.fn(async (name: string, payload?: unknown) => {
    for (const cb of [...(listeners.get(name) ?? [])]) cb({ event: name, id: 0, payload });
  });

  const once = vi.fn(async (name: string, cb: EventHandler) => {
    const handle: { off?: () => void } = {};
    handle.off = await listen(name, (e) => {
      handle.off?.();
      cb(e);
    });
    return () => handle.off?.();
  });

  return { listen, emit, once, emitTo: vi.fn(async () => {}), listeners };
}

/* ---------------------------- lib/tauri 模块替身 ---------------------------- */

/**
 * `vi.mock` 工厂收到的 `importOriginal`（Vitest 注入）：取未被 mock 的原模块。
 * 泛型参数只为让调用侧 `importOriginal<typeof import(".../lib/tauri")>()` 的自
 * 定义写法继续成立。
 */
type TauriImportOriginal = () => Record<string, unknown> | Promise<Record<string, unknown>>;

type TauriModuleMockOptions = {
  /** 本窗是否运行在 Tauri 运行时（默认 false，与 jsdom 现状一致）。 */
  isTauri?: boolean;
  /**
   * `invoke` 实现。**原样透传**（不再包一层 `vi.fn`），因此既可直接给
   * hoisted spy，也可给 `(cmd, args) => h.invokeMock(cmd, args)` 这类晚期绑定
   * 的转发器，spy 身份与重置时机都不变。
   *
   * 省略时：合并模式保留原实现（非 Tauri 下 reject，与现状一致）；
   * 最小模式给 `vi.fn(async () => null)`（与手写 `invoke: vi.fn(async () => null)` 等价）。
   */
  invoke?: InvokeImpl;
  /**
   * `currentWindowLabel()` 的返回值。省略时：合并模式不覆盖（保留原实现，
   * jsdom 下本就是 null）；最小模式导出 `() => null`。
   */
  label?: string | null;
  /**
   * 额外导出覆盖，如 `invokeWithTimeout`、`usePrimaryWidgetWindow`。
   *
   * 注意 `invokeWithTimeout` 是包装器：它内部引用的是模块内的**原始** invoke，
   * 换掉 `invoke` 替不到它——需要改道时显式传 `{ invokeWithTimeout: … }`。
   */
  extra?: Record<string, unknown>;
};

/**
 * `lib/tauri` 测试替身（两种调用形态）：
 *
 * - `tauriModuleMock(opts)`：最小替身，只有 isTauri / invoke / currentWindowLabel；
 * - `tauriModuleMock(importOriginal, opts)`：以原模块为底再覆盖，等价
 *   `{ ...mod, isTauri: () => x }`，保留 resolvePrimaryWidget 等其余真实导出。
 *
 * 两种形态都返回 Promise，可直接作为 `vi.mock` 工厂的返回值。
 */
export function tauriModuleMock(opts?: TauriModuleMockOptions): Promise<Record<string, unknown>>;
export function tauriModuleMock(
  importOriginal: TauriImportOriginal,
  opts?: TauriModuleMockOptions
): Promise<Record<string, unknown>>;
export async function tauriModuleMock(
  source?: TauriImportOriginal | TauriModuleMockOptions,
  maybeOpts?: TauriModuleMockOptions
): Promise<Record<string, unknown>> {
  let importOriginal: TauriImportOriginal | undefined;
  let opts: TauriModuleMockOptions;
  if (typeof source === "function") {
    importOriginal = source;
    opts = maybeOpts ?? {};
  } else {
    opts = source ?? {};
  }

  const merged: Record<string, unknown> = importOriginal ? { ...(await importOriginal()) } : {};

  merged.isTauri = () => opts.isTauri ?? false;

  const invoke = opts.invoke ?? (importOriginal ? undefined : vi.fn(async () => null));
  if (invoke) merged.invoke = invoke;

  if (opts.label !== undefined) {
    merged.currentWindowLabel = () => opts.label ?? null;
  } else if (!importOriginal) {
    merged.currentWindowLabel = () => null;
  }

  if (opts.extra) Object.assign(merged, opts.extra);

  return merged;
}
