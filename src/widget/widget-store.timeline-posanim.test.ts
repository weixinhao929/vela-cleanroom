/**
 * FC-10 回归：时间线恢复把本次位移并入 `posAnimIds`，而不是整表替换。
 *
 * 背景（docs/issues-2026-10-24-global-review.md · FC-10）：`posAnimIds` 是「谁
 * 正在播 left/top 过渡」的集合。`applyTimelineState`（撤销 / 重做 / 套用快照）
 * 此前用本次 `movedIds` 整体覆盖它——别的卡片/组正在播的过渡声明凭空消失，
 * 表现为瞬移。现在合并去重，清理定时器仍只摘本次 movedIds。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/ToastHost", () => ({ pushAppToast: () => {} }));
vi.mock("../lib/tauri", async () => (await import("../test/tauri-mock")).tauriModuleMock());

const LAYOUT_KEY = "focus-desk.screen.0.widgets.home.v1";

const inst = (id: string, x = 0) => ({ id, type: "clock", x, y: 0, w: 200, h: 100, z: 1 });

describe("FC-10：时间线恢复合并 posAnimIds", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("恢复前在播的 id 不被本次覆盖，只摘本次 movedIds", async () => {
    vi.resetModules();
    const { useWidgetStore, applyTimelineState } = await import("./widget-store");
    localStorage.setItem(LAYOUT_KEY, JSON.stringify([inst("a"), inst("b")]));
    useWidgetStore.setState({ activeView: "home" });
    await useWidgetStore.getState().hydrate();

    /* 模拟：卡片 b 正在播一次落位过渡（560ms 窗口内），此时用户撤销一步，
       快照让 a 挪了位。 */
    useWidgetStore.setState({ posAnimIds: ["b"] });
    vi.useFakeTimers();
    try {
      applyTimelineState("home", [inst("a", 40), inst("b")], []);
      const merged = useWidgetStore.getState().posAnimIds;
      /* 合并而非替换：b 的在途过渡保留，a 的新位移加入。 */
      expect(merged).toEqual(expect.arrayContaining(["b", "a"]));
      expect(merged).toHaveLength(2);

      /* 560ms 清理只摘本次 movedIds（a），b 的声明不被误清。 */
      vi.advanceTimersByTime(600);
      expect(useWidgetStore.getState().posAnimIds).toEqual(["b"]);
    } finally {
      vi.useRealTimers();
    }
  });

  /* P3-25：entering / pulse 与 posAnimIds 同口径——恢复前已有别的卡片在播
     750ms 入场，整表替换会把它截断（表现为「突然出现」）。 */
  it("entering/pulse 也并入而非替换", async () => {
    vi.resetModules();
    const { useWidgetStore, applyTimelineState } = await import("./widget-store");
    localStorage.setItem(LAYOUT_KEY, JSON.stringify([inst("a"), inst("b")]));
    useWidgetStore.setState({ activeView: "home" });
    await useWidgetStore.getState().hydrate();

    useWidgetStore.setState({ enteringIds: ["b"], pulseIds: ["b"] });
    vi.useFakeTimers();
    try {
      // 撤销救回一个此前不在画布上的卡片 c（revived）。
      applyTimelineState("home", [inst("a"), inst("b"), inst("c")], []);
      expect([...useWidgetStore.getState().enteringIds].sort()).toEqual(["b", "c"]);
      expect([...useWidgetStore.getState().pulseIds].sort()).toEqual(["b", "c"]);

      vi.advanceTimersByTime(600);
      // 清理只摘本次 revived（c），b 的在途入场得以完整播完。
      expect(useWidgetStore.getState().enteringIds).toEqual(["b"]);
      expect(useWidgetStore.getState().pulseIds).toEqual(["b"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
