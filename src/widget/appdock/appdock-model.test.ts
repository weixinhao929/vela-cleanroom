/**
 * appdock 纯函数与 store 的单测。
 *
 * 重点守三件事：
 *  1. 解析逐字段回默认、逐条目不整包清空（历史坑：一条坏记录清空整张列表）；
 *  2. 材质 A→B 的能力协商（liquid + 无快照 → frosted，且不改存储值）；
 *  3. 放大曲线的端点/峰值/对称（端点必须恰好 0 与 1，否则图标会有静态偏移）。
 */
import { describe, expect, it } from "vitest";

import {
  APPDOCK_DEFAULTS,
  APPDOCK_ICON_SIZES,
  APPDOCK_MAX_ITEMS,
  MAGNIFY_SPREAD,
  magnifyFactor,
  magnifyFactors,
  parseAppDockConfig,
  parseAppDockItems,
  effectiveMaterial,
  guessKind,
  dockOverflows,
  isAppRunning,
  runningMatchKeys,
  shouldMountAppDock,
  toIconSrc
} from "./appdock-model";

describe("appdock-model · 超宽判定", () => {
  /* 图标总宽 + 间距 + 栏体左右内边距 20，与「屏宽 - 16」比。 */
  it("刚好放下时不滚动，超出一个像素就滚动", () => {
    // 2×48 + 8 = 104，+20 = 124；屏宽 - 16 = 124 → 不超
    expect(dockOverflows(2, 48, 8, 140)).toBe(false);
    expect(dockOverflows(2, 48, 8, 139)).toBe(true);
  });

  it("空栏 / 非法屏宽不滚动（不抛错）", () => {
    expect(dockOverflows(0, 48, 8, 140)).toBe(false);
    expect(dockOverflows(5, 48, 8, 0)).toBe(false);
    expect(dockOverflows(5, 48, 8, Number.NaN)).toBe(false);
  });

  it("大量图标（屏宽 1000，24 个 48px）判定为滚动", () => {
    // 24×48 + 23×8 = 1336，远超 984
    expect(dockOverflows(24, 48, 8, 1000)).toBe(true);
  });

  /* 左端「开始」按钮那一组不是「一个图标宽」（CSS 是 0.92×icon + 1px 分隔线
     + 两段 gap）。按 1 个图标估算会在临界情形少算几像素——判定“不溢出”，
     图标被裁掉。这里守的是「leadWidth 真的被计入」。 */
  it("leadWidth（开始按钮组）计入总宽", () => {
    const lead = Math.round(48 * 0.92) + 1 + 8 * 2; // 61
    // 内容宽 124 + 61 = 185；屏宽 - 16 = 184 → 溢出
    expect(dockOverflows(2, 48, 8, 200, lead)).toBe(true);
    // 不留 leadWidth 时同一输入判为放得下（旧行为，说明参数确实生效）
    expect(dockOverflows(2, 48, 8, 200)).toBe(false);
    // 186 就放得下（185 ≤ 186）
    expect(dockOverflows(2, 48, 8, 202, lead)).toBe(false);
  });

  it("leadWidth 为负 / NaN 时不把总宽拉小", () => {
    expect(dockOverflows(2, 48, 8, 140, -999)).toBe(false);
    expect(dockOverflows(2, 48, 8, 140, Number.NaN)).toBe(false);
  });
});

describe("appdock-model · 挂载门控", () => {
  /* 换成桌面小组件层后，副屏窗口只要存在小组件就会跟着存在——不门控会一屏一条。
     编辑模式不再排除：那是 Dock 的摆放时机（拖把手改 `freePos`）。 */
  it("只在主屏挂载（编辑模式也挂载）", () => {
    expect(shouldMountAppDock(true)).toBe(true);
    expect(shouldMountAppDock(false)).toBe(false);
  });
});

describe("appdock-model · 自由摆放坐标", () => {
  it("缺省 / 半个坐标 / 非有限数一律回 null（贴边）", () => {
    expect(parseAppDockConfig({}).freePos).toBeNull();
    expect(parseAppDockConfig({ freePos: { x: 10 } }).freePos).toBeNull();
    expect(parseAppDockConfig({ freePos: { x: 10, y: Number.NaN } }).freePos).toBeNull();
    expect(parseAppDockConfig({ freePos: "10,20" }).freePos).toBeNull();
  });

  it("合法坐标取整并钳到非负（负坐标会把栏体拉出视口）", () => {
    expect(parseAppDockConfig({ freePos: { x: 120.4, y: 88.6 } }).freePos).toEqual({ x: 120, y: 89 });
    expect(parseAppDockConfig({ freePos: { x: -40, y: -8 } }).freePos).toEqual({ x: 0, y: 0 });
  });

  it("默认贴边，且图标默认值已调到 56", () => {
    expect(APPDOCK_DEFAULTS.freePos).toBeNull();
    expect(APPDOCK_DEFAULTS.iconSize).toBe(56);
    /* 扩档不能把旧值作废：老配置里的 36/44/48 仍要能读回来。 */
    expect(parseAppDockConfig({ iconSize: 44 }).iconSize).toBe(44);
    expect(parseAppDockConfig({ iconSize: 88 }).iconSize).toBe(88);
  });
});

