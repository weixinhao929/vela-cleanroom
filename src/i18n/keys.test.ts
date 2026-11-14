/**
 * i18n 词典结构护栏（R3 按域拆分后；前身是 src/i18n.dictionary.test.ts）。
 *
 * 词典现在按**使用点**分到 6 个域文件（general / style / widgets /
 * dock-taskbar / integrations / toast-errors），聚合器 `src/i18n.ts` 只做
 * `{ ...a, ...b }` 合并。拆分引入了新的静默故障面，这里逐条钉住：
 *
 *  1. 重复键——同文件内同名键 tsc 会报 TS1117，但**跨域文件**同名键不会：
 *     合并时按 import 顺序后者覆盖前者，翻译静默错误（最危险的一条）；
 *  2. 聚合器与磁盘上的域文件不一致——新增域文件忘了并进聚合器，整域译文
 *     在英文界面下全部回落中文；
 *  3. 合并后键数 < 各文件之和——同上，是覆盖已发生的直接证据；
 *  4. 空键 / 纯空白键——`tr("")` 永远返回空串；
 *  5. 空译文 / 纯空白译文——英文界面下会显示空白；
 *  6. 键的首尾空白——`tr("主题 ")` 与 `tr("主题")` 是两个键，查不到就回落中文；
 *  7. 同义键新增——不同中文键映射到同一个英文值（近似重复），存量 79 组记在
 *     scripts/i18n-synonyms-baseline.json，新增即失败（要么合并，要么说明理由）。
 *
 * 前六条都是「不报错、不崩溃，只是文案不对」的故障，靠人眼审 3,300 行看不出来。
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { describe, expect, it } from "vitest";

const require_ = createRequire(import.meta.url);
/* 与三个 .cjs 检查脚本共用同一份解析器：四份正则各漏一种续行写法的历史
   （P1-8：块注释续行被当成键）不该在拆分后重演。 */
const dict = require_("../../scripts/lib/i18n-dict.cjs") as {
  dictionaryFiles: () => { file: string; name: string; exportName: string | null }[];
  loadEntries: () => { key: string; value: string; line: number; file: string }[];
};

const entries = dict.loadEntries();
const files = dict.dictionaryFiles();
const here = (e: { file: string; line: number }) => `${path.basename(e.file)}:${e.line}`;
/** 词典里存的是源码原文（含引号），比较语义值时剥掉首尾引号。 */
const unquote = (v: string) => v.replace(/^"([\s\S]*)"$/, "$1");

