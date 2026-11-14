import { describe, expect, it } from "vitest";

/** §4.5 快捷键录制/归一/查重纯函数回归。 */
import {
  APP_SHORTCUT_DESCS,
  APP_SHORTCUT_IDS,
  APP_SHORTCUT_LABELS,
  APP_SHORTCUT_SCOPES,
  DEFAULT_APP_SHORTCUTS,
  DEFAULT_SHORTCUTS,
  SHORTCUT_ACTIONS,
  SHORTCUT_LABELS,
  SHORTCUT_UNBOUND,
  acceleratorFromEvent,
  appShortcutDef,
  appShortcutIdsForScope,
  findDuplicate,
  hasModifier,
  isExitEditFallbackKey,
  isShortcutBound,
  keyNameFromCode,
  normalizeAccelerator,
  resolveAppShortcut,
  toRustAccelerator,
  type AppShortcutConfig
} from "./shortcuts";
import { APP_SHORTCUT_DEFS, SHORTCUT_DEFS, type ShortcutDef } from "./shortcut-catalog";

const keydown = (
  code: string,
  key: string,
  mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }> = {}
) => ({
  code,
  key,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift,
  metaKey: !!mods.meta
});

describe("shortcuts 工具", () => {
  it("event.code 归并 Key/Digit 前缀，其余按原名", () => {
    expect(keyNameFromCode("KeyD")).toBe("D");
    expect(keyNameFromCode("Digit1")).toBe("1");
    expect(keyNameFromCode("Space")).toBe("Space");
    expect(keyNameFromCode("ArrowUp")).toBe("ArrowUp");
    expect(keyNameFromCode("Numpad0")).toBe("Numpad0");
    expect(keyNameFromCode("F9")).toBe("F9");
  });

  it("从 keydown 构造组合键；纯修饰键返回 null 继续等待", () => {
    expect(acceleratorFromEvent(keydown("KeyD", "d", { ctrl: true, alt: true }))).toBe("Ctrl+Alt+D");
    expect(acceleratorFromEvent(keydown("Space", " ", { ctrl: true }))).toBe("Ctrl+Space");
    expect(acceleratorFromEvent(keydown("F9", "F9", { alt: true }))).toBe("Alt+F9");
    expect(acceleratorFromEvent(keydown("ControlLeft", "Control", { ctrl: true }))).toBeNull();
    expect(acceleratorFromEvent(keydown("Shift", "Shift", { shift: true }))).toBeNull();
    // 无修饰也是合法组合字符串（保存前另有 hasModifier 门槛拦截）。
    expect(acceleratorFromEvent(keydown("KeyA", "a"))).toBe("A");
  });

  it("归一化折叠同义修饰键与写法差异，排序后比较", () => {
    expect(normalizeAccelerator("Ctrl+Alt+D")).toBe(normalizeAccelerator("control+alt+KeyD"));
    expect(normalizeAccelerator("ALT+CTRL+KeyD")).toBe(normalizeAccelerator("Ctrl+Alt+D"));
    expect(normalizeAccelerator("Ctrl+Win+KeyX")).toBe(normalizeAccelerator("Super+Control+X"));
    expect(normalizeAccelerator("")).toBe("");
  });

  it("查重：等价写法算冲突，自身与不同键不算", () => {
    const cfg = { ...DEFAULT_SHORTCUTS };
    // 与 toggle-layer 默认值 Ctrl+Alt+D 等价的另一种写法。
    expect(findDuplicate(cfg, "new-task", "control+alt+KeyD")).toBe("toggle-layer");
    expect(findDuplicate(cfg, "new-task", "Ctrl+Alt+KeyD")).toBe("toggle-layer");
    expect(findDuplicate(cfg, "new-task", "Ctrl+Alt+N")).toBeNull(); // 与自身相同不算
    expect(findDuplicate(cfg, "new-task", "Ctrl+Shift+N")).toBeNull();
  });

  it("修饰键门槛与 Win→Super 别名转换", () => {
    expect(hasModifier("Ctrl+Alt+D")).toBe(true);
    expect(hasModifier("A")).toBe(false);
    expect(toRustAccelerator("Ctrl+Win+KeyX")).toBe("Ctrl+Super+KeyX");
    expect(toRustAccelerator("Ctrl+Alt+D")).toBe("Ctrl+Alt+D");
  });

  it("[HOTKEY] 默认表覆盖全部动作、有默认键的每项带修饰键且互不冲突（shortcuts.rs 同款约束）", () => {
    expect(Object.keys(DEFAULT_SHORTCUTS).sort()).toEqual([...SHORTCUT_ACTIONS].sort());
    expect(Object.keys(SHORTCUT_LABELS).sort()).toEqual([...SHORTCUT_ACTIONS].sort());
    const seen = new Set<string>();
    const unbound: string[] = [];
    for (const a of SHORTCUT_ACTIONS) {
      expect(SHORTCUT_LABELS[a]).toBeTruthy();
      if (!isShortcutBound(DEFAULT_SHORTCUTS[a])) {
        unbound.push(a);
        continue;
      }
      expect(hasModifier(DEFAULT_SHORTCUTS[a])).toBe(true);
      const norm = normalizeAccelerator(DEFAULT_SHORTCUTS[a]);
      expect(seen.has(norm)).toBe(false);
      seen.add(norm);
    }
    //
    expect(unbound).toEqual([
      "taskbar:toggle",
      "win-topmost",
      "win-opacity-up",
      "win-opacity-down",
      "win-center",
      "win-snap-left",
      "win-snap-right",
      "vd-move-left",
      "vd-move-right",
      "sys-proxy",
      "sys-contrast"
    ]);
  });

  it("[HOTKEY] toggle-palette：默认 Ctrl+Alt+K，录制得到同一写法，与其它行双向查重", () => {
    expect(SHORTCUT_ACTIONS).toContain("toggle-palette");
    expect(DEFAULT_SHORTCUTS["toggle-palette"]).toBe("Ctrl+Alt+K");
    // 设置页录制 Ctrl+Alt+K 得到与默认值相同的字符串（恢复默认按钮据此判等）。
    expect(acceleratorFromEvent(keydown("KeyK", "k", { ctrl: true, alt: true }))).toBe("Ctrl+Alt+K");
    const cfg = { ...DEFAULT_SHORTCUTS };
    // 别的动作想占 Ctrl+Alt+K → 报与 toggle-palette 冲突；反向同理。
    expect(findDuplicate(cfg, "new-task", "control+alt+KeyK")).toBe("toggle-palette");
    expect(findDuplicate(cfg, "toggle-palette", "Ctrl+Alt+Q")).toBe("quick-note");
    expect(findDuplicate(cfg, "toggle-palette", "Ctrl+Alt+K")).toBeNull();
    // 窗口内 Ctrl+K 与全局 Ctrl+Alt+K 是不同组合（不会因默认值互相吞键）。
    expect(normalizeAccelerator("Ctrl+K")).not.toBe(normalizeAccelerator(DEFAULT_SHORTCUTS["toggle-palette"]));
  });

  it("[ISLAND-LINK] toggle-dock / open-dock-panel：默认 Ctrl+Alt+I / Ctrl+Alt+O，双向查重", () => {
    //
    expect(SHORTCUT_ACTIONS).toHaveLength(23);
    expect(SHORTCUT_ACTIONS).toContain("toggle-dock");
    expect(SHORTCUT_ACTIONS).toContain("open-dock-panel");
    expect(DEFAULT_SHORTCUTS["toggle-dock"]).toBe("Ctrl+Alt+I");
    expect(DEFAULT_SHORTCUTS["open-dock-panel"]).toBe("Ctrl+Alt+O");
    // 录制得到与默认值相同的字符串（恢复默认按钮据此判等）。
    expect(acceleratorFromEvent(keydown("KeyI", "i", { ctrl: true, alt: true }))).toBe("Ctrl+Alt+I");
    expect(acceleratorFromEvent(keydown("KeyO", "o", { ctrl: true, alt: true }))).toBe("Ctrl+Alt+O");
    const cfg = { ...DEFAULT_SHORTCUTS };
    // 别的动作想占 Ctrl+Alt+I / O → 报与新动作冲突；新动作想占别人的 → 反向命中；两新动作之间也互斥。
    expect(findDuplicate(cfg, "new-task", "control+alt+KeyI")).toBe("toggle-dock");
    expect(findDuplicate(cfg, "quick-note", "Ctrl+Alt+O")).toBe("open-dock-panel");
    expect(findDuplicate(cfg, "toggle-dock", "Ctrl+Alt+K")).toBe("toggle-palette");
    expect(findDuplicate(cfg, "open-dock-panel", "Ctrl+Alt+I")).toBe("toggle-dock");
    expect(findDuplicate(cfg, "toggle-dock", "Ctrl+Alt+I")).toBeNull();
    // 标签避开既有 UI 标题「灵动岛」「灵动岛面板」（按文本定位的测试/辅助技术不会命中两处）。
    expect(SHORTCUT_LABELS["toggle-dock"]).toBe("显隐灵动岛");
    expect(SHORTCUT_LABELS["open-dock-panel"]).toBe("打开灵动岛面板");
  });

  it("[TB-TRAY] taskbar:reset-state 默认 Ctrl+Alt+Shift+F1（标杆热键）、可录制、双向查重", () => {
    expect(SHORTCUT_ACTIONS).toContain("taskbar:reset-state");
    expect(DEFAULT_SHORTCUTS["taskbar:reset-state"]).toBe("Ctrl+Alt+Shift+F1");
    expect(isShortcutBound(DEFAULT_SHORTCUTS["taskbar:reset-state"])).toBe(true);
    // 录制 Ctrl+Alt+Shift+F1 得到与默认值相同的字符串（恢复默认按钮据此判等）；
    // 下发 Rust 不需要别名转换（无 Win 键）。
    expect(acceleratorFromEvent(keydown("F1", "F1", { ctrl: true, alt: true, shift: true }))).toBe("Ctrl+Alt+Shift+F1");
    expect(toRustAccelerator("Ctrl+Alt+Shift+F1")).toBe("Ctrl+Alt+Shift+F1");
    const cfg = { ...DEFAULT_SHORTCUTS };
    // 别的动作想占 Ctrl+Alt+Shift+F1 → 报与 reset-state 冲突（等价写法亦然）；反向同理。
    expect(findDuplicate(cfg, "new-task", "Ctrl+Alt+Shift+F1")).toBe("taskbar:reset-state");
    expect(findDuplicate(cfg, "quick-note", "shift+control+alt+F1")).toBe("taskbar:reset-state");
    expect(findDuplicate(cfg, "taskbar:reset-state", "Ctrl+Alt+K")).toBe("toggle-palette");
    expect(findDuplicate(cfg, "taskbar:reset-state", "Ctrl+Alt+Shift+F1")).toBeNull();
    // 少一个 Shift 的 Ctrl+Alt+F1 是另一组合，不与默认值冲突。
    expect(findDuplicate(cfg, "new-task", "Ctrl+Alt+F1")).toBeNull();
    expect(SHORTCUT_LABELS["taskbar:reset-state"]).toBe("重置任务栏状态");
  });

  it("[TB-TRAY] taskbar:toggle 出厂未绑定：空串哨兵、查重不把空串当键、录制后正常参与查重", () => {
    expect(SHORTCUT_ACTIONS).toContain("taskbar:toggle");
    expect(DEFAULT_SHORTCUTS["taskbar:toggle"]).toBe(SHORTCUT_UNBOUND);
    expect(SHORTCUT_UNBOUND).toBe("");
    expect(isShortcutBound(SHORTCUT_UNBOUND)).toBe(false);
    expect(isShortcutBound("   ")).toBe(false);
    expect(isShortcutBound("Ctrl+Alt+T")).toBe(true);
    // 未绑定行不会与任何动作「冲突」：其它动作的查重也不会误报到它。
    const cfg = { ...DEFAULT_SHORTCUTS };
    expect(findDuplicate(cfg, "taskbar:toggle", SHORTCUT_UNBOUND)).toBeNull();
    expect(findDuplicate(cfg, "new-task", "Ctrl+Shift+T")).toBeNull();
    // 「恢复默认」= 回到未绑定；hasModifier 对空串为 false（录制器不会产生空串，
    // 该门槛只拦无修饰的真实按键）。
    expect(hasModifier(SHORTCUT_UNBOUND)).toBe(false);
    expect(normalizeAccelerator(SHORTCUT_UNBOUND)).toBe("");
    // 用户录制后与其它行无差别：双向查重覆盖它。
    const bound = { ...DEFAULT_SHORTCUTS, "taskbar:toggle": "Ctrl+Alt+T" };
    expect(findDuplicate(bound, "quick-note", "control+alt+KeyT")).toBe("taskbar:toggle");
    expect(findDuplicate(bound, "taskbar:toggle", "Ctrl+Alt+Shift+F1")).toBe("taskbar:reset-state");
    expect(findDuplicate(bound, "taskbar:toggle", "Ctrl+Alt+T")).toBeNull();
    expect(SHORTCUT_LABELS["taskbar:toggle"]).toBe("开关任务栏外观");
  });
});

