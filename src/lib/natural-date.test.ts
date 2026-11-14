import { describe, expect, it } from "vitest";
import { parseNaturalDateTime, stripMatchedDate } from "./natural-date";

/** 固定基准：2026-08-17（周一）14:00。 */
const NOW = new Date(2026, 7, 17, 14, 0, 0);

describe("parseNaturalDateTime", () => {
  it("明天 + 时段点数", () => {
    const r = parseNaturalDateTime("交论文 明天下午3点", NOW);
    expect(r).not.toBeNull();
    expect(r!.date.getFullYear()).toBe(2026);
    expect(r!.date.getMonth()).toBe(7);
    expect(r!.date.getDate()).toBe(18);
    expect(r!.date.getHours()).toBe(15);
  });

  it("今晚 → 当天晚上", () => {
    const r = parseNaturalDateTime("今晚8点开黑", NOW);
    expect(r!.date.getDate()).toBe(17);
    expect(r!.date.getHours()).toBe(20);
  });

  it("后天不带时间 → 日末 23:59", () => {
    const r = parseNaturalDateTime("后天", NOW);
    expect(r!.date.getDate()).toBe(19);
    expect(r!.date.getHours()).toBe(23);
    expect(r!.date.getMinutes()).toBe(59);
  });

  it("下周三 → 下个自然周", () => {
    const r = parseNaturalDateTime("下周三 14:30", NOW);
    // 周一(17) → 下周一 24 → 周三 26。
    expect(r!.date.getDate()).toBe(26);
    expect(r!.date.getHours()).toBe(14);
    expect(r!.date.getMinutes()).toBe(30);
  });

  it("周五（本周内，含今天）", () => {
    const r = parseNaturalDateTime("周五提交", NOW);
    expect(r!.date.getDate()).toBe(21);
  });

  it("月日跨年顺延", () => {
    const r = parseNaturalDateTime("1月2日", NOW);
    expect(r!.date.getFullYear()).toBe(2027);
  });

  it("N天后 / N小时后 / N分钟后", () => {
    expect(parseNaturalDateTime("3天后", NOW)!.date.getDate()).toBe(20);
    expect(parseNaturalDateTime("2小时后", NOW)!.date.getHours()).toBe(16);
    expect(parseNaturalDateTime("90分钟后", NOW)!.date.getHours()).toBe(15);
    expect(parseNaturalDateTime("90分钟后", NOW)!.date.getMinutes()).toBe(30);
  });

  /* P2（编码修复）：相对时长曾用哨兵值编码（h = -1-N 小时 / -100-N 分钟），
     两者在 N=99 时碰撞——「99小时后」被当成「0 分钟」解析成 now。 */
  it("相对时长编码不再碰撞：99 小时 / 0 小时 / 0 分钟 / 4 分钟", () => {
    const h99 = parseNaturalDateTime("99小时后", NOW)!;
    expect(h99.date.getTime()).toBeGreaterThan(NOW.getTime());
    expect(h99.date.getDate()).toBe(21); // 8-17 14:00 + 99h = 8-21 17:00
    expect(h99.date.getHours()).toBe(17);

    expect(parseNaturalDateTime("0小时后", NOW)!.date.getTime()).toBe(NOW.getTime());
    expect(parseNaturalDateTime("0分钟后", NOW)!.date.getTime()).toBe(NOW.getTime());

    const m4 = parseNaturalDateTime("4分钟后", NOW)!;
    expect(m4.date.getHours()).toBe(14);
    expect(m4.date.getMinutes()).toBe(4);
  });

  it("只有时间且已过 → 明天", () => {
    const r = parseNaturalDateTime("上午9点", NOW);
    expect(r!.date.getDate()).toBe(18);
    expect(r!.date.getHours()).toBe(9);
  });

  it("X点半与X点X分", () => {
    expect(parseNaturalDateTime("明天9点半", NOW)!.date.getMinutes()).toBe(30);
    expect(parseNaturalDateTime("明天9点20分", NOW)!.date.getMinutes()).toBe(20);
  });

  it("带年份的完整日期", () => {
    const r = parseNaturalDateTime("2027年3月1日上午10点", NOW);
    expect(r!.date.getFullYear()).toBe(2027);
    expect(r!.date.getMonth()).toBe(2);
    expect(r!.date.getHours()).toBe(10);
  });

  it("无法解析返回 null", () => {
    expect(parseNaturalDateTime("买牛奶", NOW)).toBeNull();
    expect(parseNaturalDateTime("", NOW)).toBeNull();
  });
});

