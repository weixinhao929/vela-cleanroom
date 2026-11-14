import { describe, expect, it } from "vitest";
import { widgetAutoName, widgetDisplayName, widgetDisplayNameMap } from "./display-name";

/**
 * 显示名单一口径的锚点测试：重命名标签（instance.label）全局优先，空白回落
 * 自动名（类型名 + 同类型序号）。用未注册类型避开 registry 内容依赖
 * （getWidgetMeta 未命中时 base = type 原串）。
 */

const tr = (s: string) => s;
const inst = (id: string, type: string, label?: string) => ({ id, type, ...(label ? { label } : {}) });

describe("widgetDisplayName（重命名标签同步口径）", () => {
  it("label 优先：同类型多实例的序号自动名被自定义名取代", () => {
    const list = [inst("a", "zzz"), inst("b", "zzz", "我的看板"), inst("c", "zzz")];
    expect(widgetDisplayName("zzz", "b", list, tr)).toBe("我的看板");
    // 未改名的实例保持自动名。
    expect(widgetDisplayName("zzz", "a", list, tr)).toBe("zzz1");
    expect(widgetDisplayName("zzz", "c", list, tr)).toBe("zzz3");
  });

  it("空白 label 视为未设置，回落自动名", () => {
    const list = [inst("a", "zzz", "   "), inst("b", "zzz")];
    expect(widgetDisplayName("zzz", "a", list, tr)).toBe("zzz1");
  });

  it("单实例无 label = 类型名原样", () => {
    expect(widgetDisplayName("zzz", "a", [inst("a", "zzz")], tr)).toBe("zzz");
  });
});

describe("widgetAutoName（S1：忽略 label 的自动名）", () => {
  it("已命名的实例也返回自动名——重命名弹窗 placeholder 靠它示「留空恢复成什么」", () => {
    const list = [inst("a", "zzz"), inst("b", "zzz", "我的看板")];
    // displayName 优先 label；autoName 无视 label（S1 回归：placeholder 此前
    // 与预填值相同，用户看不到默认名）。
    expect(widgetDisplayName("zzz", "b", list, tr)).toBe("我的看板");
    expect(widgetAutoName("zzz", "b", list, tr)).toBe("zzz2");
  });

  it("单实例 = 类型名；序号按同类型计数（与 displayName 的自动名同口径）", () => {
    expect(widgetAutoName("zzz", "a", [inst("a", "zzz", "名")], tr)).toBe("zzz");
  });
});

/* 批量版是侧栏成员列表 / 图标轨的取值口：一条条比对逐条 API，防止两套口径
   在后续改动里漂移。 */
describe("widgetDisplayNameMap（批量取名）", () => {
  it("与逐条 widgetDisplayName 结果完全一致", () => {
    const list = [inst("a", "zzz"), inst("b", "zzz", "我的看板"), inst("c", "zzz", "  "), inst("d", "qqq")];
    const ids = ["a", "b", "c", "d"];
    const batch = widgetDisplayNameMap(ids, list, tr);
    for (const id of ids) {
      const one = list.find((i) => i.id === id)!;
      expect(batch.get(id)).toBe(widgetDisplayName(one.type, id, list, tr));
    }
    expect(batch.get("b")).toBe("我的看板");
    /* 空白 label 当未设置；序号按同类型总实例数算（a/c 与 b 共 3 个）。 */
    expect(batch.get("c")).toBe("zzz3");
    expect(batch.get("d")).toBe("qqq");
  });

  it("不存在的 id 不占位（调用方回落到 id）", () => {
    const batch = widgetDisplayNameMap(["gone", "a"], [inst("a", "zzz")], tr);
    expect(batch.has("gone")).toBe(false);
    expect(batch.get("a")).toBe("zzz");
  });
});
