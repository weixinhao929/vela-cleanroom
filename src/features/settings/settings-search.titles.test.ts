/**
 * 设置搜索索引 · 行身份对账（P2-37 → 行身份改造）。
 *
 * 为什么需要：搜索跳转过去只能按**标题文本**找行（`.tm-setting-title` 全等
 * 匹配），于是「词条标题」与「行标题」两份字面量一旦漂移就静默失效——上一轮
 * 漏了「应用显示语言 / 备份与恢复 / 打赏作者」三条必然空跳的词条，落页 2.4s
 * 后给用户一条「未定位到该设置行」的假失败提示。同页同名行（灵动岛的「自动
 * 隐藏」既是分区标题又是行标题）还会让脉冲落到错误节点上。
 *
 * 现在的口径：**行身份优先、标题兜底**。每条行级词条在 `settings-search` 里
 * 带 `rowId`，对应设置行在源码里用 `data-setting-id="<rowId>"`（`SettingRow` /
 * `SettingToggleRow` 的 `id` 属性、裸结构 / 分区标题 / 面板根直接写属性、
 * 表驱动行走 `rowId:` 字段）登记同一串。本测试守三件事：
 *
 * 1. **不漏**：除 `pageOnly` 外每条词条都有 `rowId`，且 `rowId` 在页面源码里
 *    恰好登记一次（缺登记 = 落页必空跳；重复登记 = 身份不唯一）。
 * 2. **有据**：`rowId` 以自身页面 id 开头（`style.theme-mode`），避免跨页撞名，
 *    也便于在源码里一眼看出归属。
 * 3. **文案仍对得上**：登记处附近必须出现该词条的标题字面量——身份稳定不等于
 *    可以脱离实际行文案（改行标题时这里会红，提醒同步词条标题或关键词）。
 *
 * 读源码而不是渲染：完整渲染 SettingsView 要拖进十几个窗口 / 存储 mock，而各
 * 设置页是 React.lazy 的，逐个渲染代价过大；项目已有同类先例
 * （`settings-nav-appdock.test.ts`、`font-scale-contract.test.ts`）。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { SETTINGS_SEARCH_INDEX } from "./settings-search";
import { INSTANCE_ROW_ENTRIES } from "./settings-rows";

const SETTINGS_DIR = resolve(__dirname);

/** 索引自身不能算作「页面侧的登记」——否则漏登记会自我印证。 */
const SELF_FILES = new Set(["settings-search.ts"]);

/** 行身份形如 `<page>.<slug>`；只认这种形状，避免把其它 DOM id 扫进来。 */
const ROW_ID = /^[a-z][a-z0-9]*(?:\.[a-z0-9][a-z0-9-]*)+$/;

function pageSources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      pageSources(p, out);
      continue;
    }
    if (!/\.tsx?$/.test(e.name)) continue;
    if (/\.test\.tsx?$/.test(e.name)) continue;
    if (SELF_FILES.has(e.name)) continue;
    out.push(p);
  }
  return out;
}

/** 源码里的一处行身份登记：身份 + 所属文件 + 附近的源码窗口。 */
type Anchor = { rowId: string; file: string; region: string };

function anchors(): Anchor[] {
  const found: Anchor[] = [];
  for (const file of pageSources(SETTINGS_DIR)) {
    const text = readFileSync(file, "utf8");
    /* 三种登记方式：`data-setting-id="…"`（裸结构 / 分区标题 / 面板根）、
       `id="…"`（SettingRow / SettingToggleRow / NetToggleRow 的行身份）、
       `rowId: "…"`（表驱动行的元数据，如 AnimationPage 的 FX_META）。 */
    const hits: { at: number; rowId: string }[] = [];
    for (const re of [
      /(?:data-setting-id|id)="([a-z][a-z0-9]*(?:\.[a-z0-9][a-z0-9-]*)+)"/g,
      /rowId: "([a-z][a-z0-9]*(?:\.[a-z0-9][a-z0-9-]*)+)"/g
    ]) {
      for (const m of text.matchAll(re)) {
        const rowId = m[1];
        if (!ROW_ID.test(rowId)) continue;
        hits.push({ at: m.index ?? 0, rowId });
      }
    }
    hits.sort((a, b) => a.at - b.at);
    /* 窗口截止到下一处登记：防止相邻行的标题替本条「作证」。 */
    hits.forEach((cur, i) => {
      const end = i + 1 < hits.length ? hits[i + 1].at : text.length;
      found.push({ rowId: cur.rowId, file, region: text.slice(cur.at, Math.min(end, cur.at + 400)) });
    });
  }
  return found;
}

const ANCHORS = anchors();
const BY_ID = new Map<string, Anchor[]>();
for (const a of ANCHORS) {
  const list = BY_ID.get(a.rowId) ?? [];
  list.push(a);
  BY_ID.set(a.rowId, list);
}

const ROW_ENTRIES = SETTINGS_SEARCH_INDEX.filter((e) => !e.pageOnly);

