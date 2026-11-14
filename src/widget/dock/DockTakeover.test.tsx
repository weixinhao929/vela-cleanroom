/**/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook } from "@testing-library/react";

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

vi.mock("../../lib/tauri", async (importOriginal) =>
  (await import("../../test/tauri-mock")).tauriModuleMock(importOriginal, {
    isTauri: false,
    invoke: vi.fn(async () => null)
  })
);

import { useDockTakeover, DockTakeoverLayer } from "./DockTakeover";
import { NOTIFICATION_RECORDED_EVENT } from "../../lib/notifications";
import { OSD_EVENT, type OsdPayload } from "../../lib/osd-events";
import type { NotificationRecord } from "../../types/bindings/NotificationRecord";
import { useWidgetStore } from "../widget-store";

const tr = (s: string) => s;
const allKinds = {
  pomodoro: true,
  media: true,
  notification: true,
  brightness: true,
  volume: true,
  link: true
};

/** DOM 路径发一条通知留档。 */
const fireRecord = (r: Partial<NotificationRecord> & { id: string; title: string }) => {
  window.dispatchEvent(
    new CustomEvent<NotificationRecord>(NOTIFICATION_RECORDED_EVENT, {
      detail: { kind: "app", body: "", recordedAt: new Date().toISOString(), ...r } as NotificationRecord
    })
  );
};
/** 应用内 OSD（音量 / 亮度）路径。 */
const fireOsd = (d: OsdPayload) => {
  window.dispatchEvent(new CustomEvent<OsdPayload>(OSD_EVENT, { detail: d }));
};