/* ------------------------------------------------------------------ *
 * 第四轮「快捷键目录」：八张逐键表合成一张目录（shortcut-catalog.ts），
 * 派生出的旧表名必须与改动前**逐项相等**（顺序 + 值），否则消费方静默漂移。
 * 下面的 LEGACY_* 就是改动前的字面量表快照。
 * ------------------------------------------------------------------ */

/** 改动前的 SHORTCUT_ACTIONS（设置页展示顺序）。 */
const LEGACY_ACTIONS = [
  "toggle-pomodoro",
  "toggle-layer",
  "toggle-edit",
  "show-settings",
  "new-task",
  "quick-note",
  "toggle-palette",
  "toggle-dock",
  "open-dock-panel",
  "open-launcher",
  "taskbar:toggle",
  "taskbar:reset-state",
  "screenshot",
  "win-topmost",
  "win-opacity-up",
  "win-opacity-down",
  "win-center",
  "win-snap-left",
  "win-snap-right",
  "vd-move-left",
  "vd-move-right",
  "sys-proxy",
  "sys-contrast"
] as const;

/** 改动前的 DEFAULT_SHORTCUTS。 */
const LEGACY_DEFAULTS: Record<string, string> = {
  "toggle-pomodoro": "Ctrl+Alt+Space",
  "toggle-layer": "Ctrl+Alt+D",
  "toggle-edit": "Ctrl+Alt+E",
  "show-settings": "Ctrl+Alt+S",
  "new-task": "Ctrl+Alt+N",
  "quick-note": "Ctrl+Alt+Q",
  "toggle-palette": "Ctrl+Alt+K",
  "toggle-dock": "Ctrl+Alt+I",
  "open-dock-panel": "Ctrl+Alt+O",
  "open-launcher": "Ctrl+Alt+L",
  "taskbar:toggle": "",
  "taskbar:reset-state": "Ctrl+Alt+Shift+F1",
  screenshot: "Ctrl+Alt+X",
  "win-topmost": "",
  "win-opacity-up": "",
  "win-opacity-down": "",
  "win-center": "",
  "win-snap-left": "",
  "win-snap-right": "",
  "vd-move-left": "",
  "vd-move-right": "",
  "sys-proxy": "",
  "sys-contrast": ""
};

