import { describe, expect, it } from "vitest";
import { groupAlwaysOnTop, isTopWidgetLayer, rendersOnLayer } from "./layer-preferences";
import { parseDockConfig, type WidgetInstance } from "./widget-store";

const instances: WidgetInstance[] = [
  { id: "a", type: "clock", x: 0, y: 0, w: 100, h: 100, z: 1, alwaysOnTop: true },
  { id: "b", type: "clock", x: 100, y: 0, w: 100, h: 100, z: 2 }
];
describe("independent native layers", () => {
  it("renders every instance on exactly one layer without promoting siblings", () => {
    for (const value of [true, false, undefined, "true"]) {
      expect(Number(rendersOnLayer(value, true, false)) + Number(rendersOnLayer(value, false, false))).toBe(1);
    }
    expect(rendersOnLayer(instances[0].alwaysOnTop, true, false)).toBe(true);
    expect(rendersOnLayer(instances[1].alwaysOnTop, true, false)).toBe(false);
  });
  it("consolidates editing on bottom without changing preferences", () => {
    expect(rendersOnLayer(true, true, true)).toBe(false);
    expect(rendersOnLayer(true, false, true)).toBe(true);
    expect(rendersOnLayer(true, true, false)).toBe(true);
  });
  it("follows the current group member rather than any pinned sibling", () => {
    expect(groupAlwaysOnTop("a", instances)).toBe(true);
    expect(groupAlwaysOnTop("b", instances)).toBe(false);
    expect(groupAlwaysOnTop("missing", instances)).toBe(false);
  });
  it("parses screen and layer independently", () => {
    window.location.hash = "screen=12&layer=top";
    expect(isTopWidgetLayer()).toBe(true);
    window.location.hash = "screen=12&layer=bottom";
    expect(isTopWidgetLayer()).toBe(false);
  });
  it("preserves island topmost independently and rejects truthy strings", () => {
    expect(parseDockConfig(JSON.stringify({ version: 2, alwaysOnTop: true })).alwaysOnTop).toBe(true);
    expect(parseDockConfig(JSON.stringify({ version: 2, alwaysOnTop: "true" })).alwaysOnTop).toBe(false);
    expect(parseDockConfig(JSON.stringify({ version: 2 })).alwaysOnTop).toBe(false);
  });
});
