/**
 * P1-04 装配级回归：低功耗动效开关必须「只经 SettingsSync 装配」就生效。
 *
 * 事故成因：`themeEnvOf` 与 `SettingsSync` 各手写一份 9 字段动效环境，都漏了
 * `lowPowerMotion`；而 `appearanceSettingsFields`（selector）也没带该字段——
 * 于是 store 里开关翻到 true 之后，既没有 effect 重跑，`applySettings` 也读不到
 * `lowPowerMotion`，`data-low-power-motion` 恒 "0"、四个常驻特效继续全速跑，
 * 设置页却把四项显示为「关」。单元测试之所以全绿，是因为它直接给
 * `applySettings` 喂了 lowPowerMotion。
 *
 * 本文件不 mock 主题引擎、也不直接调 applySettings：只 render <SettingsSync/> +
 * 改 store，断言 <html> 上的属性——这正是生产路径。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

/* 精简卫星入口（taskbar-net 等）也会挂 SettingsSync；这些 mock 只是挡住 IPC
   与本测试无关的副作用（真实 IPC 在 jsdom 里本就不存在，mock 让失败更明确）。 */
vi.mock("@tauri-apps/api/core", async () => (await import("../test/tauri-mock")).coreMock());
vi.mock("@tauri-apps/api/event", async () => (await import("../test/tauri-mock")).eventMock());

import { SettingsSync } from "./SettingsSync";
import { LOW_POWER_FX_FORCED_OFF } from "../lib/theme-engine";
import { useSettingsStore, type ExtraSettings } from "../store/settings-store";

const root = () => document.documentElement;

/** extra 字段级写入（等价于设置页 setExtra 的 store 侧效果；不落盘、不广播）。 */
function setExtra(patch: Partial<ExtraSettings>) {
  act(() => {
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, ...patch } }));
  });
}

function fxOffIds(): string[] {
  const raw = root().getAttribute("data-fx-off");
  return raw ? raw.split(" ") : [];
}

describe("P1-04 SettingsSync · 低功耗动效装配", () => {
  beforeEach(() => {
    localStorage.clear();
    // 起点：低功耗关、无用户关闭的特效（避免上一个用例的 extra 泄漏）。
    useSettingsStore.setState((s) => ({
      extra: { ...s.extra, lowPowerMotion: false, fxToggles: {} }
    }));
    root().removeAttribute("data-low-power-motion");
    root().removeAttribute("data-fx-off");
  });

  it("store 打开 lowPowerMotion → data-low-power-motion=1 且四项进 data-fx-off；关闭后恢复", () => {
    render(<SettingsSync />);
    // 初始装配即写 "0"（applySettings 恒写该属性，不依赖低功耗）。
    expect(root().getAttribute("data-low-power-motion")).toBe("0");
    expect(fxOffIds()).toEqual([]);

    // 只翻 store 开关：selector（appearanceSettingsFields）必须包含 lowPowerMotion
    // 才会触发 effect 重跑——漏字段时这里会一直是 "0"。
    setExtra({ lowPowerMotion: true });
    expect(root().getAttribute("data-low-power-motion")).toBe("1");
    const off = fxOffIds();
    for (const id of LOW_POWER_FX_FORCED_OFF) {
      expect(off, `data-fx-off 必须含 ${id}`).toContain(id);
    }
    expect(off).toHaveLength(LOW_POWER_FX_FORCED_OFF.length);

    // 翻回：属性回 "0"，没有用户关闭项时 data-fx-off 整体移除（不残留空串）。
    setExtra({ lowPowerMotion: false });
    expect(root().getAttribute("data-low-power-motion")).toBe("0");
    expect(root().getAttribute("data-fx-off")).toBeNull();
  });

  it("用户自己的特效关闭项在低功耗开关前后原样保留（是叠加，不是覆盖）", () => {
    setExtra({ fxToggles: { shinyText: false } });
    render(<SettingsSync />);
    expect(fxOffIds()).toEqual(["shinyText"]);

    setExtra({ lowPowerMotion: true });
    const onLowPower = fxOffIds();
    expect(onLowPower[0]).toBe("shinyText");
    for (const id of LOW_POWER_FX_FORCED_OFF) expect(onLowPower).toContain(id);

    setExtra({ lowPowerMotion: false });
    // 关闭低功耗不得把用户原设置一起清掉（AnimationPage 的开关显示依据同一份）。
    expect(fxOffIds()).toEqual(["shinyText"]);
    expect(root().getAttribute("data-low-power-motion")).toBe("0");
    expect(useSettingsStore.getState().extra.lowPowerMotion).toBe(false);
  });
});