/** 改动前的 SHORTCUT_LABELS（i18n 键）。 */
const LEGACY_LABELS: Record<string, string> = {
  "toggle-pomodoro": "开始 / 暂停专注",
  "toggle-layer": "显示 / 隐藏小组件",
  "toggle-edit": "切换编辑模式",
  "show-settings": "打开设置",
  "new-task": "新建任务",
  "quick-note": "全局速记",
  "toggle-palette": "呼出命令面板",
  "toggle-dock": "显隐灵动岛",
  "open-dock-panel": "打开灵动岛面板",
  "open-launcher": "打开应用启动台",
  "taskbar:toggle": "开关任务栏外观",
  "taskbar:reset-state": "重置任务栏状态",
  screenshot: "截图",
  "win-topmost": "前台窗口置顶切换",
  "win-opacity-up": "前台窗口透明度 +",
  "win-opacity-down": "前台窗口透明度 -",
  "win-center": "前台窗口居中",
  "win-snap-left": "前台窗口贴左半屏",
  "win-snap-right": "前台窗口贴右半屏",
  "vd-move-left": "前台窗口移到上一虚拟桌面",
  "vd-move-right": "前台窗口移到下一虚拟桌面",
  "sys-proxy": "切换系统代理",
  "sys-contrast": "切换高对比度"
};

