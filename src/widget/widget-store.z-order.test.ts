/**
 * P1-9 回归：置顶（z 序）路径的成本控制。
 *
 * 背景：`bringToFront` 由「鼠标悬停 140ms」触发，是最高频手势。旧实现改完
 * z 就整表落盘 + 整包广播，一次扫过一叠卡片会连锁触发「全量序列化 + LS
 * 轮换备份 + SQLite 镜像 + 每窗 4 键 LS 直写」。
 */
import { describe, expect, it } from "vitest";

import { isZOnlyChange, type WidgetInstance } from "./widget-store";

function inst(id: string, z: number, extra: Partial<WidgetInstance> = {}): WidgetInstance {
  return { id, type: "clock", x: 0, y: 0, w: 1, h: 1, z, ...extra };
}

describe("isZOnlyChange（P1-9 轻量同步的判定）", () => {
  it("只有 z 变了 → 判为仅 z 变化", () => {
    const a = [inst("a", 1), inst("b", 2)];
    const b = [inst("a", 3), inst("b", 2)];
    expect(isZOnlyChange(a, b)).toBe(true);
  });

  it("同一引用 → 视为仅 z（用于跳过判定，不需要发轻量包）", () => {
    const a = [inst("a", 1)];
    expect(isZOnlyChange(a, a)).toBe(true);
  });

  it("几何/属性变化 → 不是仅 z", () => {
    const a = [inst("a", 1)];
    expect(isZOnlyChange(a, [inst("a", 2, { x: 10 })])).toBe(false);
    expect(isZOnlyChange(a, [inst("a", 2, { opacity: 0.5 })])).toBe(false);
    expect(isZOnlyChange(a, [inst("a", 2, { clickThrough: true })])).toBe(false);
  });

  it("增删实例 / 顺序变化 → 不是仅 z", () => {
    const a = [inst("a", 1), inst("b", 2)];
    expect(isZOnlyChange(a, [inst("a", 1)])).toBe(false);
    expect(isZOnlyChange(a, [inst("b", 2), inst("a", 1)])).toBe(false);
  });

  it("完全没变（新数组同内容同 z）→ 判为仅 z（发一次幂等轻量包无害）", () => {
    const a = [inst("a", 1), inst("b", 2)];
    const b = [inst("a", 1), inst("b", 2)];
    expect(isZOnlyChange(a, b)).toBe(true);
  });
});
