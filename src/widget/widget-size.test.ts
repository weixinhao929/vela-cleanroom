/**
 * 尺寸档推导的边界行为（widget-size）：卡片外壳只负责把结果写进
 * data-wsize / data-waxis / --wpad-*，档位算错会直接表现为「该收紧的
 * 没收紧、该并排的还堆叠」，因此把阈值与两轴内边距单独锁一遍。
 */
import { describe, expect, it } from "vitest";
import { resolveWidgetSize, widgetSizeVars } from "./widget-size";

describe("resolveWidgetSize", () => {
  it("按短边分档：注册表里的默认与最小尺寸落在预期档位", () => {
    // 快捷方式最小尺寸 180×160（短边 160）→ sm；时钟最小 200×140（短边 140）→ sm
    expect(resolveWidgetSize(180, 160).tier).toBe("sm");
    expect(resolveWidgetSize(200, 140).tier).toBe("sm");
    // 系统监控栏 560×60：短边 60 → xs（扁条卡片）
    expect(resolveWidgetSize(560, 60).tier).toBe("xs");
    // 待办默认 320×360 → md；课程表默认 420×460 → lg
    expect(resolveWidgetSize(320, 360).tier).toBe("md");
    expect(resolveWidgetSize(420, 460).tier).toBe("lg");
  });

  it("tier 由短边决定，与长边无关", () => {
    // 同一短边 200，长边 200 / 900 都是 sm
    expect(resolveWidgetSize(200, 200).tier).toBe("sm");
    expect(resolveWidgetSize(900, 200).tier).toBe("sm");
  });

  it("compact 只在 xs / sm 为真", () => {
    expect(resolveWidgetSize(180, 160).compact).toBe(true);
    expect(resolveWidgetSize(560, 60).compact).toBe(true);
    expect(resolveWidgetSize(320, 360).compact).toBe(false);
    expect(resolveWidgetSize(420, 460).compact).toBe(false);
  });

  it("两轴内边距分别按宽度与高度取档", () => {
    // 窄而高：水平收紧、垂直仍给足
    const narrowTall = resolveWidgetSize(200, 600);
    expect(narrowTall.padX).toBe(10);
    expect(narrowTall.padY).toBe(16);
    // 宽而扁（正在播放 320×90）：垂直收紧、水平按 320 宽取 14
    const wideFlat = resolveWidgetSize(320, 90);
    expect(wideFlat.padX).toBe(14);
    expect(wideFlat.padY).toBe(8);
  });

  it("形状按宽高比判定：横条 / 近方 / 竖条", () => {
    expect(resolveWidgetSize(560, 60).axis).toBe("wide");
    expect(resolveWidgetSize(320, 120).axis).toBe("wide");
    expect(resolveWidgetSize(320, 320).axis).toBe("square");
    expect(resolveWidgetSize(300, 500).axis).toBe("tall");
  });

  it("非法几何不抛错：完全非法回退 320×320，单边非法只替换那一边", () => {
    // 两边都不可用（0 / NaN）→ 按 320×320 处理，落在 md
    expect(resolveWidgetSize(0, 0).tier).toBe("md");
    expect(resolveWidgetSize(Number.NaN, Number.NaN).tier).toBe("md");
    // 只有宽非法：宽回退 320、高照旧 200 → 短边 200 仍落在 sm
    const single = resolveWidgetSize(-10, 200);
    expect(single.tier).toBe("sm");
    expect(Number.isFinite(single.padX)).toBe(true);
    expect(Number.isFinite(single.padY)).toBe(true);
  });
});

describe("widgetSizeVars", () => {
  it("输出三项自定义属性且带 px 单位", () => {
    const vars = widgetSizeVars(resolveWidgetSize(320, 360));
    expect(vars["--wpad-x"]).toBe("14px");
    expect(vars["--wpad-y"]).toBe("14px");
    expect(vars["--wgap"]).toBe("12px");
  });
});