/** 改动前的 APP_SHORTCUT_IDS（设置页行序）。 */
const LEGACY_APP_IDS = ["view-1", "view-2", "view-3", "palette", "settings-search", "exit-edit"] as const;

/** 改动前的 DEFAULT_APP_SHORTCUTS。 */
const LEGACY_APP_DEFAULTS: Record<string, { enabled: boolean; accel: string }> = {
  "view-1": { enabled: true, accel: "Ctrl+1" },
  "view-2": { enabled: true, accel: "Ctrl+2" },
  "view-3": { enabled: true, accel: "Ctrl+3" },
  palette: { enabled: true, accel: "Ctrl+K" },
  "settings-search": { enabled: true, accel: "Ctrl+K" },
  "exit-edit": { enabled: true, accel: "Escape" }
};

/** 改动前的 APP_SHORTCUT_SCOPES。 */
const LEGACY_APP_SCOPES: Record<string, "main" | "settings"> = {
  "view-1": "main",
  "view-2": "main",
  "view-3": "main",
  palette: "main",
  "settings-search": "settings",
  "exit-edit": "main"
};

/** 改动前的 APP_SHORTCUT_LABELS / DESC(键 → 值)。 */
const LEGACY_APP_LABELS: Record<string, string> = {
  "view-1": "切换到视图 1",
  "view-2": "切换到视图 2",
  "view-3": "切换到视图 3",
  palette: "呼出命令面板",
  "settings-search": "聚焦设置搜索",
  "exit-edit": "退出编辑模式"
};

