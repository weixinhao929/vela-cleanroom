import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SettingRow, SettingToggleRow } from "./shared";

/** 行身份是**声明**出来的，不从标题派生：改标题 / 换语言 / 同页同名行都不会
 *  悄悄改变 `data-setting-id`（搜索词条按它定位，见 settings-jump）。 */
describe("设置行的稳定身份", () => {
  it("SettingRow 把 id 原样写到 data-setting-id", () => {
    const { container } = render(
      <SettingRow id="style.primary-color" title="主色" desc="强调色">
        <span />
      </SettingRow>
    );
    expect(container.querySelector(".tm-setting-row")?.getAttribute("data-setting-id")).toBe("style.primary-color");
  });

  it("没登记 id 的行不带身份（只按标题兜底，不假装有稳定身份）", () => {
    const { container } = render(
      <SettingRow title="主色" desc="强调色">
        <span />
      </SettingRow>
    );
    expect(container.querySelector(".tm-setting-row")?.hasAttribute("data-setting-id")).toBe(false);
  });

  it("身份与标题文案解耦：改标题不影响 id", () => {
    const first = render(
      <SettingToggleRow id="general.autostart" title="开机启动" desc="登录时自动启动" on onChange={() => {}} />
    );
    const second = render(
      <SettingToggleRow id="general.autostart" title="开机时自动运行" desc="登录时自动启动" on onChange={() => {}} />
    );
    const id = (c: HTMLElement) => c.querySelector(".tm-setting-row")?.getAttribute("data-setting-id");
    expect(id(first.container)).toBe("general.autostart");
    expect(id(second.container)).toBe("general.autostart");
  });

  it("Title 仍然渲染翻译后的文案（身份不承担展示职责）", () => {
    const { container } = render(
      <SettingToggleRow id="general.desktop-icons" title="显示桌面图标" desc="显隐" on onChange={() => {}} />
    );
    expect(container.querySelector(".tm-setting-title")?.textContent).toBe("显示桌面图标");
  });
});
