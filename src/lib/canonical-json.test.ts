import { describe, expect, it } from "vitest";
import { canonicalize, canonicalJson } from "./canonical-json";

/**
 * 规范化 JSON 的契约（跨窗同步的去重键 / 行基线、镜像基线的比对串都建立在它上面）：
 *  - 对象键按字典序**递归**排序（嵌套层同样排，不只是顶层）；
 *  - 数组**保序**（顺序即语义：标签序、提醒档位序用户看得见）；
 *  - `undefined` 按 JSON 规则丢弃（对象键消失 / 数组元素变 null / 整体落空串）；
 *  - 原始值原样返回，且不修改入参。
 */
describe("canonicalize", () => {
  it("对象键按字典序递归输出，键序不同的同一份数据落同一个串", () => {
    const v = { b: 1, a: { z: [{ y: 1, x: 2 }], m: null } };
    const out = canonicalize(v) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(["a", "b"]);
    expect(Object.keys(out.a as object)).toEqual(["m", "z"]);
    expect(out).toEqual({ a: { m: null, z: [{ x: 2, y: 1 }] }, b: 1 });
    // 唯一目的：键序无关
    const reordered = { a: { m: null, z: [{ x: 2, y: 1 }] }, b: 1 };
    expect(canonicalJson(reordered)).toBe(canonicalJson(v));
  });

  it("嵌套对象同样排序（旧实现只排顶层键）", () => {
    expect(canonicalJson({ outer: { b: 1, a: 2 } })).toBe(canonicalJson({ outer: { a: 2, b: 1 } }));
    expect(canonicalJson({ outer: { b: 1, a: 2 } })).toBe('{"outer":{"a":2,"b":1}}');
  });

  it("数组保序：顺序不同就是不同的串（元素内的对象键仍排序）", () => {
    expect(canonicalJson(["b", "a"])).toBe('["b","a"]');
    expect(canonicalJson(["a", "b"])).not.toBe(canonicalJson(["b", "a"]));
    expect(
      canonicalJson([
        { b: 1, a: 2 },
        { d: 3, c: 4 }
      ])
    ).toBe('[{"a":2,"b":1},{"c":4,"d":3}]');
  });

  it("undefined 按 JSON 规则丢弃：对象键消失、数组元素变 null、整体落空串", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    // 缺失与显式 undefined 等价（叶子比对的两个缺省值都落 ""）
    expect(canonicalJson({ a: undefined })).toBe(canonicalJson({}));
    expect(canonicalJson([1, undefined, 2])).toBe("[1,null,2]");
    expect(canonicalJson(undefined)).toBe("");
  });

  it("原始值原样返回（JSON 序列化口径）", () => {
    expect(canonicalize(3)).toBe(3);
    expect(canonicalize("x")).toBe("x");
    expect(canonicalize(true)).toBe(true);
    expect(canonicalize(null)).toBe(null);
    expect(canonicalJson(3)).toBe("3");
    expect(canonicalJson("x")).toBe('"x"');
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson(null)).toBe("null");
  });

  it("不修改入参（产出是新对象）", () => {
    const v = { b: { d: 1, c: 2 }, a: [1] };
    const out = canonicalize(v);
    expect(out).not.toBe(v);
    expect(Object.keys(v)).toEqual(["b", "a"]); // 原对象键序不变
    expect(canonicalJson(v)).toBe('{"a":[1],"b":{"c":2,"d":1}}');
  });
});