/**/
const ROW_CONSTANTS = (() => {
  const map = new Map<string, string>();
  for (const file of pageSources(SETTINGS_DIR)) {
    for (const m of readFileSync(file, "utf8").matchAll(/export const (ROW_[A-Z_0-9]+) = "([^"]+)";/g)) {
      map.set(m[1], m[2]);
    }
  }
  return map;
})();

/** 登记处窗口是否承载了该标题：字面量，或引用标题常量（同源文案）。 */
function statesTitle(region: string, title: string): boolean {
  if (region.includes(`"${title}"`)) return true;
  for (const m of region.matchAll(/title=\{(ROW_[A-Z_0-9]+)\}/g)) {
    if (ROW_CONSTANTS.get(m[1]) === title) return true;
  }
  return false;
}

/** 同上的**放宽版**，只给实例页词条用：实例页的行标题直接 `{tr(ROW_X)}` 渲染
 *  （`title=` 场合少），字面量 / `title={ROW_X}` / `{tr(ROW_X)}` 三种写法都算
 *  文案对得上。静态索引仍走严格的 `statesTitle`，不因这条放宽。 */
function statesTitleAnyForm(region: string, title: string): boolean {
  if (statesTitle(region, title)) return true;
  for (const m of region.matchAll(/\btr\((ROW_[A-Z_0-9]+)\)/g)) {
    if (ROW_CONSTANTS.get(m[1]) === title) return true;
  }
  return false;
}

/** 静态索引里的页面 id（`widget-config-<id>` / `view-<id>` 等动态页不在此列）。 */
const STATIC_PAGES = new Set(
  SETTINGS_SEARCH_INDEX.map((e) => e.page).filter((p) => !p.startsWith("widget-config-") && !p.startsWith("view-"))
);

const shortName = (file: string) => file.split(/[\\/]/).pop();

describe("settings 索引 · 行身份（rowId）对账", () => {
  it("身份登记集合本身非空（提取失效时不要静默通过）", () => {
    expect(ANCHORS.length).toBeGreaterThan(100);
  });

  it("除 pageOnly 外，每条词条都登记了行身份", () => {
    const missing = ROW_ENTRIES.filter((e) => !e.rowId).map((e) => `${e.page} → ${e.title}`);
    expect(missing, "行级词条缺 rowId（落页后只能按标题兜底，改标题即静默失效）").toEqual([]);
  });

  it("pageOnly 词条不登记行身份（只跳页，不该有锚点）", () => {
    const stray = SETTINGS_SEARCH_INDEX.filter((e) => e.pageOnly && e.rowId).map((e) => `${e.page} → ${e.title}`);
    expect(stray, "pageOnly 词条只跳页，给 rowId 会让人误以为落页会闪行").toEqual([]);
  });

  it("行身份以自身页面 id 开头，且形如 <page>.<slug>", () => {
    const bad = ROW_ENTRIES.filter((e) => e.rowId && !ROW_ID.test(e.rowId))
      .map((e) => `${e.page} → ${e.rowId}（应形如 x.y-z）`)
      .concat(
        ROW_ENTRIES.filter((e) => e.rowId && STATIC_PAGES.has(e.page) && !e.rowId.startsWith(`${e.page}.`)).map(
          (e) => `${e.page} → ${e.title} → ${e.rowId}（前缀应与 page 一致）`
        )
      );
    expect(bad).toEqual([]);
  });

  it("每个行身份在页面源码里恰好登记一次", () => {
    const problems: string[] = [];
    for (const e of ROW_ENTRIES) {
      if (!e.rowId) continue;
      const hits = BY_ID.get(e.rowId) ?? [];
      if (hits.length !== 1)
        problems.push(
          `${e.page} → ${e.title} → ${e.rowId}：登记 ${hits.length} 次${
            hits.length
              ? `（${hits.map((h) => shortName(h.file)).join(", ")}）`
              : "（源码里找不到 id / data-setting-id）"
          }`
        );
    }
    expect(problems, "行身份必须唯一且存在：漏登记 = 落页必空跳，重复登记 = 脉冲可能落到别的行").toEqual([]);
  });

  it("登记处附近仍是该词条的标题文案（身份稳定 ≠ 文案脱节）", () => {
    const drifted: string[] = [];
    for (const e of ROW_ENTRIES) {
      if (!e.rowId) continue;
      const [hit] = BY_ID.get(e.rowId) ?? [];
      if (!hit) continue;
      if (!statesTitle(hit.region, e.title))
        drifted.push(`${e.page} → ${e.title} → ${e.rowId}（${shortName(hit.file)}）`);
    }
    expect(drifted, "行身份对应的行文案已不是词条标题：请同步行标题，或把旧说法挪进 keywords / 标 pageOnly").toEqual(
      []
    );
  });

  it("同一身份不服务两个不同标题（否则脉冲会指错行）", () => {
    const titles = new Map<string, Set<string>>();
    for (const e of ROW_ENTRIES) {
      if (!e.rowId) continue;
      const set = titles.get(e.rowId) ?? new Set<string>();
      set.add(e.title);
      titles.set(e.rowId, set);
    }
    const clash = [...titles].filter(([, s]) => s.size > 1).map(([id, s]) => `${id} → ${[...s].join(" / ")}`);
    expect(clash).toEqual([]);
  });

  /* ── 防回归锚点：这几条是历史上真实空跳过的词条，口径不能退回去 ── */

  it("「应用显示语言」对齐真实行标题「语言」，旧标题降级为关键词", () => {
    const entry = SETTINGS_SEARCH_INDEX.find((e) => e.page === "general" && e.title === "语言");
    expect(entry).toBeTruthy();
    expect(entry?.pageOnly).toBeFalsy();
    expect(entry?.rowId).toBe("general.language");
    expect(entry?.keywords).toContain("应用显示语言");
    expect(SETTINGS_SEARCH_INDEX.some((e) => e.title === "应用显示语言")).toBe(false);
  });

  it("没有同名设置行的入口词标 pageOnly（只跳页，不闪行也不报落空）", () => {
    for (const title of [
      "备份与恢复",
      "打赏作者",
      "清空剪贴板历史",
      "编组管理",
      "重命名小组件",
      "窗口规则",
      "已添加"
    ]) {
      const entry = SETTINGS_SEARCH_INDEX.find((e) => e.title === title);
      expect(entry, `索引里应保留 ${title} 这个入口词`).toBeTruthy();
      expect(entry?.pageOnly, `${title} 页面里没有同名设置行，必须标 pageOnly`).toBe(true);
    }
  });

  it("条件渲染行的词条标 pageOnly（默认配置下缺行 → 不弹「未定位到该设置行」）", () => {
    const conditional: { page: string; title: string; why: string }[] = [
      { page: "general", title: "长按时长", why: "superPanel.enabled=false 时不渲染" },
      { page: "style", title: "自定义配色", why: "preset 非 custom 时不渲染" },
      { page: "connection", title: "网卡", why: "adapters 为空时不渲染" },
      { page: "connection", title: "网速阈值", why: "流量统计 / 网速告警关闭时不渲染" },
      { page: "connection", title: "流量阈值", why: "流量统计 / 日流量告警关闭时不渲染" }
    ];
    for (const { page, title, why } of conditional) {
      const entry = SETTINGS_SEARCH_INDEX.find((e) => e.page === page && e.title === title);
      expect(entry, `索引里应保留 ${page} → ${title} 这个入口词`).toBeTruthy();
      expect(entry?.pageOnly, `${page} → ${title} 是条件渲染行（${why}），必须标 pageOnly`).toBe(true);
    }
  });
});

