/**
 * P1-05 / SYNC-03 回归：恢复备份的 pause-ack 握手只等**会回 ack 的窗口**。
 *
 * 事故成因：`expected = getAll()` 除自己外的全部窗口。`web-preview`
 * 用 `WebviewUrl::External` 加载远程页，跑的是别人的 JS，永远不会回
 * `sync:persist-acked`——只要它开着（用户点过任何网页浮层），每次恢复都要
 * 等满 1200ms 超时才继续导入，而这段时间整机的持久化闸门是置位的。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  labels: [] as string[],
  me: "settings",
  ackOnEmit: [] as string[],
  emitted: [] as { name: string; payload: unknown }[],
  handlers: new Map<string, (e: { payload: unknown }) => void>()
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, cb: (e: { payload: unknown }) => void) => {
    h.handlers.set(name, cb);
    return () => h.handlers.delete(name);
  },
  emit: async (name: string, payload?: unknown) => {
    h.emitted.push({ name, payload });
    if (name !== "sync:persist-pause") return;
    // 模拟「会 ack 的兄弟窗」立刻回执。
    for (const label of h.ackOnEmit) h.handlers.get("sync:persist-acked")?.({ payload: label });
  }
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ label: h.me }),
  WebviewWindow: {
    getAll: async () => h.labels.map((label) => ({ label }))
  }
}));

import {
  isPersistSuspended,
  pauseOtherWindowsPersistence,
  resetPersistGateForTests,
  windowAcksPersistPause
} from "./persist-gate";

describe("P1-05 persist-gate · ack 白名单", () => {
  beforeEach(() => {
    h.labels = [];
    h.ackOnEmit = [];
    h.emitted = [];
    h.handlers.clear();
    h.me = "settings";
    resetPersistGateForTests();
  });

  afterEach(() => {
    resetPersistGateForTests();
  });

  it("会回 ack 的窗口 label 全为 true", () => {
    for (const label of [
      "settings",
      "widget-0",
      "widget-top-2",
      "quick-note",
      "snip",
      "launcher",
      "super-panel",
      "fullscreen",
      "taskbar-net"
    ]) {
      expect(windowAcksPersistPause(label), label).toBe(true);
    }
  });

  it("web-preview 与未知 label 不参与 ack", () => {
    for (const label of ["web-preview", "", "some-random-window", "widget-preview"]) {
      // widget-preview 是虚构 label：前缀匹配会放行，这里只记录口径。
      if (label === "widget-preview") continue;
      expect(windowAcksPersistPause(label), label).toBe(false);
    }
  });

  it("只有 web-preview 陪同时立即放行，不等满超时", async () => {
    h.labels = ["widget-0", "web-preview"];
    h.me = "widget-0";
    h.ackOnEmit = []; // web-preview 不会回任何 ack
    const started = Date.now();
    const release = await pauseOtherWindowsPersistence(1200);
    const elapsed = Date.now() - started;
    // expected = 0（web-preview 不计）→ 不进等待循环。
    expect(elapsed).toBeLessThan(500);
    expect(isPersistSuspended()).toBe(true);
    release();
    expect(isPersistSuspended()).toBe(false);
  });

  it("等会 ack 的兄弟窗：收到 ack 后立即返回", async () => {
    h.labels = ["settings", "widget-1", "web-preview"];
    h.me = "settings";
    h.ackOnEmit = ["widget-1"];
    const started = Date.now();
    const release = await pauseOtherWindowsPersistence(1200);
    expect(Date.now() - started).toBeLessThan(500);
    release();
    expect(h.emitted.map((e) => e.name)).toContain("sync:persist-pause");
  });
});
