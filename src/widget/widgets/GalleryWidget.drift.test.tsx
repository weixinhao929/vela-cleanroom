/**
 * 漂移墙（driftWall）回归（F3-11）：
 *  - 每张图只挂一个 `<img>`：无缝循环的第二份是纯视觉克隆，用背景图渲染，
 *    上限 200 张时不再变成 400 个 img；
 *  - 加载失败的图退成渐变占位（此前漂移墙分支没有任何 onError 兜底，
 *    坏图永远是一片空白边框）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";

/* 本用例只需要 `convertFileSrc`（组件直接从 core 取）；invoke 由工厂的静默
   替身堵上，与其余 IPC 门一致。 */
vi.mock("@tauri-apps/api/core", async () => ({
  ...(await import("../../test/tauri-mock")).noopCoreMock(),
  convertFileSrc: (p: string) => `asset://${p}`
}));
vi.mock("../../lib/tauri", async (importOriginal) =>
  (await import("../../test/tauri-mock")).tauriModuleMock(importOriginal, {
    isTauri: false,
    invoke: vi.fn(async () => null)
  })
);
const RAW_CONFIG = { driftWall: true, columns: 3 };
/* 组件经 useWidgetConfigValues 读 schema 清洗后的配置：这里把同一份 raw 交给
   真 schema 清洗，保持「漂移墙开启 + 3 列」的用例意图。 */
vi.mock("../widget-config", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../widget-config")>();
  const { sanitizeWidgetConfig } = await import("../config-schemas");
  return {
    ...mod,
    useWidgetConfigValues: (_id: string, type: string) => ({
      config: sanitizeWidgetConfig(type, RAW_CONFIG),
      raw: RAW_CONFIG,
      update: vi.fn()
    })
  };
});

import { GalleryWidget } from "./GalleryWidget";
import { galleryKey } from "../gallery-photos";

const ID = "gallery-drift-ut";

const seed = () =>
  localStorage.setItem(
    galleryKey(ID),
    JSON.stringify([
      { id: "p1", url: "https://example.com/1.png", label: "一" },
      { id: "p2", url: "https://example.com/2.png", label: "二" }
    ])
  );

beforeEach(() => {
  localStorage.clear();
  seed();
});

describe("F3-11：漂移墙每图一个 img + 失败兜底", () => {
  it("2 张图 → 4 个瓦片（双份循环）但只有 2 个 img", () => {
    const { container } = render(<GalleryWidget instanceId={ID} />);
    expect(container.querySelectorAll(".gal-drift-tile")).toHaveLength(4);
    expect(container.querySelectorAll(".gal-drift-tile img")).toHaveLength(2);
  });

  it("img 加载失败 → 该图（原件 + 循环克隆）退成渐变占位", () => {
    const { container } = render(<GalleryWidget instanceId={ID} />);
    expect(container.innerHTML).toContain("1.png");
    const first = container.querySelector(".gal-drift-tile img")!;
    fireEvent.error(first);

    // 失败那张的原件不再挂 img，克隆也不再引用它的缩略图；另一张不受影响。
    expect(container.querySelectorAll(".gal-drift-tile img")).toHaveLength(1);
    expect(container.innerHTML).not.toContain("1.png");
    expect(container.innerHTML).toContain("2.png");
  });
});
