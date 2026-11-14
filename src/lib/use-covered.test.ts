import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  label: "widget-0",
  tauri: true,
  onPresence: null as null | ((e: { payload?: { covered?: boolean } }) => void)
}));

vi.mock("./tauri", () => ({
  currentWindowLabel: () => state.label,
  isTauri: () => state.tauri,
  invoke: () => Promise.resolve(null)
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (_name: string, cb: (e: { payload?: { covered?: boolean } }) => void) => {
    state.onPresence = cb;
    return Promise.resolve(() => {
      state.onPresence = null;
    });
  }
}));

beforeEach(() => {
  vi.resetModules();
  state.label = "widget-0";
  state.tauri = true;
  state.onPresence = null;
});

describe("use-covered 合并遮挡门", () => {
  it("层隐藏（layer-fade）与 presence covered 同权，翻转只通知一次", async () => {
    const m = await import("./use-covered");
    const seen: boolean[] = [];
    const off = m.subscribeCoveredChange((v) => seen.push(v));

    expect(m.coveredTickGate()).toBe(false);
    m.setLayerHidden(true);
    expect(m.coveredTickGate()).toBe(true);
    expect(m.isOccluded()).toBe(true);
    m.setLayerHidden(true);
    expect(seen).toEqual([true]);

    m.setLayerHidden(false);
    expect(m.coveredTickGate()).toBe(false);
    expect(seen).toEqual([true, false]);
    off();
  });

  it("presence covered 在 widget-* 画布窗生效，退出即时恢复", async () => {
    const m = await import("./use-covered");
    expect(m.coveredTickGate()).toBe(false);
    expect(state.onPresence).toBeTypeOf("function");

    state.onPresence?.({ payload: { covered: true } });
    expect(m.coveredTickGate()).toBe(true);
    state.onPresence?.({ payload: { covered: false } });
    expect(m.coveredTickGate()).toBe(false);
  });

  it("widget-top / 普通窗口不吃 presence covered，但层隐藏仍生效", async () => {
    state.label = "widget-top-0";
    const m = await import("./use-covered");
    m.coveredTickGate();
    state.onPresence?.({ payload: { covered: true } });
    expect(m.coveredTickGate()).toBe(false);

    m.setLayerHidden(true);
    expect(m.coveredTickGate()).toBe(true);
  });

  /* F9-11：设置窗（gateApplies=false）也要能读到**原始** covered——许可证
     粒子画布的 rAF 靠它停帧，而它不经过 coveredTickGate。 */
  it("非 widget 窗可读原始 presence covered（遮挡门仍不生效）", async () => {
    state.label = "settings";
    const m = await import("./use-covered");
    const occ = await import("./occlusion");
    m.ensureCoveredWatching();
    expect(state.onPresence).toBeTypeOf("function");

    state.onPresence?.({ payload: { covered: true } });
    expect(occ.isPresenceCovered()).toBe(true);
    expect(occ.isOccluded()).toBe(false); // gateApplies=false：门不变
    state.onPresence?.({ payload: { covered: false } });
    expect(occ.isPresenceCovered()).toBe(false);
  });
});