describe("i18n 词典结构（R3 按域拆分）", () => {
  it("能解析出全部条目（解析器自身不静默漏条）", () => {
    // 3,300 量级；给下界而不是精确值，避免每加一条译文就得改测试。
    expect(entries.length).toBeGreaterThan(3000);
  });

  it("6 个域文件都在，且都导出 Record<string, string>", () => {
    expect(files.map((f) => f.name).sort()).toEqual(
      ["dock-taskbar.ts", "general.ts", "integrations.ts", "style.ts", "toast-errors.ts", "widgets.ts"].sort()
    );
    for (const f of files) {
      expect(f.exportName, `${f.name} 缺少 "export const <name>: Record<string, string> =" 声明`).toBeTruthy();
    }
  });

  it("没有重复键（同文件内 tsc 会拦，跨域文件只有这里能拦）", () => {
    const seen = new Map<string, string>();
    const dupes: string[] = [];
    for (const e of entries) {
      const first = seen.get(e.key);
      if (first !== undefined) dupes.push(`${JSON.stringify(e.key)}（首次 ${first}，重复 ${here(e)}）`);
      else seen.set(e.key, here(e));
    }
    expect(dupes, `重复键会让后一条静默覆盖前一条：\n${dupes.join("\n")}`).toEqual([]);
  });

  it("聚合器合并的是全部域文件，且没有条目在合并时被覆盖", () => {
    const aggPath = path.resolve(__dirname, "..", "i18n.ts");
    const src = readFileSync(aggPath, "utf8");
    // 聚合器必须 import 每个域文件的导出名，并全部展开进 ZH_TO_EN。
    for (const f of files) {
      expect(src, `聚合器没有 import ${f.name} 的导出 ${f.exportName}`).toContain(
        `} from "./i18n/${f.name.replace(/\.ts$/, "")}"`
      );
      expect(src, `聚合器没有展开 ${f.exportName}`).toContain(`...${f.exportName}`);
    }
    const spreadCount = (src.match(/^\s*\.\.\.\w+,?$/gm) ?? []).length;
    expect(spreadCount, "聚合器的展开条数应等于域文件数").toBe(files.length);

    const unique = new Set(entries.map((e) => e.key)).size;
    expect(unique, "各域键数之和应等于合并后的唯一键数（否则发生了跨文件覆盖）").toBe(entries.length);
  });

  it("没有空键或纯空白键", () => {
    const bad = entries.filter((e) => !e.key.trim()).map(here);
    expect(bad).toEqual([]);
  });

  it("键带首尾空白时必须是有意的拼接单位（以空格开头的中文量词）", () => {
    /* 词典里有一族**有意带前导空格**的键：`" 条"`、`" 分钟前"`、`" 核"`…
       它们用于 `${n}${tr(" 条")}` 这类拼接（中文量词前要空格，英文
       "3 items" 也需要）。这类键合法；但「尾随空格」几乎总是笔误——
       `tr("主题 ")` 与 `tr("主题")` 是两个键，前者查不到会回落中文。
       故只允许 `键.startsWith(" ") && !键.endsWith(" ")`。 */
    const bad = entries
      .filter((e) => e.key !== e.key.trim())
      .filter((e) => !(e.key.startsWith(" ") && !e.key.endsWith(" ")))
      .map((e) => `${here(e)} 键 ${JSON.stringify(e.key)}`);
    expect(bad).toEqual([]);
  });

  it("没有空译文（英文界面会显示空白）——刻意留空的日号后缀除外", () => {
    /* `日: ""` 是**有意的**：日历把日期拼成 `${y}${tr("年")}${m}${tr("月")}${d}${tr("日")}`，
       英文语序里日号后面不该有任何后缀（"2026年10月19日" → "Oct 19, 2026" 的
       拼接形态退化为 "year month day"），留空即正确。除此之外的空译文都是
       缺陷：英文界面会显示成空白。 */
    const INTENTIONALLY_EMPTY = new Set(["日"]);
    const bad = entries
      .filter((e) => !INTENTIONALLY_EMPTY.has(e.key))
      .filter((e) => {
        const v = e.value.trim();
        return v === "" || v === '""' || v === "''";
      })
      .map((e) => `${here(e)} 键 ${JSON.stringify(e.key)}`);
    expect(bad).toEqual([]);
  });

  it("同义键不新增（不同中文键 → 同一英文值，存量见基线）", () => {
    /* 判据：两个不同的中文键映射到完全相同的英文值。合法情形（同一英文词
       对应不同中文语境，如 条/项/个 → items、置顶/固定 → Pin）记在
       scripts/i18n-synonyms-baseline.json；**新增**一条往往意味着「同一句话
       被两个地方各写了一遍键」，那应该合并键或改写译文，否则英文界面里两处
       文案永远同步不了。 */
    const baseline = JSON.parse(
      readFileSync(path.resolve(__dirname, "../../scripts/i18n-synonyms-baseline.json"), "utf8")
    ) as { values: string[] };
    const allowed = new Set(baseline.values);

    const byValue = new Map<string, string[]>();
    for (const e of entries) {
      const v = unquote(e.value).replace(/,$/, "").trim();
      if (!v) continue;
      if (!byValue.has(v)) byValue.set(v, []);
      byValue.get(v)!.push(e.key);
    }
    const added = [...byValue.entries()]
      .filter(([, keys]) => new Set(keys).size > 1)
      .filter(([v]) => !allowed.has(v))
      .map(([v, keys]) => `${JSON.stringify(v)} ← ${[...new Set(keys)].join(" | ")}`);

    expect(
      added,
      "新增的同义键（要么合并键 / 改写译文；确实是合法多义则加进 scripts/i18n-synonyms-baseline.json 并说明理由）：\n" +
        added.join("\n")
    ).toEqual([]);
  });
});