/**
 * SET-1：实例页词条（`INSTANCE_ROW_ENTRIES` → `instanceSearchEntries`）也登记
 * 行身份。它们的页面 id 依赖运行时实例 id（`widget-config-<instanceId>`），进不
 * 了静态索引，所以身份对账单独走一遍——口径与静态索引相同：**恰好一处锚点**、
 * 锚点附近能核到行标题。漏登记时搜索落页仍会「按标题碰运气」，这正是本批要
 * 消灭的那类空跳。
 */
describe("settings 索引 · 实例页词条行身份（SET-1）", () => {
  const INSTANCE_ENTRIES = Object.values(INSTANCE_ROW_ENTRIES).flat();

  it("实例词条表非空（提取失效时不要静默通过）", () => {
    expect(INSTANCE_ENTRIES.length).toBe(7);
  });

  it("每条实例词条都带形如 <page>.<slug> 的行身份，且互不复用", () => {
    const problems = INSTANCE_ENTRIES.filter((e) => !e.rowId || !ROW_ID.test(e.rowId)).map(
      (e) => `${e.title} → ${e.rowId ?? "（缺 rowId）"}`
    );
    expect(problems, "实例页词条必须带稳定行身份（否则落页只能按标题兜底）").toEqual([]);
    const ids = INSTANCE_ENTRIES.map((e) => e.rowId);
    expect(new Set(ids).size, "同一行身份不得服务两条实例词条").toBe(ids.length);
  });

  it("每个实例行身份在页面源码里恰好登记一次", () => {
    const problems: string[] = [];
    for (const e of INSTANCE_ENTRIES) {
      const hits = BY_ID.get(e.rowId) ?? [];
      if (hits.length !== 1)
        problems.push(
          `${e.title} → ${e.rowId}：登记 ${hits.length} 次${
            hits.length ? `（${hits.map((h) => shortName(h.file)).join(", ")}）` : "（源码里找不到 data-setting-id）"
          }`
        );
    }
    expect(problems, "实例行身份必须唯一且存在：漏登记 = 落页仍按标题碰运气").toEqual([]);
  });

  it("实例行锚点附近仍是该词条的标题文案", () => {
    const drifted: string[] = [];
    for (const e of INSTANCE_ENTRIES) {
      const [hit] = BY_ID.get(e.rowId) ?? [];
      if (!hit) continue;
      if (!statesTitleAnyForm(hit.region, e.title)) drifted.push(`${e.title} → ${e.rowId}（${shortName(hit.file)}）`);
    }
    expect(drifted, "锚点对应的行文案已不是词条标题：请同步行标题或词条标题").toEqual([]);
  });
});
