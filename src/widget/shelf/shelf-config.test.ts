import { describe, expect, it } from "vitest";
import {
  SHELF_BALL_ALPHA_MAX,
  SHELF_BALL_ALPHA_MIN,
  SHELF_BALL_BLUR_MAX,
  SHELF_BALL_BLUR_MIN,
  SHELF_BALL_SAT_MAX,
  SHELF_BALL_SAT_MIN,
  SHELF_BALL_MAX,
  SHELF_BALL_MIN,
  SHELF_DEFAULTS,
  SHELF_FONT_SCALE_MAX,
  SHELF_FONT_SCALE_MIN,
  SHELF_MINI_W_MAX,
  SHELF_MINI_W_MIN,
  SHELF_RADIUS_MAX,
  SHELF_RADIUS_MIN,
  SHELF_X_DEFAULT,
  SHELF_Y_DEFAULT,
  cloneShelfDefaults,
  normalizeShelfConfig,
  parseShelfConfig,
  sanitizeShelfMembers,
  shelfGravityFromRadius,
  shelfMiniHeight,
  shelfRadiusFromGravity
} from "./shelf-config";

/**
 * 悬浮球的配置契约：
 *  - 空载荷 / 损坏载荷 == 默认配置（防「配置显示 ≠ 实际生效」的默认值不一致形态）；
 *  - 越界值逐项钳制，且与 setShelf 走同一条 normalizeShelfConfig（两条路径不漂移）；
 *  - 成员表按 instanceId 去重、非法项剔除；
 *  - 旧载荷（贴边 / 纵向比例）折算成球心比例，不把用户放的位置丢回默认角。
 */