const LEGACY_APP_DESCS: Record<string, string> = {
  "view-1": "主窗口内切到第一个视图",
  "view-2": "主窗口内切到第二个视图",
  "view-3": "主窗口内切到第三个视图",
  palette: "桌面小组件层呼出 / 收起命令面板；设置窗口内同一按键改为聚焦设置搜索",
  "settings-search": "设置窗口内聚焦搜索框；桌面小组件层同一按键改为呼出命令面板",
  "exit-edit": "编辑模式下的兜底退出"
};

/** 目录的宽类型视图（const 元组上读可选字段要收宽，测试里遍历用）。 */
const globalDefs: readonly ShortcutDef[] = SHORTCUT_DEFS;
const appDefs: readonly ShortcutDef[] = APP_SHORTCUT_DEFS;

describe("快捷键目录：派生表与改动前逐项一致", () => {
  it("全局目录顺序 = SHORTCUT_ACTIONS = DEFAULT_SHORTCUTS / SHORTCUT_LABELS 的键序", () => {
    expect(SHORTCUT_ACTIONS).toEqual([...LEGACY_ACTIONS]);
    expect(SHORTCUT_DEFS.map((d) => d.id)).toEqual([...LEGACY_ACTIONS]);
    expect(Object.keys(DEFAULT_SHORTCUTS)).toEqual([...LEGACY_ACTIONS]);
    expect(Object.keys(SHORTCUT_LABELS)).toEqual([...LEGACY_ACTIONS]);
  });

  it("每个目录项都有 id / defaultAccel / label，scope 恒为 global（应用内动作不进这张表）", () => {
    for (const def of globalDefs) {
      expect(def.id).toBeTruthy();
      expect(typeof def.defaultAccel).toBe("string");
      expect(def.label).toBeTruthy();
      expect(def.scope).toBe("global");
      // 应用内专有字段不该出现在全局动作上。
      expect(def.viewSlot).toBeUndefined();
    }
    // 全局动作没有副标题（设置页那行不渲染 desc）。
    expect(globalDefs.every((d) => d.desc === undefined)).toBe(true);
  });

  it("默认键与标签逐项等于改动前的表", () => {
    expect(DEFAULT_SHORTCUTS).toEqual(LEGACY_DEFAULTS);
    expect(SHORTCUT_LABELS).toEqual(LEGACY_LABELS);
    for (const def of globalDefs) {
      expect((DEFAULT_SHORTCUTS as Record<string, string>)[def.id]).toBe(def.defaultAccel);
      expect((SHORTCUT_LABELS as Record<string, string>)[def.id]).toBe(def.label);
    }
  });

  it("应用内目录派生五张旧表：ids / defaults / labels / scopes / descs 逐项一致", () => {
    expect(APP_SHORTCUT_IDS).toEqual([...LEGACY_APP_IDS]);
    expect(APP_SHORTCUT_DEFS.map((d) => d.id)).toEqual([...LEGACY_APP_IDS]);
    expect(DEFAULT_APP_SHORTCUTS).toEqual(LEGACY_APP_DEFAULTS);
    expect(APP_SHORTCUT_LABELS).toEqual(LEGACY_APP_LABELS);
    expect(APP_SHORTCUT_SCOPES).toEqual(LEGACY_APP_SCOPES);
    expect(APP_SHORTCUT_DESCS).toEqual(LEGACY_APP_DESCS);
    for (const def of appDefs) {
      expect(def.label).toBeTruthy();
      expect(def.desc).toBeTruthy();
      expect(def.scope === "main" || def.scope === "settings").toBe(true);
    }
  });

  it("视图槽位：view-1/2/3 → 0/1/2，其余应用内动作没有槽位", () => {
    expect(appDefs.filter((d) => d.viewSlot !== undefined).map((d) => [d.id, d.viewSlot])).toEqual([
      ["view-1", 0],
      ["view-2", 1],
      ["view-3", 2]
    ]);
    expect(appShortcutDef("palette").viewSlot).toBeUndefined();
    expect(appShortcutDef("exit-edit").viewSlot).toBeUndefined();
  });

  it("commandId 只登记同一意图的命令（映射表固定，命令是否存在由 commands 侧测试兜底）", () => {
    const mapping = Object.fromEntries(
      [...globalDefs, ...appDefs].filter((d) => d.commandId).map((d) => [d.id, d.commandId as string] as const)
    );
    expect(mapping).toEqual({
      "toggle-pomodoro": "pomodoro",
      "toggle-edit": "edit-mode",
      "show-settings": "settings",
      screenshot: "screenshot",
      "win-topmost": "win-topmost",
      "win-opacity-up": "win-opacity-up",
      "win-opacity-down": "win-opacity-down",
      "win-center": "win-center",
      "win-snap-left": "win-snap-left",
      "win-snap-right": "win-snap-right",
      "vd-move-left": "vd-move-left",
      "vd-move-right": "vd-move-right",
      "sys-proxy": "sys-proxy",
      "sys-contrast": "sys-contrast",
      "exit-edit": "edit-mode"
    });
  });
});

