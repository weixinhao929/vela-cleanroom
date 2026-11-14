/**
 * 内容宿主共享模块（卡片 / 编组 / 悬浮球展开面板）的行为回归。
 *
 * 锁定的都是「三份手抄时代容易改漏一处」的点：
 *  - 溢出判定的容差（滚到底差 1px 内不再挂渐隐）；
 *  - 观察面 = 盒子 + **内容根**，内容根替换后必须断开重挂；
 *  - 卸载清理（两个观察者都要断开，否则卡片删掉后仍在同步 DOM）；
 *  - jsdom 无 `ResizeObserver` 的降级（不挂观察者、不做首次同步，但 onScroll
 *    的 `sync` 照常可用）；
 *  - 尺寸档宿主属性与 `resolveWidgetSize` 的边界一一对应。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";
import { render } from "@testing-library/react";

import {
  contentHostSizeAttrs,
  contentOverflows,
  MORE_BELOW_CLASS,
  syncContentOverflow,
  useContentHost
} from "./use-content-host";
import { resolveWidgetSize } from "./widget-size";

/* 手写观察者替身：真机由浏览器回调，这里由用例显式 fire，避免异步抖动。 */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  observed: Element[] = [];
  disconnected = false;
  constructor(readonly cb: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(el: Element) {
    if (!this.observed.includes(el)) this.observed.push(el);
  }
  unobserve(el: Element) {
    this.observed = this.observed.filter((x) => x !== el);
  }
  disconnect() {
    this.disconnected = true;
    this.observed = [];
  }
  fire() {
    this.cb([], this as unknown as ResizeObserver);
  }
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = [];
  disconnected = false;
  constructor(readonly cb: MutationCallback) {
    FakeMutationObserver.instances.push(this);
  }
  observe() {}
  disconnect() {
    this.disconnected = true;
  }
  fire() {
    this.cb([], this as unknown as MutationObserver);
  }
}

/** jsdom 的滚动几何恒为 0 且只读：按用例注入。 */
function setMetrics(el: HTMLElement, metrics: { scrollTop?: number; clientHeight?: number; scrollHeight?: number }) {
  for (const [key, value] of Object.entries(metrics)) {
    Object.defineProperty(el, key, { configurable: true, writable: true, value });
  }
}

