/**
 * appdock store 的写路径测试。
 *
 * 守的是「清单状态机」——这部分出错用户直接感知为「加了没反应 / 加重复 /
 * 删不掉」。纯解析与放大曲线在 appdock-model.test.ts，此处只管动作。
 */
import { beforeEach, describe, expect, it } from "vitest";

import { APPDOCK_MAX_ITEMS, APPDOCK_STORAGE_KEY, appDockDefaults } from "./appdock-model";
import { applyAppDockFromBackend, useAppDockStore } from "./appdock-store";

function item(id: string, path: string, label = id) {
  return { id, label, path, kind: "app" as const, pinned: true, addedAt: 1 };
}

const cfg = () => useAppDockStore.getState().config;

describe("appdock-store · 清单动作", () => {
  beforeEach(() => {
    localStorage.clear();
    useAppDockStore.setState({ config: appDockDefaults() });
  });

  it("addItems 追加到末尾并落盘", () => {
    useAppDockStore.getState().addItems([item("a", "C:\\a.exe"), item("b", "C:\\b.exe")]);
    expect(cfg().items.map((i) => i.id)).toEqual(["a", "b"]);
    const raw = JSON.parse(localStorage.getItem(APPDOCK_STORAGE_KEY) ?? "null");
    expect(raw.items).toHaveLength(2);
  });

  it("addItems 支持指定插入位（拖到第 n 个之前）", () => {
    useAppDockStore.getState().addItems([item("a", "C:\\a.exe"), item("b", "C:\\b.exe")]);
    useAppDockStore.getState().addItems([item("c", "C:\\c.exe")], 1);
    expect(cfg().items.map((i) => i.id)).toEqual(["a", "c", "b"]);
  });

  /* 回归：去重曾经只比 id。id 由调用方生成（时间戳+序号），同一文件拖两次
     会拿到两个不同 id 而重复入栏——用户看到的是「同一个应用出现两遍」。 */
  it("同一路径重复添加被忽略（即使 id 不同）", () => {
    useAppDockStore.getState().addItems([item("a", "C:\\Apps\\Code.exe")]);
    useAppDockStore.getState().addItems([item("a2", "C:\\Apps\\Code.exe")]);
    expect(cfg().items).toHaveLength(1);
  });

  it("路径比较忽略大小写与结尾分隔符", () => {
    useAppDockStore.getState().addItems([item("a", "C:\\Apps\\Code.exe")]);
    useAppDockStore.getState().addItems([item("b", "c:/apps/code.EXE")]);
    expect(cfg().items).toHaveLength(1);
  });

  it("不同路径都保留", () => {
    useAppDockStore.getState().addItems([item("a", "C:\\Apps\\Code.exe"), item("b", "C:\\Apps\\Code - Insiders.exe")]);
    expect(cfg().items).toHaveLength(2);
  });

  it("超出上限时截断而不是报错", () => {
    const many = Array.from({ length: APPDOCK_MAX_ITEMS + 5 }, (_, i) => item(`i${i}`, `C:\\a${i}.exe`));
    useAppDockStore.getState().addItems(many);
    expect(cfg().items).toHaveLength(APPDOCK_MAX_ITEMS);
  });

  it("removeItem 精确删除指定项", () => {
    useAppDockStore.getState().addItems([item("a", "C:\\a.exe"), item("b", "C:\\b.exe")]);
    useAppDockStore.getState().removeItem("a");
    expect(cfg().items.map((i) => i.id)).toEqual(["b"]);
  });

  it("moveItem 前移与后移都正确", () => {
    useAppDockStore.getState().addItems([item("a", "C:\\a.exe"), item("b", "C:\\b.exe"), item("c", "C:\\c.exe")]);
    useAppDockStore.getState().moveItem(0, 2);
    expect(cfg().items.map((i) => i.id)).toEqual(["b", "c", "a"]);
    useAppDockStore.getState().moveItem(2, 0);
    expect(cfg().items.map((i) => i.id)).toEqual(["a", "b", "c"]);
  });

  it("moveItem 越界索引不动（不抛错）", () => {
    useAppDockStore.getState().addItems([item("a", "C:\\a.exe")]);
    useAppDockStore.getState().moveItem(5, 0);
    useAppDockStore.getState().moveItem(0, -3);
    expect(cfg().items.map((i) => i.id)).toEqual(["a"]);
  });

  it("update 走同一套钳制（非法值不落盘）", () => {
    useAppDockStore.getState().update({ iconSize: 51 as never, gap: 999 });
    // iconSize 非档位 → 回默认；gap 超上限 → 钳到 16
    expect(cfg().iconSize).toBe(appDockDefaults().iconSize);
    expect(cfg().gap).toBe(16);
  });

  it("reset 清空清单并回默认", () => {
    useAppDockStore.setState({
      config: { ...appDockDefaults(), enabled: true, items: [item("a", "C:\\a.exe")] }
    });
    useAppDockStore.getState().reset();
    expect(cfg().enabled).toBe(false);
    expect(cfg().items).toEqual([]);
  });

  it("后端投影也逐字段钳制（不信任持久层/对端）", () => {
    applyAppDockFromBackend({ enabled: true, material: "neon", iconSize: 999, items: [{ id: "x" }] });
    expect(cfg().material).toBe("frosted");
    expect(cfg().iconSize).toBe(appDockDefaults().iconSize);
    expect(cfg().items).toEqual([]); // 缺 path 的条目被丢弃
  });
});