/* LIB-1（第九轮审查）：「M月D日 / M/D / M-D」缺合法性回验——「6月31日」
   曾滚动成 7 月 1 日且因「已过顺延明年」推到明年，违反 JSDoc「非法数值
   组合按未命中处理」。与 8/6 位紧凑分支（月 13 / 日 32）同口径补测。 */
describe("LIB-1 · 月日分支日期合法性回验", () => {
  /** 基准对齐审查当日：2026-10-09（周五）14:00。 */
  const OCT = new Date(2026, 9, 9, 14, 0, 0);

  it("非法组合不命中：6月31日 / 13月5日 / 2月30日（日溢出滚动被拦截）", () => {
    expect(parseNaturalDateTime("6月31日交材料", OCT)).toBeNull();
    expect(parseNaturalDateTime("13月5日", OCT)).toBeNull();
    expect(parseNaturalDateTime("2月30日", OCT)).toBeNull();
  });

  it("分隔符分支同口径：6/31、6-31 不命中", () => {
    expect(parseNaturalDateTime("6/31 交材料", OCT)).toBeNull();
    expect(parseNaturalDateTime("6-31交材料", OCT)).toBeNull();
  });

  it("合法「10月1日」仍命中：已过（今天 10-09）→ 顺延明年 2027-10-01", () => {
    const r = parseNaturalDateTime("10月1日交材料", OCT);
    expect(r).not.toBeNull();
    expect(r!.date.getFullYear()).toBe(2027);
    expect(r!.date.getMonth()).toBe(9);
    expect(r!.date.getDate()).toBe(1);
    expect(r!.matched).toBe("10月1日");
  });

  it("闰年边界：2月29日 顺延到非闰年时整体不命中（第二次构造同样回验）", () => {
    // 2028 闰年 2月29日 已过（基准 3 月）→ 顺延 2029 非闰年 → 滚成 3月1日，须拒绝。
    expect(parseNaturalDateTime("2月29日", new Date(2028, 2, 1, 10, 0, 0))).toBeNull();
    // 闰年内未过 → 正常命中 2月29日。
    const r = parseNaturalDateTime("2月29日", new Date(2028, 1, 1, 10, 0, 0));
    expect(r!.date.getMonth()).toBe(1);
    expect(r!.date.getDate()).toBe(29);
  });

  it("回验不影响既有语义：未来的合法月日当月命中", () => {
    const r = parseNaturalDateTime("12月3日", OCT);
    expect(r!.date.getFullYear()).toBe(2026);
    expect(r!.date.getMonth()).toBe(11);
    expect(r!.date.getDate()).toBe(3);
  });
});

describe("：紧凑日期与 am/pm", () => {
  it("8 位 YYYYMMDD / 6 位 YYMMDD", () => {
    const r8 = parseNaturalDateTime("交报告 20260822", NOW);
    expect(r8!.date.getMonth()).toBe(7);
    expect(r8!.date.getDate()).toBe(22);
    expect(r8!.date.getHours()).toBe(23); // 仅日期 → 日末
    const r6 = parseNaturalDateTime("260822", NOW);
    expect(r6!.date.getFullYear()).toBe(2026);
    expect(r6!.date.getDate()).toBe(22);
  });

  it("非法紧凑串不命中（月 13 / 日 32）", () => {
    expect(parseNaturalDateTime("20261301", NOW)).toBeNull();
    expect(parseNaturalDateTime("260132", NOW)).toBeNull();
  });

  it("夹在长数字中的段不命中（前后还有数字）", () => {
    expect(parseNaturalDateTime("订单202608221", NOW)).toBeNull();
  });

  it("2:30pm / 9am / 12am", () => {
    const pm = parseNaturalDateTime("2:30pm 提交", NOW);
    expect(pm!.date.getDate()).toBe(17);
    expect(pm!.date.getHours()).toBe(14);
    expect(pm!.date.getMinutes()).toBe(30);
    const am = parseNaturalDateTime("9am 站会", NOW);
    // 9:00 已过（NOW=14:00）→ 顺延明天
    expect(am!.date.getDate()).toBe(18);
    expect(am!.date.getHours()).toBe(9);
    expect(parseNaturalDateTime("12am", NOW)!.date.getHours()).toBe(0);
  });

  it("4 位紧凑数字刻意不支持（歧义：1430 / 预算2000）", () => {
    expect(parseNaturalDateTime("1430", NOW)).toBeNull();
    expect(parseNaturalDateTime("预算2000元", NOW)).toBeNull();
  });
});

describe("stripMatchedDate", () => {
  it("移除命中的时间短语", () => {
    const r = parseNaturalDateTime("交论文 明天下午3点", NOW)!;
    expect(stripMatchedDate("交论文 明天下午3点", r.matched)).toBe("交论文");
  });
});