describe("appdock-model · 图标源规范化", () => {
  /* 真机回归：后端 `appdock_icon` 返回**裸 base64**，旧实现直接当 <img src>，
     浏览器按相对路径请求 → 404 → 图标位置一片空白。 */
  it("裸 base64 补上 data URL 头（否则会被当相对路径）", () => {
    expect(toIconSrc("iVBORw0KGgo=")).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("已是 data URL 时原样透传（幂等）", () => {
    const url = "data:image/png;base64,AAAA";
    expect(toIconSrc(url)).toBe(url);
    expect(toIconSrc(toIconSrc("AAAA"))).toBe("data:image/png;base64,AAAA");
  });
});

describe("appdock-model · 运行指示匹配", () => {
  it("exe 直取 stem，标题压紧后作为备用键", () => {
    expect(runningMatchKeys("C:\\Apps\\Code.exe", "VS Code")).toEqual(["code", "vscode"]);
  });

  it(".lnk 靠标题子串命中真实进程名（Google Chrome.lnk → chrome）", () => {
    const keys = runningMatchKeys("C:\\Users\\x\\Google Chrome.lnk", "Google Chrome");
    expect(isAppRunning(keys, new Set(["chrome"]))).toBe(true);
  });

  it("三字母进程名不参与子串：code 不会把 codeblocks 点亮", () => {
    const keys = runningMatchKeys("C:\\Apps\\Code.exe", "Code");
    expect(isAppRunning(keys, new Set(["codeblocks"]))).toBe(false);
  });

  it("精确命中优先，空快照不报运行中", () => {
    expect(isAppRunning(runningMatchKeys("C:\\A\\notepad.exe", "Notepad"), new Set(["notepad"]))).toBe(true);
    expect(isAppRunning(runningMatchKeys("C:\\A\\notepad.exe", "Notepad"), new Set())).toBe(false);
  });
});

describe("appdock-model · 配置解析", () => {
  it("空输入返回默认值（enabled 关闭、磨砂、底边居中）", () => {
    const cfg = parseAppDockConfig(undefined);
    expect(cfg.enabled).toBe(false);
    expect(cfg.material).toBe("frosted");
    expect(cfg.edge).toBe("bottom");
    expect(cfg.align).toBe("center");
    expect(cfg.iconSize).toBe(APPDOCK_DEFAULTS.iconSize);
    expect(cfg.items).toEqual([]);
  });

  /* 无底板是默认观感（图标直接浮在桌面）：只有显式 true 才渲染玻璃板。 */
  it("栏体背景默认关闭，只有显式 true 才开启", () => {
    expect(APPDOCK_DEFAULTS.showBackground).toBe(false);
    expect(parseAppDockConfig({ showBackground: true }).showBackground).toBe(true);
    expect(parseAppDockConfig({ showBackground: "yes" }).showBackground).toBe(false);
    expect(parseAppDockConfig({ showBackground: 1 }).showBackground).toBe(false);
    expect(parseAppDockConfig({}).showBackground).toBe(false);
  });

  /* 启动台按钮：默认开（Win 键降位的主入口），只有显式 false 才隐藏。 */
  it("启动台按钮默认开启，只有显式 false 才关闭", () => {
    expect(APPDOCK_DEFAULTS.showLauncher).toBe(true);
    expect(parseAppDockConfig(undefined).showLauncher).toBe(true);
    expect(parseAppDockConfig({}).showLauncher).toBe(true);
    expect(parseAppDockConfig({ showLauncher: false }).showLauncher).toBe(false);
    expect(parseAppDockConfig({ showLauncher: 0 }).showLauncher).toBe(true);
  });

  /* 任务栏折叠：默认不碰系统设置（升级不得改变用户已有的自动隐藏选择）。 */
  it("任务栏折叠默认关闭，只有显式 true 才开启", () => {
    expect(APPDOCK_DEFAULTS.collapseTaskbar).toBe(false);
    expect(parseAppDockConfig(undefined).collapseTaskbar).toBe(false);
    expect(parseAppDockConfig({}).collapseTaskbar).toBe(false);
    expect(parseAppDockConfig({ collapseTaskbar: true }).collapseTaskbar).toBe(true);
    expect(parseAppDockConfig({ collapseTaskbar: 1 }).collapseTaskbar).toBe(false);
  });

  it("坏字段逐个回默认，不影响其它合法字段", () => {
    const cfg = parseAppDockConfig({
      enabled: true,
      edge: "left", // 非法
      align: "right",
      iconSize: 51, // 非档位
      gap: 999, // 超上限
      material: "neon", // 非法
      tint: -5,
      surfaceAlpha: 5,
      hoverAmp: 9,
      items: []
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.edge).toBe("bottom");
    expect(cfg.align).toBe("right");
    expect(cfg.iconSize).toBe(APPDOCK_DEFAULTS.iconSize);
    expect(cfg.gap).toBe(16);
    expect(cfg.material).toBe("frosted");
    expect(cfg.tint).toBe(0);
    expect(cfg.surfaceAlpha).toBe(0.2);
    expect(cfg.hoverAmp).toBe(0.6);
  });

  it("坏条目单条丢弃，好条目保留（不整包清空）", () => {
    const items = parseAppDockItems([
      { id: "a", label: "Chrome", path: "C:\\a.exe", kind: "app" },
      { id: "b", label: "无路径" },
      null,
      { id: "c", label: "Docs", path: "C:\\Docs" },
      { id: "a", label: "重复 id", path: "C:\\dup.exe" }
    ]);
    expect(items.map((i) => i.id)).toEqual(["a", "c"]);
    // 缺 kind 时按路径猜（曾一律当 app，导致文件夹被 explorer.exe 当时 exe 启动）
    expect(items[1].kind).toBe("folder");
  });

  it("条目数超上限被截断", () => {
    const raw = Array.from({ length: APPDOCK_MAX_ITEMS + 10 }, (_, i) => ({
      id: `x${i}`,
      label: `L${i}`,
      path: `C:\\app${i}.exe`
    }));
    expect(parseAppDockItems(raw)).toHaveLength(APPDOCK_MAX_ITEMS);
  });

  it("缺 id 时按路径与时间生成稳定前缀", () => {
    const [it] = parseAppDockItems([{ label: "VSCode", path: "C:\\Code.exe", addedAt: 1000 }]);
    expect(it.id.startsWith("ad-")).toBe(true);
    expect(it.id).toContain("code");
  });

  it("图标尺寸档位是唯一的合法集合", () => {
    for (const s of APPDOCK_ICON_SIZES) {
      expect(parseAppDockConfig({ iconSize: s }).iconSize).toBe(s);
    }
  });
});

describe("appdock-model · 材质能力协商（A→B 的保险）", () => {
  it("liquid + 无快照能力 → 回落 frosted", () => {
    expect(effectiveMaterial("liquid", false)).toBe("frosted");
  });

  it("liquid + 有快照能力 → 保持 liquid", () => {
    expect(effectiveMaterial("liquid", true)).toBe("liquid");
  });

  it("solid / frosted 不受能力影响", () => {
    expect(effectiveMaterial("solid", false)).toBe("solid");
    expect(effectiveMaterial("frosted", true)).toBe("frosted");
  });

  it("解析不会因为回退而改写用户选中的材质值", () => {
    const cfg = parseAppDockConfig({ material: "liquid", items: [] });
    expect(cfg.material).toBe("liquid");
  });
});

describe("appdock-model · 放大曲线", () => {
  it("超出影响半径恰好为 0（无静态偏移）", () => {
    expect(magnifyFactor(200, 48, 0.34)).toBe(0);
    expect(magnifyFactor(-200, 48, 0.34)).toBe(0);
  });

  it("正对指针恰好为 1（峰值满额）", () => {
    expect(magnifyFactor(0, 48, 0.34)).toBe(1);
  });

  it("左右对称", () => {
    expect(magnifyFactor(30, 48, 0.34)).toBeCloseTo(magnifyFactor(-30, 48, 0.34), 10);
  });

  it("单调衰减：越远越小", () => {
    const xs = [0, 10, 20, 30, 40, 50, 70];
    const vals = xs.map((x) => magnifyFactor(x, 48, 0.34));
    for (let i = 1; i < vals.length; i += 1) {
      expect(vals[i]).toBeLessThanOrEqual(vals[i - 1] + 1e-12);
    }
  });

  it("amp=0 时恒为 0（关闭放大不产生位移）", () => {
    expect(magnifyFactor(0, 48, 0)).toBe(0);
  });

  it("批量与逐个一致", () => {
    const centers = [24, 76, 128];
    expect(magnifyFactors(centers, 76, 48, 0.34)).toEqual(centers.map((c) => magnifyFactor(76 - c, 48, 0.34)));
  });

  /**/
  it("影响半径是 3.6 倍图标尺寸（左右各约三枚有联动）", () => {
    expect(MAGNIFY_SPREAD).toBe(3.6);
    /* 默认 56px 图标 + 8px 间距 = 64px 槽距。 */
    expect(magnifyFactor(64, 56, 0.34)).toBeGreaterThan(0.6);
    expect(magnifyFactor(128, 56, 0.34)).toBeGreaterThan(0.25);
    expect(magnifyFactor(256, 56, 0.34)).toBe(0);
  });

  it("曲线中点为 0.5（换曲线不改驼峰形状，只改影响范围）", () => {
    const radius = 48 * MAGNIFY_SPREAD;
    expect(magnifyFactor(radius / 2, 48, 0.34)).toBeCloseTo(0.5, 6);
  });
});

describe("appdock-model · 类型猜测", () => {
  it("识别 url / exe / 目录", () => {
    expect(guessKind("https://example.com")).toBe("url");
    expect(guessKind("C:\\x\\Chrome.exe")).toBe("app");
    expect(guessKind("C:\\Users\\me\\Desktop")).toBe("folder");
    expect(guessKind("C:\\notes.md")).toBe("file");
  });
});
