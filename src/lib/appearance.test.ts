/**
 * C4（外观单一写入端）回归：
 *  - `themeInputs` 是「主题引擎消费字段 + 作用域维度」的唯一派生，变更检测
 *    （SettingsSync selector）与快照解析（resolveAppearanceSnapshot）共用；
 *  - 作用域解析只读这份输入：浮窗档覆盖全局档，follow / desktop 原样；
 *  - **hydration / LS 回读走 applyAppearanceState**：浮窗作用域（settings /
 *    quick-note）在静默写入路径上也只落浮窗主题，不会被全局档刷回来。
 *
 * 事故背景：这两条静默路径此前直接 `applySettings(state, …)`（全局档），浮窗
 * 在水合/回读完成的一刻被刷成全局主题，直到下一次外观变化才被作用域覆盖
 * ——「设置窗开着，桌面切了全局浅色，设置窗突然变白」。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

/** 本窗 label 与 DB 行：mock 闭包按调用时读取，便于同一文件内切换窗口角色。 */
const h = vi.hoisted(() => ({
  label: "settings" as string | null,
  rows: new Map<string, string>(),
  handlers: [] as ((event: { payload: unknown }) => void)[],
  revision: 1
}));

vi.mock("./tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    currentWindowLabel: () => h.label,
    invoke: async (cmd: string, args?: { key?: string; value?: string; settings?: Record<string, unknown> }) => {
      if (cmd === "get_setting") return h.rows.get(args?.key ?? "") ?? null;
      if (cmd === "set_setting") {
        h.rows.set(args?.key ?? "", args?.value ?? "");
        return undefined;
      }
      if (cmd === "prefs_snapshot") {
        const raw = h.rows.get("app:settings:v1");
        return { revision: h.revision, settings: raw ? JSON.parse(raw) : null };
      }
      if (cmd === "prefs_migrate") {
        h.revision += 1;
        return { revision: h.revision, settings: args?.settings ?? {} };
      }
      return null;
    }
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_event: string, handler: (event: { payload: unknown }) => void) => {
    h.handlers.push(handler);
    return () => {
      h.handlers = [];
    };
  }
}));

const LS_KEY = "focus-desk.settings.v1";
const DB_KEY = "app:settings:v1";

/** 全新模块图（store 以当前 LS 定稿，避免上一个用例的显影状态泄漏）。 */
async function freshModules() {
  vi.resetModules();
  const appearanceFields = await import("./appearance-fields");
  const scope = await import("./appearance-scope");
  const appearance = await import("./appearance");
  const store = await import("../store/settings-store");
  return { ...appearanceFields, ...scope, ...appearance, ...store };
}

const root = () => document.documentElement;
/** `applySettings` 把生效明暗档写成 data-theme（light = 亮档，glass = 暗档）。 */
const paintedMode = () => root().getAttribute("data-theme");

beforeEach(() => {
  localStorage.clear();
  h.rows.clear();
  h.handlers = [];
  h.revision = 1;
  h.label = "settings";
  root().removeAttribute("data-theme");
});

describe("themeInputs / 作用域解析（C4 单点派生）", () => {
  it("themeInputs = 外观字段 ∪ 作用域字段，且含浮窗档（变更检测必须能看见它）", async () => {
    const { themeInputs, appearanceSettingsFields, useSettingsStore } = await freshModules();
    const state = useSettingsStore.getState();
    const inputs = themeInputs(state);
    const appearanceKeys = Object.keys(appearanceSettingsFields(state));
    expect(Object.keys(inputs).sort()).toEqual([...appearanceKeys, "floatingThemeMode"].sort());
    // 外观字段逐个透传（不是空壳派生）。
    for (const key of appearanceKeys) {
      expect(inputs[key as keyof typeof inputs]).toEqual(
        (appearanceSettingsFields(state) as Record<string, unknown>)[key]
      );
    }
    expect(inputs.floatingThemeMode).toBe(state.floatingThemeMode);
  });

  it("resolveThemeMode：desktop 忽略浮窗档；settings/floating 在非 follow 时覆盖；follow 跟随全局", async () => {
    const { resolveThemeMode, resolveAppearanceSnapshot, useSettingsStore } = await freshModules();
    useSettingsStore.setState({ themeMode: "light", floatingThemeMode: "dark" });
    const state = useSettingsStore.getState();
    expect(resolveThemeMode("desktop", state)).toBe("light");
    expect(resolveThemeMode("settings", state)).toBe("dark");
    expect(resolveThemeMode("floating", state)).toBe("dark");
    expect(resolveAppearanceSnapshot("settings", state).themeMode).toBe("dark");
    // desktop / follow 原样返回同一引用（零拷贝路径不变）。
    expect(resolveAppearanceSnapshot("desktop", state)).toBe(state);
    useSettingsStore.setState({ floatingThemeMode: "follow" });
    expect(resolveAppearanceSnapshot("settings", useSettingsStore.getState())).toBe(useSettingsStore.getState());
  });
});

describe("静默写入路径的作用域感知（C4 单一写入端）", () => {
  it("state:prefs 投影：settings / quick-note 作用域落浮窗档，desktop 落全局档", async () => {
    const mod = await freshModules();
    h.handlers = [];
    await mod.hydrateSettingsFromBackend(); // 注册 state:prefs 订阅
    await vi.waitFor(() => expect(h.handlers.length).toBe(1));

    const payload = {
      revision: ++h.revision,
      // 全局亮档 + 浮窗暗档：两者必须可区分，否则「全局档被画出」与「浮窗档
      // 被画出」在断言上不可分。
      settings: { themeMode: "light", floatingThemeMode: "dark" }
    };
    // 设置窗：浮窗暗档生效。
    h.label = "settings";
    h.handlers[0]({ payload });
    expect(paintedMode()).toBe("glass");

    // 速记窗：同样是浮窗档。
    root().removeAttribute("data-theme");
    h.label = "quick-note";
    h.handlers[0]({ payload: { ...payload, revision: ++h.revision } });
    expect(paintedMode()).toBe("glass");

    // 桌面层：忽略浮窗档，跟随全局亮档（作用域判据只此一处）。
    root().removeAttribute("data-theme");
    h.label = "main";
    h.handlers[0]({ payload: { ...payload, revision: ++h.revision } });
    expect(paintedMode()).toBe("light");
  });

  it("DB 水合：浮窗作用域在静默水合里画浮窗主题，不被全局档刷回", async () => {
    h.rows.set(DB_KEY, JSON.stringify({ themeMode: "light", floatingThemeMode: "dark" }));
    h.label = "settings";
    const mod = await freshModules();
    expect(mod.useSettingsStore.getState().themeMode).toBe("system");
    expect(paintedMode()).toBeNull();

    await mod.hydrateSettingsFromBackend();

    // 水合完成：store 是全局亮档，但本窗（设置窗）画的是浮窗暗档。
    expect(mod.useSettingsStore.getState().themeMode).toBe("light");
    expect(mod.useSettingsStore.getState().floatingThemeMode).toBe("dark");
    expect(paintedMode()).toBe("glass");
  });

  it("reapplyTheme：幂等重放同样按作用域上色（presence 壁纸/空闲玻璃恢复路径）", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify({ themeMode: "dark", floatingThemeMode: "light" }));
    h.label = "quick-note";
    const mod = await freshModules();
    expect(paintedMode()).toBeNull();

    mod.reapplyTheme();
    expect(paintedMode()).toBe("light");

    // 同一份 store 态，桌面作用域重放回全局暗档——证明判据在写入端而非 store。
    h.label = "main";
    mod.reapplyTheme();
    expect(paintedMode()).toBe("glass");
  });
});
