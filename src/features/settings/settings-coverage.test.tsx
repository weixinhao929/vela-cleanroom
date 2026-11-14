/**
 * 设置页覆盖率契约（2026-10-19 全量设置项核查）。
 *
 * 历史缺陷：新增 widget 类型时忘了在 `WidgetTypeConfigFields` 里登记配置组件
 * （秒表就是这样——schema / 组件 / 齿轮弹层都有，唯独「更多设置」页什么都没有），
 * 用户按设置页找选项必然扑空，且没有任何测试会红。
 *
 * 这里对**每个有 config schema 的注册类型**渲染一次空配置，断言至少产出一条
 * 设置行。空配置下就能渲染，说明入口存在；不渲染的类型必须显式列进
 * ALLOWED_EMPTY 并写明理由（例如纯数据型组件没有任何可配字段）。
 */
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

import { WIDGET_CONFIG_SCHEMAS, defaultWidgetConfig } from "../../widget/config-schemas";
import { WIDGET_LOADERS } from "../../widget/registry";
import { CONFIGURED_WIDGET_TYPES, WidgetTypeConfigFields } from "./widget-configs";

/** 允许在空配置下不渲染任何设置行的类型（附理由）。M4 起这些类型也保留
 *  空 schema 声明（保证 34 个注册类型都有单一声明），但配置入口不在
 *  widget-config / 不需要设置行。 */
const ALLOWED_EMPTY: Record<string, string> = {
  // 通知中心：配置项来自 Rust 侧通知开关，本组件渲染的是提示块而非设置行。
  notifications: "依赖运行期通知数据，空配置时只渲染说明块",
  // 剪贴板：同上是运行期列表 + 说明块。
  clipboard: "依赖运行期剪贴板数据，空配置时只渲染说明块",
  // 回收站：只有「自动清理天数」等，依赖 store 而非 config。
  recycle: "配置来自 store 而非 widget-config",
  // 亮度：滑条写系统设置，不持久化到 widget-config。
  brightness: "运行期系统设置，无 widget-config 字段",
  // 杂项：条目清单存在 dock 磁贴的 config.items，不属于实例配置。
  misc: "条目清单存在 dock 磁贴配置，无实例配置字段"
};

vi.mock("../../lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...actual, isTauri: () => false, invoke: vi.fn().mockResolvedValue(null) };
});

describe("设置页覆盖率", () => {
  it("每个有 config schema 的注册类型，空配置下都渲染出至少一条设置行", () => {
    const types = Object.keys(WIDGET_CONFIG_SCHEMAS).filter((t) => t in WIDGET_LOADERS);
    const missing: string[] = [];
    for (const type of types) {
      if (ALLOWED_EMPTY[type]) continue;
      const { container, unmount } = render(
        <WidgetTypeConfigFields type={type} instanceId={`probe-${type}`} config={{}} update={() => {}} />
      );
      if (container.querySelectorAll(".tm-setting-row").length === 0) missing.push(type);
      unmount();
    }
    expect(missing, `以下类型在「更多设置」里没有任何设置行：${missing.join(", ")}`).toEqual([]);
  });

  /* R5：注册表的结构孪生断言。上面那条是「渲染出来没有」，这条是「根本没登记」——
     秒表那次事故两种表现等价，但原因一个在组件里、一个在分派表里。分派表改成
     Record 之后，漏登记只可能漏在 CONFIG_FIELDS 这一处，这条断言直接点名。 */
  it("每个有 config schema 的注册类型都在 CONFIG_FIELDS 注册表里", () => {
    const missing = Object.keys(WIDGET_CONFIG_SCHEMAS)
      .filter((t) => t in WIDGET_LOADERS)
      .filter((t) => !ALLOWED_EMPTY[t])
      .filter((t) => !CONFIGURED_WIDGET_TYPES.includes(t));
    expect(missing, `以下类型没有在设置页注册表登记：${missing.join(", ")}`).toEqual([]);
  });

  /* §2.4：表单空配置（{}）下的控件初值必须与 `defaultWidgetConfig(type)` 一致——
     此前表单各自写 `(config.x as T) || default` / `config.x !== false` 的第二份
     默认值，改 spec 默认值表单不会跟随。这里钉三个代表字段（数组 / 布尔 / 枚举）。 */
  it("空配置下表单初值与 config-spec 默认值单源一致（sysbar.items / clock.showSeconds / weather.unit）", () => {
    const sysbar = render(
      <WidgetTypeConfigFields type="sysbar" instanceId="probe-sysbar" config={{}} update={() => {}} />
    );
    expect(sysbar.container.querySelectorAll(".sysbar-item-row.on").length).toBe(
      (defaultWidgetConfig("sysbar").items as string[]).length
    );
    sysbar.unmount();

    const clock = render(
      <WidgetTypeConfigFields type="clock" instanceId="probe-clock" config={{}} update={() => {}} />
    );
    const seconds = clock.container.querySelector<HTMLElement>('button[role="switch"][aria-label="显示秒"]');
    expect(seconds?.getAttribute("aria-checked")).toBe(String(defaultWidgetConfig("clock").showSeconds === true));
    clock.unmount();

    const weather = render(
      <WidgetTypeConfigFields type="weather" instanceId="probe-weather" config={{}} update={() => {}} />
    );
    const unit = defaultWidgetConfig("weather").unit;
    const selected = weather.container.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]');
    expect(selected?.textContent).toBe(unit === "fahrenheit" ? "°F" : "°C");
    weather.unmount();
  });
});