describe("shelf-config", () => {
  it("空载荷 / 损坏载荷都回落到默认配置", () => {
    const d = cloneShelfDefaults();
    expect(parseShelfConfig(null)).toEqual(d);
    expect(parseShelfConfig("")).toEqual(d);
    expect(parseShelfConfig("{oops")).toEqual(d);
    expect(parseShelfConfig("[]")).toEqual(d);
    expect(parseShelfConfig("null")).toEqual(d);
  });

  it("默认不启用：升级后不得凭空多出一颗球", () => {
    expect(SHELF_DEFAULTS.enabled).toBe(false);
    expect(cloneShelfDefaults().members).toEqual([]);
  });

  it("默认值本身经过洗白后不变（默认值即合法值）", () => {
    expect(normalizeShelfConfig(SHELF_DEFAULTS)).toEqual(cloneShelfDefaults());
  });

  it("越界数值逐项钳制，非数值回落默认", () => {
    const cfg = normalizeShelfConfig({
      miniW: 999,
      radius: 9999,
      x: -3,
      fontScale: 9,
      enabled: "yes"
    });
    expect(cfg.miniW).toBe(SHELF_MINI_W_MAX);
    expect(cfg.radius).toBe(SHELF_RADIUS_MAX);
    expect(cfg.x).toBe(0);
    expect(cfg.fontScale).toBe(SHELF_FONT_SCALE_MAX);
    expect(cfg.enabled).toBe(false);
    expect(normalizeShelfConfig({ miniW: 1 }).miniW).toBe(SHELF_MINI_W_MIN);
    expect(normalizeShelfConfig({ radius: 1 }).radius).toBe(SHELF_RADIUS_MIN);
    expect(normalizeShelfConfig({ fontScale: 0 }).fontScale).toBe(SHELF_FONT_SCALE_MIN);
    expect(normalizeShelfConfig({ miniW: "wide" }).miniW).toBe(SHELF_DEFAULTS.miniW);
  });

  it("球的大小越界钳制，缺省回落默认直径", () => {
    expect(normalizeShelfConfig({ ballSize: 999 }).ballSize).toBe(SHELF_BALL_MAX);
    expect(normalizeShelfConfig({ ballSize: 1 }).ballSize).toBe(SHELF_BALL_MIN);
    expect(normalizeShelfConfig({ ballSize: "big" }).ballSize).toBe(SHELF_DEFAULTS.ballSize);
    expect(normalizeShelfConfig({}).ballSize).toBe(SHELF_DEFAULTS.ballSize);
  });

  it("球面玻璃参数逐项钳制，缺省回落默认（默认即真玻璃）", () => {
    expect(normalizeShelfConfig({ ballAlpha: 9 }).ballAlpha).toBe(SHELF_BALL_ALPHA_MAX);
    expect(normalizeShelfConfig({ ballAlpha: 0 }).ballAlpha).toBe(SHELF_BALL_ALPHA_MIN);
    expect(normalizeShelfConfig({ ballAlpha: "frost" }).ballAlpha).toBe(SHELF_DEFAULTS.ballAlpha);
    expect(normalizeShelfConfig({ ballBlur: 99 }).ballBlur).toBe(SHELF_BALL_BLUR_MAX);
    expect(normalizeShelfConfig({ ballBlur: -1 }).ballBlur).toBe(SHELF_BALL_BLUR_MIN);
    expect(normalizeShelfConfig({ ballSat: 9 }).ballSat).toBe(SHELF_BALL_SAT_MAX);
    expect(normalizeShelfConfig({ ballSat: 0 }).ballSat).toBe(SHELF_BALL_SAT_MIN);
    expect(normalizeShelfConfig({}).ballAlpha).toBe(SHELF_DEFAULTS.ballAlpha);
    expect(normalizeShelfConfig({}).ballBlur).toBe(SHELF_DEFAULTS.ballBlur);
    expect(normalizeShelfConfig({}).ballSat).toBe(SHELF_DEFAULTS.ballSat);
  });

  it("球面数字默认显示，只有显式 false 才关", () => {
    expect(normalizeShelfConfig({}).ballShowCount).toBe(true);
    expect(normalizeShelfConfig({ ballShowCount: false }).ballShowCount).toBe(false);
    expect(normalizeShelfConfig({ ballShowCount: "no" }).ballShowCount).toBe(true);
  });

  it("迷你卡高度由宽度派生（宽高同比例，不会拉成瘦条）", () => {
    expect(shelfMiniHeight(136)).toBe(94);
    expect(shelfMiniHeight(SHELF_MINI_W_MAX)).toBeGreaterThan(shelfMiniHeight(SHELF_MINI_W_MIN));
    /* 再窄也不低于一行字的可用高度。 */
    expect(shelfMiniHeight(0)).toBe(64);
  });

  it("位置比例钳到 [0,1]，非数值回落默认", () => {
    expect(normalizeShelfConfig({ x: 9 }).x).toBe(1);
    expect(normalizeShelfConfig({ y: -9 }).y).toBe(0);
    expect(normalizeShelfConfig({ x: 0.42, y: 0.24 })).toMatchObject({ x: 0.42, y: 0.24 });
    expect(normalizeShelfConfig({}).x).toBe(SHELF_X_DEFAULT);
    expect(normalizeShelfConfig({}).y).toBe(SHELF_Y_DEFAULT);
    expect(normalizeShelfConfig({ x: "left", y: null }).x).toBe(SHELF_X_DEFAULT);
  });

  it("旧载荷（edge + offsetY）折算成球心比例", () => {
    const left = normalizeShelfConfig({ edge: "left", offsetY: 0.2 });
    expect(left.x).toBe(0.1);
    expect(left.y).toBeCloseTo(0.2);
    const right = normalizeShelfConfig({ edge: "right" });
    expect(right.x).toBe(0.9);
    /* 已写过新坐标的载荷，不受旧字段影响。 */
    expect(normalizeShelfConfig({ edge: "left", x: 0.3, y: 0.4 })).toMatchObject({ x: 0.3, y: 0.4 });
  });

  it("展开方式只认 click，其余一律 hover；旧载荷里的 spin 已随扇排静止移除", () => {
    expect(normalizeShelfConfig({ trigger: "click" }).trigger).toBe("click");
    expect(normalizeShelfConfig({ trigger: "hover" }).trigger).toBe("hover");
    expect(normalizeShelfConfig({ trigger: "tap" }).trigger).toBe("hover");
    expect(normalizeShelfConfig({}).trigger).toBe("hover");
    /* 自动环绕随自转引擎一起移除：解析只挑已知字段，旧载荷里的 spin 静默丢弃。 */
    expect("spin" in normalizeShelfConfig({ spin: true })).toBe(false);
  });

  it("固定弹开只认 true，其余一律 false（缺省不凭空固定）", () => {
    expect(normalizeShelfConfig({ pinnedOpen: true }).pinnedOpen).toBe(true);
    expect(normalizeShelfConfig({ pinnedOpen: false }).pinnedOpen).toBe(false);
    expect(normalizeShelfConfig({ pinnedOpen: "yes" }).pinnedOpen).toBe(false);
    expect(normalizeShelfConfig({}).pinnedOpen).toBe(false);
  });

  it("成员表剔除非法项、按 instanceId 去重、多余字段丢弃", () => {
    const members = sanitizeShelfMembers([
      { instanceId: "a" },
      { instanceId: "a", collapsed: true },
      { instanceId: "" },
      { instanceId: 42 },
      "not-an-object",
      null,
      { instanceId: "b", collapsed: false, view: "work" },
      { instanceId: "c", collapsed: true }
    ]);
    expect(members).toEqual([{ instanceId: "a" }, { instanceId: "b", view: "work" }, { instanceId: "c" }]);
  });

  it("作用范围默认跟随视图；只认显式的 global", () => {
    expect(SHELF_DEFAULTS.scope).toBe("view");
    expect(normalizeShelfConfig({}).scope).toBe("view");
    expect(normalizeShelfConfig({ scope: "view" }).scope).toBe("view");
    expect(normalizeShelfConfig({ scope: "global" }).scope).toBe("global");
    expect(normalizeShelfConfig({ scope: "everywhere" }).scope).toBe("view");
    /* 全局模式成员的 view 标记在解析后保留（跨视图渲染要用）。 */
    const cfg = normalizeShelfConfig({
      scope: "global",
      members: [
        { instanceId: "a", view: "home" },
        { instanceId: "b", view: "work" }
      ]
    });
    expect(cfg.members).toEqual([
      { instanceId: "a", view: "home" },
      { instanceId: "b", view: "work" }
    ]);
  });

  it("悬浮最上方默认关，只认显式 true（升级不把球搬到置顶层）", () => {
    expect(SHELF_DEFAULTS.float).toBe(false);
    expect(normalizeShelfConfig({ float: true }).float).toBe(true);
    expect(normalizeShelfConfig({ float: "yes" }).float).toBe(false);
    expect(normalizeShelfConfig({}).float).toBe(false);
  });

  it("引力 ↔ 半径：100 最近、0 最远，显示与生效不漂移", () => {
    expect(shelfRadiusFromGravity(100)).toBe(SHELF_RADIUS_MIN);
    expect(shelfRadiusFromGravity(0)).toBe(SHELF_RADIUS_MAX);
    expect(shelfGravityFromRadius(SHELF_RADIUS_MIN)).toBe(100);
    expect(shelfGravityFromRadius(SHELF_RADIUS_MAX)).toBe(0);
    /* 默认半径 280 落在约 58% 引力；来回换算的误差不超过取整误差。 */
    expect(shelfGravityFromRadius(SHELF_DEFAULTS.radius)).toBe(58);
    expect(shelfRadiusFromGravity(shelfGravityFromRadius(SHELF_DEFAULTS.radius))).toBeCloseTo(
      SHELF_DEFAULTS.radius,
      -1
    );
    /* 越界引力钳到区间内。 */
    expect(shelfRadiusFromGravity(999)).toBe(SHELF_RADIUS_MIN);
    expect(shelfRadiusFromGravity(-5)).toBe(SHELF_RADIUS_MAX);
  });

  it("保留字段（only / focusRelocate）能往返，不因版本解析丢失", () => {
    const cfg = normalizeShelfConfig({ only: true, focusRelocate: true });
    expect(cfg.only).toBe(true);
    expect(cfg.focusRelocate).toBe(true);
  });

  it("克隆出的默认成员表不与常量共享引用", () => {
    const a = cloneShelfDefaults();
    a.members.push({ instanceId: "x" });
    expect(cloneShelfDefaults().members).toEqual([]);
    expect(SHELF_DEFAULTS.members).toEqual([]);
  });
});
