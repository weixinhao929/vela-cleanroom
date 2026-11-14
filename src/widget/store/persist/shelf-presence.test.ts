import { afterEach, describe, expect, it } from "vitest";
import { shelfKeyFor } from "./keys";
import { shelfLayerPresence } from "./shelf-presence";

const key = (view: string) => shelfKeyFor("0", view);
const put = (view: string, cfg: unknown, suffix = "") => {
  localStorage.setItem(key(view) + suffix, typeof cfg === "string" ? cfg : JSON.stringify(cfg));
};

afterEach(() => localStorage.clear());

describe("shelf-presence（窗口对账的分层存在性）", () => {
  it("没有任何配置 = 两层都没有球", () => {
    expect(shelfLayerPresence("0")).toEqual({ bottom: false, top: false });
    expect(shelfLayerPresence("1")).toEqual({ bottom: false, top: false });
  });

  it("任一视图启用即算该层有内容；float 决定落在哪一层", () => {
    put("home", { enabled: true, float: false });
    expect(shelfLayerPresence("0")).toEqual({ bottom: true, top: false });

    put("work", { enabled: true, float: true });
    expect(shelfLayerPresence("0")).toEqual({ bottom: true, top: true });

    localStorage.clear();
    put("home", { enabled: true, float: true });
    expect(shelfLayerPresence("0")).toEqual({ bottom: false, top: true });
  });

  it("未启用 / 坏 JSON / 非对象 / .bak 一律忽略（不误建窗）", () => {
    put("home", { enabled: false, float: true });
    put("work", "{oops");
    put("focus", "[]");
    put("other", { enabled: true, float: true }, ".bak");
    expect(shelfLayerPresence("0")).toEqual({ bottom: false, top: false });
  });

  it("全局作用域的保留键同样参与分层汇总", () => {
    put("__global__", { scope: "global", enabled: true, float: true });
    expect(shelfLayerPresence("0")).toEqual({ bottom: false, top: true });
  });

  it("只看本屏分区：别的屏的球不算本屏内容", () => {
    localStorage.setItem(shelfKeyFor("2", "home"), JSON.stringify({ enabled: true, float: true }));
    expect(shelfLayerPresence("0")).toEqual({ bottom: false, top: false });
    expect(shelfLayerPresence("2")).toEqual({ bottom: false, top: true });
  });
});