describe("useDockTakeover（DOM 路径）", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    useWidgetStore.setState({
      dock: { ...useWidgetStore.getState().dock, takeover: { ...allKinds, durationMs: 3000 } }
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("通知到达 → 接管出现；durationMs（3s）后回落", async () => {
    const { result } = renderHook(() => useDockTakeover(true, tr, allKinds));
    act(() => fireRecord({ id: "n1", title: "提醒", body: "正文" }));
    expect(result.current.takeover?.kind).toBe("notification");
    expect(result.current.takeover?.title).toBe("提醒");
    // state 已剥离 until（P2-1）：展示面形状不含到期字段。
    expect(result.current.takeover && "until" in result.current.takeover).toBe(false);
    act(() => {
      vi.advanceTimersByTime(3100);
    });
    expect(result.current.takeover).toBeNull();
  });

  it("OSD 音量 → volume 接管；番茄钟通知抢占；回落后 volume 重新可提案", async () => {
    const { result } = renderHook(() => useDockTakeover(true, tr, allKinds));
    act(() => fireOsd({ kind: "volume", title: tr("音量"), sub: "40%" }));
    expect(result.current.takeover?.kind).toBe("volume");
    // 低优先级通知不抢占。
    act(() => fireRecord({ id: "n1", title: "低" }));
    expect(result.current.takeover?.kind).toBe("volume");
    // 番茄钟响铃抢占（优先级 3 > 2）。
    act(() => fireRecord({ id: "p1", title: "专注结束", kind: "pomodoro" }));
    expect(result.current.takeover?.kind).toBe("pomodoro");
    act(() => {
      vi.advanceTimersByTime(3100);
    });
    expect(result.current.takeover).toBeNull();
    act(() => fireOsd({ kind: "volume", title: tr("音量"), sub: "41%" }));
    expect(result.current.takeover?.kind).toBe("volume");
  });

  it("enabledKinds 关闭的 kind：空槽直接丢弃（null），在场的低优先级候选不打断在位者", async () => {
    const noVolume = { ...allKinds, volume: false };
    const { result } = renderHook(() => useDockTakeover(true, tr, noVolume));
    act(() => fireOsd({ kind: "volume", title: tr("音量"), sub: "40%" }));
    expect(result.current.takeover).toBeNull();
    //
    act(() => fireRecord({ id: "n1", title: "通知" }));
    expect(result.current.takeover?.kind).toBe("notification");
    act(() => fireOsd({ kind: "volume", title: tr("音量"), sub: "40%" }));
    expect(result.current.takeover?.kind).toBe("notification");
  });

  it("同内容续提案自重排：到期前续 3 次，旧定时器不消费——接管条顺延存活（回归锁）", async () => {
    const { result } = renderHook(() => useDockTakeover(true, tr, allKinds));
    act(() => fireOsd({ kind: "volume", title: tr("音量"), sub: "40%" }));
    expect(result.current.takeover?.kind).toBe("volume");
    // 每次 2s 续一次（3s 到期）：第 1.9s / 3.9s / 5.9s 各一条新提案，
    // 期间旧到期定时器到点必须按 untilRef 最新时刻自重排而非收起。
    for (let i = 1; i <= 3; i++) {
      act(() => {
        vi.advanceTimersByTime(1900);
        fireOsd({ kind: "volume", title: tr("音量"), sub: `${40 + i}%` });
      });
      expect(result.current.takeover?.kind).toBe("volume");
    }
    // 最后一次提案后 3.1s 才真正回落。
    act(() => {
      vi.advanceTimersByTime(3100);
    });
    expect(result.current.takeover).toBeNull();
  });

  it("通知去重（LRU 集合）：迟到的旧 id 不再顶掉新接管（P1-5 回归锁）", async () => {
    const { result } = renderHook(() => useDockTakeover(true, tr, allKinds));
    // DOM(B) 先到 → 接管 B；迟到的 DOM(A)（更旧）到达时 id 已见过（先发过一次）
    act(() => fireRecord({ id: "a", title: "旧消息A" }));
    act(() => fireRecord({ id: "b", title: "新消息B" }));
    // 同级最新者胜：B 顶掉 A 属正常仲裁；关键是 a 的重复到达不再重新提案。
    expect(result.current.takeover?.title).toBe("新消息B");
    act(() => fireRecord({ id: "a", title: "旧消息A" }));
    expect(result.current.takeover?.title).toBe("新消息B");
    // 超过 LRU 上限后 a 被挤出集合：作为「新」id 重新可见（按到达序提案）。
    for (let i = 0; i < 64; i++) act(() => fireRecord({ id: `flood-${i}`, title: `灌水${i}` }));
    act(() => fireRecord({ id: "a", title: "旧消息A" }));
    expect(result.current.takeover?.title).toBe("旧消息A");
  });

  it("durationMs 走 store 配置：改 15s 后回落推迟（F-8 可调生效）", async () => {
    useWidgetStore.setState({
      dock: { ...useWidgetStore.getState().dock, takeover: { ...allKinds, durationMs: 15000 } }
    });
    const { result } = renderHook(() => useDockTakeover(true, tr, allKinds));
    act(() => fireRecord({ id: "n1", title: "长驻" }));
    act(() => {
      vi.advanceTimersByTime(3100);
    });
    expect(result.current.takeover?.kind).toBe("notification");
    act(() => {
      vi.advanceTimersByTime(12100);
    });
    expect(result.current.takeover).toBeNull();
  });

  it("enabled=false：候选全部丢弃（监听未装 / 早退）", async () => {
    const { result } = renderHook(() => useDockTakeover(false, tr, allKinds));
    act(() => fireRecord({ id: "n1", title: "不应出现" }));
    expect(result.current.takeover).toBeNull();
  });

  it("dismiss：点击路径手动清空", async () => {
    const { result } = renderHook(() => useDockTakeover(true, tr, allKinds));
    act(() => fireOsd({ kind: "volume", title: tr("音量"), sub: "40%" }));
    expect(result.current.takeover?.kind).toBe("volume");
    act(() => result.current.dismiss());
    expect(result.current.takeover).toBeNull();
  });

  it("takeoverContentEqual 语义：同 kind 同文案续提案不换 state 引用（零重渲）", async () => {
    const { result } = renderHook(() => useDockTakeover(true, tr, allKinds));
    act(() => fireOsd({ kind: "volume", title: tr("音量"), sub: "40%" }));
    const first = result.current.takeover;
    expect(first).toBeTruthy();
    act(() => fireOsd({ kind: "volume", title: tr("音量"), sub: "40%" }));
    expect(result.current.takeover).toBe(first); // 同引用：DockShell 不重渲
  });
});

/**
 * F5-06：内容签名的推进与 swapSeq 递增此前发生在**渲染期**（写 ref + setState），
 * StrictMode 双调用 / 并发渲染被丢弃时 ref 已前进，下一次真实变化可能落进
 * 250ms 节流窗口而漏播淡入；`Date.now()` 也读在渲染期。现在挪进 layout effect：
 * 结构变化（kind / 标题）立即重挂，只有副标变化时按 250ms 节流。
 */
describe("DockTakeoverLayer（签名推进时机，F5-06）", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("结构变化（标题）立即重挂标题节点，播 150ms 淡入", () => {
    const { container, rerender } = render(
      <DockTakeoverLayer takeover={{ kind: "notification", title: "A" }} onClick={() => {}} />
    );
    const before = container.querySelector(".dock-takeover-title");
    expect(before?.textContent).toBe("A");

    rerender(<DockTakeoverLayer takeover={{ kind: "notification", title: "B" }} onClick={() => {}} />);
    const after = container.querySelector(".dock-takeover-title");
    expect(after?.textContent).toBe("B");
    /* key 变化 = 重挂（同一节点会就地改文案、不播淡入）。 */
    expect(after).not.toBe(before);
  });

  it("仅副标变化：首次重挂后 250ms 内的连发不重挂（节流）", () => {
    const { container, rerender } = render(
      <DockTakeoverLayer takeover={{ kind: "volume", title: "音量", sub: "10%" }} onClick={() => {}} />
    );
    /* 首拍：距上一次 bump 已久 → 重挂一次。 */
    rerender(<DockTakeoverLayer takeover={{ kind: "volume", title: "音量", sub: "20%" }} onClick={() => {}} />);
    const bumped = container.querySelector(".dock-takeover-title");
    /* 同一拍内再变：仍在 250ms 窗口里 → 不重挂（文字就地更新）。 */
    rerender(<DockTakeoverLayer takeover={{ kind: "volume", title: "音量", sub: "30%" }} onClick={() => {}} />);
    const after = container.querySelector(".dock-takeover-title");
    expect(after?.textContent).toBe("音量");
    expect(after).toBe(bumped);
  });
});
