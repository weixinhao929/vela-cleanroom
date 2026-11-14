import { describe, expect, expectTypeOf, it } from "vitest";
import type { PersistenceWriter } from "../../ports/persistence";
import { localStorageAdapter, sqliteAdapter } from "./index";
import { sqliteRepo } from "./sqlite";

/**
 * 端口写能力的契约：`writer` 是端口的**必选**能力，两种适配器都必须完整
 * 满足 PersistenceWriter（少一个方法或多一个不兼容签名都会在这里编译失败）。
 *
 * 2026-11-05 收口：此前 localStorage 不提供 writer，store 因此有约十处
 * 「有没有 writer」分支、两套写路径；现在浏览器降级模式也有行级写能力
 * （快照型：读改写内存行 + 排一次既有防抖整包落盘）。
 */
describe("persistence port writer", () => {
  it("sqliteRepo 满足 PersistenceWriter 接口", () => {
    expectTypeOf(sqliteRepo).toMatchTypeOf<PersistenceWriter>();
    expect(sqliteAdapter.writer).toBe(sqliteRepo);
  });

  it("localStorage 适配器同样提供行级写（writer 必选）", () => {
    expectTypeOf(localStorageAdapter.writer).toMatchTypeOf<PersistenceWriter>();
    expect(localStorageAdapter.writer).toBeDefined();
    // 不复用 sqliteRepo：两后端的实现不同，只是语义同口径。
    expect(localStorageAdapter.writer).not.toBe(sqliteRepo);
  });

  it("两个适配器都声明了 kind 与 load（端口最小面）", () => {
    expect(localStorageAdapter.kind).toBe("localStorage");
    expect(sqliteAdapter.kind).toBe("sqlite");
    expect(typeof localStorageAdapter.load).toBe("function");
    expect(typeof sqliteAdapter.load).toBe("function");
  });
});
