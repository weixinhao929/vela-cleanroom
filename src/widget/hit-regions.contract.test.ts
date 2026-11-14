/**
 * 命中区域选择器归属契约（ADR-0014 决策 4）。
 *
 * `useClickThrough` 只负责 DOM 扫描/上报；选择器必须来自 registry 再导出的
 * `WIDGET_HIT_REGIONS`，不得在扫描模块里另写一份（两处选择器会漂移，表现为
 * 「某些卡片空白处突然吃不到点击」）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { WIDGET_HIT_REGIONS } from "./registry";

describe("WIDGET_HIT_REGIONS", () => {
  it("命中面覆盖卡片/编组整块内容区与基础控件", () => {
    for (const token of ["button", "[data-interactive]", ".widget-card", ".widget-group-body"]) {
      expect(WIDGET_HIT_REGIONS.interactive).toContain(token);
    }
  });

  it("覆盖层覆盖配置弹层、菜单与临时展开的文件夹", () => {
    for (const token of [".widget-context-menu", ".wcfg-popover", ".sfolder-popup", ".widget-shelf.is-modal"]) {
      expect(WIDGET_HIT_REGIONS.overlay).toContain(token);
    }
    // 固定的文件夹不能整视口可交互（会把桌面盖死）。
    expect(WIDGET_HIT_REGIONS.overlay).not.toContain(".is-pinned");
  });

  it("useClickThrough 不再持有选择器字面量（只从契约导入）", () => {
    const src = readFileSync(join(process.cwd(), "src", "widget", "useClickThrough.ts"), "utf8");
    expect(src).toContain('from "./hit-regions"');
    expect(src).not.toMatch(/const\s+SELECTOR\s*=/);
    expect(src).not.toMatch(/const\s+OVERLAY_SELECTOR\s*=/);
  });
});