function Host({ resetKey, className }: { resetKey?: unknown; className?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const sync = useContentHost(ref, { resetKey, className });
  return (
    <div className="host" data-testid="host" ref={ref} onScroll={sync}>
      <div data-testid="content" />
    </div>
  );
}

beforeEach(() => {
  FakeResizeObserver.instances = [];
  FakeMutationObserver.instances = [];
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("MutationObserver", FakeMutationObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("contentOverflows", () => {
  it("null / 空盒子不算溢出", () => {
    expect(contentOverflows(null)).toBe(false);
    expect(contentOverflows({ scrollTop: 0, clientHeight: 0, scrollHeight: 0 })).toBe(false);
  });

  it("底部之外还有内容才算溢出", () => {
    expect(contentOverflows({ scrollTop: 0, clientHeight: 100, scrollHeight: 160 })).toBe(true);
    expect(contentOverflows({ scrollTop: 60, clientHeight: 100, scrollHeight: 160 })).toBe(false);
  });

  it("1px 容差：滚到底差一点不算溢出，epsilon=0 时才严格比较", () => {
    const nearBottom = { scrollTop: 59, clientHeight: 100, scrollHeight: 160 };
    expect(contentOverflows(nearBottom)).toBe(false);
    expect(contentOverflows(nearBottom, 0)).toBe(true);
  });
});

describe("syncContentOverflow", () => {
  it("按判定结果增删渐隐类并返回是否溢出", () => {
    const el = document.createElement("div");
    setMetrics(el, { scrollTop: 0, clientHeight: 100, scrollHeight: 200 });
    expect(syncContentOverflow(el)).toBe(true);
    expect(el.classList.contains(MORE_BELOW_CLASS)).toBe(true);

    setMetrics(el, { scrollTop: 100 });
    expect(syncContentOverflow(el)).toBe(false);
    expect(el.classList.contains(MORE_BELOW_CLASS)).toBe(false);
  });

  it("支持自定义类名；null 宿主不抛错", () => {
    const el = document.createElement("div");
    setMetrics(el, { scrollTop: 0, clientHeight: 10, scrollHeight: 20 });
    syncContentOverflow(el, { className: "custom-more" });
    expect(el.classList.contains("custom-more")).toBe(true);
    expect(el.classList.contains(MORE_BELOW_CLASS)).toBe(false);
    expect(syncContentOverflow(null)).toBe(false);
  });
});

describe("useContentHost", () => {
  it("观察盒子 + 内容根，挂载即同步一次", () => {
    const view = render(<Host />);
    const host = view.getByTestId("host");
    const content = view.getByTestId("content");
    setMetrics(host, { scrollTop: 0, clientHeight: 100, scrollHeight: 220 });

    expect(FakeResizeObserver.instances).toHaveLength(1);
    const ro = FakeResizeObserver.instances[0];
    expect(ro.observed).toEqual([host, content]);

    /* 挂载时的首次同步已按（当时的）滚动几何判定：这里是 0 高内容，无非议；
       尺寸变化后由 RO 回调重判。 */
    ro.fire();
    expect(host.classList.contains(MORE_BELOW_CLASS)).toBe(true);
  });

  it("尺寸变化 → 滚到底 → 渐隐消失", () => {
    const view = render(<Host />);
    const host = view.getByTestId("host");
    setMetrics(host, { scrollTop: 0, clientHeight: 100, scrollHeight: 220 });
    const ro = FakeResizeObserver.instances[0];

    ro.fire();
    expect(host.classList.contains(MORE_BELOW_CLASS)).toBe(true);

    setMetrics(host, { scrollTop: 120 });
    ro.fire();
    expect(host.classList.contains(MORE_BELOW_CLASS)).toBe(false);
  });

  it("内容根被替换（Suspense 换 chunk）→ 断开重挂到新内容根", () => {
    const view = render(<Host />);
    const host = view.getByTestId("host");
    const ro = FakeResizeObserver.instances[0];
    const mo = FakeMutationObserver.instances[0];
    const before = view.getByTestId("content");

    const after = document.createElement("section");
    host.replaceChild(after, before);
    setMetrics(host, { scrollTop: 0, clientHeight: 50, scrollHeight: 90 });
    mo.fire();

    /* 旧内容根不再被观察：一次 disconnect 后重新 observe(盒子) + observe(新根)。 */
    expect(ro.observed).toEqual([host, after]);
    expect(host.classList.contains(MORE_BELOW_CLASS)).toBe(true);
  });

  it("内容根未变时不重挂（只补一次同步）", () => {
    const view = render(<Host />);
    const host = view.getByTestId("host");
    const ro = FakeResizeObserver.instances[0];
    const mo = FakeMutationObserver.instances[0];
    const content = view.getByTestId("content");

    /* 追加兄弟节点：firstElementChild 不变，观察面不该动。 */
    host.appendChild(document.createElement("span"));
    setMetrics(host, { scrollTop: 0, clientHeight: 100, scrollHeight: 140 });
    mo.fire();

    expect(ro.disconnected).toBe(false);
    expect(ro.observed).toEqual([host, content]);
    expect(host.classList.contains(MORE_BELOW_CLASS)).toBe(true);
  });

  it("卸载时两个观察者都断开", () => {
    const view = render(<Host />);
    const ro = FakeResizeObserver.instances[0];
    const mo = FakeMutationObserver.instances[0];
    view.unmount();
    expect(ro.disconnected).toBe(true);
    expect(mo.disconnected).toBe(true);
  });

  it("resetKey 变化即重挂观察者（切成员）", () => {
    const view = render(<Host resetKey="a" />);
    const first = FakeResizeObserver.instances[0];
    view.rerender(<Host resetKey="b" />);
    const second = FakeResizeObserver.instances[1];

    expect(first.disconnected).toBe(true);
    expect(second).toBeDefined();
    expect(second.observed).toEqual([view.getByTestId("host"), view.getByTestId("content")]);
  });

  it("无 ResizeObserver（jsdom）时不挂观察者、不做首次同步，sync 仍可手动调用", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const view = render(<Host />);
    const host = view.getByTestId("host");
    expect(FakeResizeObserver.instances).toHaveLength(0);
    expect(FakeMutationObserver.instances).toHaveLength(0);

    setMetrics(host, { scrollTop: 0, clientHeight: 100, scrollHeight: 180 });
    expect(host.classList.contains(MORE_BELOW_CLASS)).toBe(false);

    /* onScroll 直连 sync：降级环境里滚动照样能刷新渐隐状态。 */
    view.getByTestId("host").dispatchEvent(new Event("scroll"));
    expect(host.classList.contains(MORE_BELOW_CLASS)).toBe(true);
  });
});

describe("contentHostSizeAttrs", () => {
  it("把尺寸档翻译成宿主属性（含 compact 的字符串化与缺省）", () => {
    expect(contentHostSizeAttrs(resolveWidgetSize(180, 160))).toEqual({
      "data-wsize": "sm",
      "data-waxis": "square",
      "data-compact": "true"
    });
    expect(contentHostSizeAttrs(resolveWidgetSize(560, 60))).toEqual({
      "data-wsize": "xs",
      "data-waxis": "wide",
      "data-compact": "true"
    });
    expect(contentHostSizeAttrs(resolveWidgetSize(420, 460))).toEqual({
      "data-wsize": "lg",
      "data-waxis": "square",
      "data-compact": undefined
    });
  });
});
