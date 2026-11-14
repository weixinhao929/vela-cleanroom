import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { useSettingsStore } from "../store/settings-store";

/**
 * P2-6 跨语言契约：TS 默认设置 ↔ Rust fixture。
 * Rust 侧 settings_mirror.rs::default_fixture_parses_expected_fields 读同一文件；
 * 任一侧默认值改动而 fixture 未同步时，两边测试至少一侧失败。
 */
const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), "src-tauri/testdata/settings-default.json"), "utf8")
) as Record<string, unknown>;

describe("settings fixture 与 TS 默认值一致", () => {
  it("Rust 实际消费的关键字段", () => {
    const s = useSettingsStore.getState();
    const general = s.general as unknown as Record<string, unknown>;
    const extra = s.extra as unknown as Record<string, unknown>;
    const notifications = s.notifications as unknown as Record<string, unknown>;
    const f = fixture as {
      general: Record<string, unknown>;
      extra: Record<string, unknown>;
      notifications: Record<string, unknown>;
    };
    expect(general.language).toBe(f.general.language);
    expect(general.doubleTapSummon).toMatchObject(f.general.doubleTapSummon as object);
    expect(general.superPanel).toEqual(f.general.superPanel);
    expect((general.taskbar as { enabled: boolean }).enabled).toBe((f.general.taskbar as { enabled: boolean }).enabled);
    expect(general.media).toMatchObject({
      pauseOthers: (f.general.media as { pauseOthers: boolean }).pauseOthers,
      blockedSessions: (f.general.media as { blockedSessions: string[] }).blockedSessions
    });
    expect(extra.antiCapture).toBe(f.extra.antiCapture);
    for (const key of Object.keys(f.notifications)) {
      expect(notifications[key], `notifications.${key}`).toBe(f.notifications[key]);
    }
  });
});
