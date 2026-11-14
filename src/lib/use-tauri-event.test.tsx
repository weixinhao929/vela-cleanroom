/**
 * `useTauriEvent` · FF-12：handler 不得在渲染期写进 ref。
 *
 * 旧实现 `handlerRef.current = handler` 在渲染阶段赋值，违反项目「React
 * 渲染期零副作用」约定：并发渲染下**被丢弃/重放**的渲染（transition 里挂起、
 * 被更高优先级更新打断）会把从未提交过的闭包写进 ref，而事件回调随后读到
 * 的正是这个闭包——回调看到的状态与屏幕上已提交的 UI 不一致。
 *
 * 这里用一个「过渡中挂起」的渲染直接复现该场景：挂起的那一次渲染不会提交，
 * 事件必须仍然回调**上一次已提交**的 handler。改回渲染期赋值本用例即红。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Suspense, act, startTransition } from "react";
import { cleanup, render } from "@testing-library/react";

const handlers = new Map<string, Array<(p: unknown) => void>>();
const listenMock = vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
  const wrapper = (p: unknown) => cb({ payload: p });
  handlers.set(event, [...(handlers.get(event) ?? []), wrapper]);
  return () => {
    handlers.set(
      event,
      (handlers.get(event) ?? []).filter((f) => f !== wrapper)
    );
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: (e: { payload: unknown }) => void) => listenMock(event, cb)
}));
vi.mock("./tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./tauri")>();
  return { ...mod, isTauri: () => true };
});

import { useTauriEvent } from "./use-tauri-event";

const EVENT = "ff12:probe";

/** 派发一条事件给所有已注册监听（含 act 包裹，避免 React 警告）。 */
function emit(payload: unknown): void {
  act(() => {
    for (const fn of handlers.get(EVENT) ?? []) fn(payload);
  });
}

/** 等动态 import → listen 的订阅落地。 */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function Probe({ handler }: { handler: (p: unknown) => void }) {
  useTauriEvent<unknown>(EVENT, handler);
  return null;
}

/** 可挂起的探针：`hang` 为真时本次渲染抛 promise（渲染不提交）。 */
function Gate({ hang, handler }: { hang: boolean; handler: (p: unknown) => void }) {
  useTauriEvent<unknown>(EVENT, handler);
  if (hang) throw new Promise<void>((resolve) => (releaseCommit = resolve));
  return <span>committed</span>;
}
let releaseCommit: (() => void) | undefined;

beforeEach(() => {
  handlers.clear();
  listenMock.mockClear();
  releaseCommit = undefined;
});

afterEach(() => {
  cleanup();
  handlers.clear();
});

describe("useTauriEvent · FF-12 渲染期零副作用", () => {
  it("事件回调取最新已提交 handler；handler 身份变化不重订阅", async () => {
    const a = vi.fn();
    const b = vi.fn();
    const view = render(<Probe handler={a} />);
    await settle();
    expect(handlers.get(EVENT)).toHaveLength(1);

    emit("first");
    expect(a).toHaveBeenCalledWith("first");

    view.rerender(<Probe handler={b} />);
    await settle();
    emit("second");
    expect(b).toHaveBeenCalledWith("second");
    expect(a).toHaveBeenCalledTimes(1);
    // 回调身份变化不重建订阅（原样板的反复解绑/重绑不回来了）。
    expect(handlers.get(EVENT)).toHaveLength(1);
  });

  it("被丢弃的渲染（过渡中挂起）不污染 ref：事件仍回调已提交的 handler", async () => {
    const committed = vi.fn();
    const discarded = vi.fn();
    const view = render(
      <Suspense fallback={<span>loading</span>}>
        <Gate hang={false} handler={committed} />
      </Suspense>
    );
    await settle();
    expect(handlers.get(EVENT)).toHaveLength(1);

    // 过渡里挂起：本次渲染被丢弃，屏幕上仍是已提交的 committed 版本。
    await act(async () => {
      startTransition(() => {
        view.rerender(
          <Suspense fallback={<span>loading</span>}>
            <Gate hang={true} handler={discarded} />
          </Suspense>
        );
      });
    });
    expect(view.container.textContent).toBe("committed");

    emit("during-suspense");
    expect(discarded).not.toHaveBeenCalled();
    expect(committed).toHaveBeenCalledWith("during-suspense");

    // 放行挂起的渲染，避免 act 环境残留。
    const release = releaseCommit;
    await act(async () => {
      release?.();
    });
  });

  it("卸载后退订：后续事件不再触达 handler", async () => {
    const fn = vi.fn();
    const view = render(<Probe handler={fn} />);
    await settle();
    expect(handlers.get(EVENT)).toHaveLength(1);

    view.unmount();
    expect(handlers.get(EVENT) ?? []).toHaveLength(0);
    emit("after-unmount");
    expect(fn).not.toHaveBeenCalled();
  });
});