describe("应用内快捷键按作用域分发", () => {
  const cfg = (): AppShortcutConfig => ({ ...DEFAULT_APP_SHORTCUTS });

  it("appShortcutIdsForScope 只给该作用域的 id，顺序 = 目录顺序", () => {
    expect(appShortcutIdsForScope("main")).toEqual(["view-1", "view-2", "view-3", "palette", "exit-edit"]);
    expect(appShortcutIdsForScope("settings")).toEqual(["settings-search"]);
    // 旧的三处分发点硬编码子集之和 = 目录全集（不重不漏）。
    const covered = [...appShortcutIdsForScope("main"), ...appShortcutIdsForScope("settings")];
    expect(covered.sort()).toEqual([...APP_SHORTCUT_IDS].sort());
  });

  it("resolveAppShortcut：Ctrl+1/2/3 落视图槽位，Ctrl+K 主窗给 palette、设置窗给 settings-search", () => {
    const c = cfg();
    expect(resolveAppShortcut(c, "main", keydown("Digit1", "1", { ctrl: true }))).toBe("view-1");
    expect(resolveAppShortcut(c, "main", keydown("Digit2", "2", { ctrl: true }))).toBe("view-2");
    expect(resolveAppShortcut(c, "main", keydown("Digit3", "3", { ctrl: true }))).toBe("view-3");
    expect(resolveAppShortcut(c, "main", keydown("KeyK", "k", { ctrl: true }))).toBe("palette");
    expect(resolveAppShortcut(c, "settings", keydown("KeyK", "k", { ctrl: true }))).toBe("settings-search");
    // 跨作用域不串台：设置窗内 Ctrl+1 不切视图，主窗内也没有 settings-search。
    expect(resolveAppShortcut(c, "settings", keydown("Digit1", "1", { ctrl: true }))).toBeNull();
    expect(resolveAppShortcut(c, "main", keydown("KeyX", "x", { ctrl: true, alt: true }))).toBeNull();
  });

  it("停用 / 改绑后命中随之变化（enabled + accel 都参与）", () => {
    const c = cfg();
    c.palette = { enabled: false, accel: "Ctrl+K" };
    expect(resolveAppShortcut(c, "main", keydown("KeyK", "k", { ctrl: true }))).toBeNull();
    c.palette = { enabled: true, accel: "Ctrl+Shift+P" };
    expect(resolveAppShortcut(c, "main", keydown("KeyK", "k", { ctrl: true }))).toBeNull();
    expect(resolveAppShortcut(c, "main", keydown("KeyP", "p", { ctrl: true, shift: true }))).toBe("palette");
    c["view-1"] = { enabled: false, accel: "Ctrl+1" };
    expect(resolveAppShortcut(c, "main", keydown("Digit1", "1", { ctrl: true }))).toBeNull();
  });

  it("同作用域撞键：目录在前者生效（与设置页「后者不生效」的提示同一口径）", () => {
    const c = cfg();
    c.palette = { enabled: true, accel: "Ctrl+1" };
    expect(resolveAppShortcut(c, "main", keydown("Digit1", "1", { ctrl: true }))).toBe("view-1");
    // 反过来：exit-edit 抢 view-3 的键，view-3 在目录里更靠前，仍归 view-3。
    c["exit-edit"] = { enabled: true, accel: "Ctrl+3" };
    expect(resolveAppShortcut(c, "main", keydown("Digit3", "3", { ctrl: true }))).toBe("view-3");
  });

  it("exit-edit：Escape 命中退出编辑；兜底主键与目录登记键位同源（改绑不改兜底）", () => {
    const c = cfg();
    expect(resolveAppShortcut(c, "main", keydown("Escape", "Escape"))).toBe("exit-edit");
    expect(isExitEditFallbackKey({ key: "Escape" })).toBe(true);
    // 修饰键不参与兜底判定（改动前就是 `e.key === "Escape"`，Shift+Esc 照样退出）。
    const shiftEsc = { key: "Escape", shiftKey: true };
    expect(isExitEditFallbackKey(shiftEsc)).toBe(true);
    expect(isExitEditFallbackKey({ key: "Esc" })).toBe(false);
    expect(isExitEditFallbackKey({ key: "K" })).toBe(false);
    // 改绑后：键位不再命中退出编辑，但兜底主键照旧（面板仍能逐层收起）。
    c["exit-edit"] = { enabled: true, accel: "Ctrl+Shift+E" };
    expect(resolveAppShortcut(c, "main", keydown("Escape", "Escape"))).toBeNull();
    expect(isExitEditFallbackKey({ key: "Escape" })).toBe(true);
    // 停用同理。
    c["exit-edit"] = { enabled: false, accel: "Escape" };
    expect(resolveAppShortcut(c, "main", keydown("Escape", "Escape"))).toBeNull();
    expect(isExitEditFallbackKey({ key: "Escape" })).toBe(true);
  });
});
