/**
 * 同步门闩的两个作用域（R2）。
 *
 * 为什么单独测：`applyingRemote` 单布尔改成按通道作用域之后，故障形态从
 * 「同步风暴」（肉眼可见的来回翻转）变成「某条通道静默漏广播」（下一次
 * 任意编辑才补发）——后者在生产里几乎不可观测，只能靠这里钉住语义：
 *
 *  1. 采纳 settings 的远端包时，widgets 通道的订阅**必须照常广播**；
 *  2. 同一通道嵌套采纳时，内层退出不能把外层的作用域一并清掉
 *     （单布尔时代这里会提前置回 false，外层剩余区段漏广播）；
 *  3. 全局门闩（水合等非用户编辑）与通道门闩互不影响；
 *  4. 误配对的 end 不会把深度压成负数导致该通道永久静默。
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  beginChannelApply,
  beginRemoteApply,
  endChannelApply,
  endRemoteApply,
  isChannelApplying,
  isRemoteApplying,
  resetSyncGateForTests,
  withChannelApply,
  withRemoteApply
} from "./sync-gate";

afterEach(() => resetSyncGateForTests());

describe("同步门闩 · 按通道作用域", () => {
  it("一条通道采纳时不压其它通道（单布尔时代的核心缺陷）", () => {
    withChannelApply("pomodoro", () => {
      expect(isChannelApplying("pomodoro")).toBe(true);
      expect(isChannelApplying("gallery"), "pomodoro 采纳期间 notes 必须照常广播").toBe(false);
      expect(isChannelApplying("gallery")).toBe(false);
      expect(isChannelApplying("viewSwitch")).toBe(false);
    });
  });

  it("同一通道嵌套采纳：内层退出后外层仍生效", () => {
    withChannelApply("pomodoro", () => {
      withChannelApply("pomodoro", () => {
        expect(isChannelApplying("pomodoro")).toBe(true);
      });
      expect(isChannelApplying("pomodoro"), "内层退出不应结束外层").toBe(true);
    });
    expect(isChannelApplying("pomodoro")).toBe(false);
  });

  it("不同通道可以同时处于采纳中（notes 采纳里触发 pomodoro 对账）", () => {
    withChannelApply("gallery", () => {
      withChannelApply("pomodoro", () => {
        expect(isChannelApplying("gallery")).toBe(true);
        expect(isChannelApplying("pomodoro")).toBe(true);
      });
      expect(isChannelApplying("pomodoro")).toBe(false);
      expect(isChannelApplying("gallery")).toBe(true);
    });
  });

  it("begin/end 与 withChannelApply 等价（既有代码的 try/finally 形态）", () => {
    beginChannelApply("pomodoro");
    try {
      expect(isChannelApplying("pomodoro")).toBe(true);
    } finally {
      endChannelApply("pomodoro");
    }
    expect(isChannelApplying("pomodoro")).toBe(false);
  });

  it("误配对的 end 有下界：多余的 end 不会让通道永久静默", () => {
    endChannelApply("gallery");
    endChannelApply("gallery");
    expect(isChannelApplying("gallery")).toBe(false);
    withChannelApply("gallery", () => expect(isChannelApplying("gallery")).toBe(true));
  });

  it("异常路径必须退出作用域（finally 语义）", () => {
    expect(() =>
      withChannelApply("pomodoro", () => {
        throw new Error("boom");
      })
    ).toThrow("boom");
    expect(isChannelApplying("pomodoro")).toBe(false);
  });

  it("全局门闩与通道门闩互不代偿：全局不压通道判断，通道也不置全局位", () => {
    withRemoteApply(() => {
      expect(isRemoteApplying()).toBe(true);
      expect(isChannelApplying("pomodoro"), "水合不是某条通道的采纳").toBe(false);
    });
    withChannelApply("pomodoro", () => {
      expect(isChannelApplying("pomodoro")).toBe(true);
      expect(isRemoteApplying(), "通道采纳不置全局位（否则又回到全通道压制）").toBe(false);
    });
  });

  it("全局门闩支持嵌套（水合内部再包一层）", () => {
    withRemoteApply(() => {
      withRemoteApply(() => expect(isRemoteApplying()).toBe(true));
      expect(isRemoteApplying()).toBe(true);
    });
    expect(isRemoteApplying()).toBe(false);
  });

  it("beginRemoteApply / endRemoteApply 下界为 0", () => {
    endRemoteApply();
    expect(isRemoteApplying()).toBe(false);
    beginRemoteApply();
    expect(isRemoteApplying()).toBe(true);
    endRemoteApply();
    endRemoteApply();
    expect(isRemoteApplying()).toBe(false);
  });
});
