/**
 * `enterResults`：Enter 执行目标的消息集解析（P2-39）。
 *
 * 关键用例是「deferred 落后一拍」：输入框已是 "abc"，deferred 还是 ""（渲染
 * 结果仍是空查询的首屏），此时按回车必须执行 "abc" 的命中，而不是旧列表的
 * 第 0 项。修前命令面板 / 设置搜索都读渲染结果，最坏会执行「切视图 / 开面板」
 * 这类基础命令。
 */
import { describe, expect, it, vi } from "vitest";

import { enterResults } from "./enter-results";

describe("enterResults", () => {
  it("query 与 deferredQuery 一致时复用已渲染结果（不重复计算）", () => {
    const rendered = ["a", "b"];
    const compute = vi.fn(() => ["fresh"]);
    expect(enterResults("abc", "abc", rendered, compute)).toBe(rendered);
    expect(compute).not.toHaveBeenCalled();
  });

  it("deferred 落后一拍时用同步 query 现算，不复用旧结果", () => {
    const rendered = ["旧查询第 0 项"];
    const compute = vi.fn((q: string) => [`${q}:命中`]);
    expect(enterResults("abc", "", rendered, compute)).toEqual(["abc:命中"]);
    expect(compute).toHaveBeenCalledWith("abc");
  });

  it("两端都是空串时也复用（首屏空查询场景）", () => {
    const rendered: string[] = [];
    const compute = vi.fn(() => ["x"]);
    expect(enterResults("", "", rendered, compute)).toBe(rendered);
    expect(compute).not.toHaveBeenCalled();
  });
});
