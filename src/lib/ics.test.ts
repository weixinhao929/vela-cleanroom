import { describe, expect, it } from "vitest";
import { buildCalendarIcs, parseIcs } from "./ics";

/**
 * ICS 解析回归：折行/转义、全天与定时、UTC 戳换算、跨天铺开（DTEND 排他）、
 * 窗口钳制、RRULE 展开（COUNT/INTERVAL/UNTIL）与排序。
 */
const win = (from: [number, number, number], to: [number, number, number]) => ({
  start: new Date(from[0], from[1] - 1, from[2]),
  end: new Date(to[0], to[1] - 1, to[2], 23, 59, 59)
});

function vcal(...events: string[]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", ...events, "END:VCALENDAR"].join("\r\n");
}
function vevent(lines: string[]): string {
  return ["BEGIN:VEVENT", ...lines, "END:VEVENT"].join("\r\n");
}

describe("parseIcs · 基本字段", () => {
  it("定时事件：日期/起止时间/标题/地点/uid 按日期后缀", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const out = parseIcs(
      vcal(vevent(["UID:abc", "SUMMARY:组会", "LOCATION:教1-101", "DTSTART:20260914T090000", "DTEND:20260914T103000"])),
      start,
      end
    );
    expect(out).toEqual([
      {
        uid: "abc:2026-09-14",
        title: "组会",
        location: "教1-101",
        date: "2026-09-14",
        time: "09:00",
        endTime: "10:30",
        remind: 0,
        repeat: "none",
        repeatEvery: 1,
        repeatUntil: ""
      }
    ]);
  });

  it("全天事件：time/endTime 为空", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const out = parseIcs(
      vcal(vevent(["UID:d", "SUMMARY:假期", "DTSTART;VALUE=DATE:20260915", "DTEND;VALUE=DATE:20260916"])),
      start,
      end
    );
    expect(out).toEqual([
      {
        uid: "d:2026-09-15",
        title: "假期",
        location: "",
        date: "2026-09-15",
        time: "",
        endTime: "",
        remind: 0,
        repeat: "none",
        repeatEvery: 1,
        repeatUntil: ""
      }
    ]);
  });

  it("折行续接与转义序列还原；缺 SUMMARY 用占位标题", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const text = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:f",
      "SUMMARY:很长的标题\\, 带逗号",
      " 以及续行",
      "DTSTART:20260914T080000",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:g",
      "DTSTART:20260914T090000",
      "END:VEVENT",
      "END:VCALENDAR"
    ].join("\r\n");
    const out = parseIcs(text, start, end);
    expect(out.map((e) => e.title)).toEqual(["很长的标题, 带逗号以及续行", "（无标题）"]);
  });

  it("带 Z 的 UTC 时间戳换算成本地时间", () => {
    const { start, end } = win([2026, 9, 10], [2026, 9, 20]);
    const out = parseIcs(vcal(vevent(["UID:z", "SUMMARY:远程会", "DTSTART:20260914T010000Z"])), start, end);
    const local = new Date(Date.UTC(2026, 8, 14, 1, 0, 0));
    const hh = String(local.getHours()).padStart(2, "0");
    const mm = String(local.getMinutes()).padStart(2, "0");
    expect(out).toHaveLength(1);
    expect(out[0].time).toBe(`${hh}:${mm}`);
  });

  /* F9-08：带 Z 的值是绝对时刻，必须按 Date.UTC 构造。旧实现先本地构造再用
     该「误读时刻」的 getTimezoneOffset() 反推——只有当该墙钟在本地不存在
     （春季跳变的空洞小时）时才偏 1h。下面这些戳正是各族 DST 空洞的命中带
     （Berlin 02:00–03:00 / New_York 02:00–03:00 的 UTC 对应点）：在有 DST 的
     时区上跑，旧实现会给出与 Date.UTC 不等的结果。 */
  it("带 Z 的 UTC 戳按绝对时刻解析（DST 空洞不偏移）", () => {
    const { start, end } = win([2026, 3, 1], [2026, 11, 30]);
    const cases: [string, [number, number, number, number, number][]][] = [
      ["20260329T020000Z", [[2026, 3, 29, 2, 0]]],
      ["20260329T023000Z", [[2026, 3, 29, 2, 30]]],
      ["20260308T020000Z", [[2026, 3, 8, 2, 0]]],
      ["20261025T020000Z", [[2026, 10, 25, 2, 0]]],
      ["20261101T013000Z", [[2026, 11, 1, 1, 30]]]
    ];
    for (const [stampValue, [expected]] of cases) {
      const out = parseIcs(vcal(vevent(["UID:dst", "SUMMARY:绝对时刻", `DTSTART:${stampValue}`])), start, end);
      expect(out, stampValue).toHaveLength(1);
      const want = new Date(Date.UTC(expected[0], expected[1] - 1, expected[2], expected[3], expected[4]));
      const hh = String(want.getHours()).padStart(2, "0");
      const mm = String(want.getMinutes()).padStart(2, "0");
      expect(out[0].time, stampValue).toBe(`${hh}:${mm}`);
      expect(out[0].date, stampValue).toBe(
        `${want.getFullYear()}-${String(want.getMonth() + 1).padStart(2, "0")}-${String(want.getDate()).padStart(2, "0")}`
      );
    }
  });

  it("没有 DTSTART 的事件被跳过；无 VEVENT 返回空", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    expect(parseIcs(vcal(vevent(["UID:x", "SUMMARY:坏事件"])), start, end)).toEqual([]);
    expect(parseIcs("BEGIN:VCALENDAR\r\nEND:VCALENDAR", start, end)).toEqual([]);
  });
});

describe("parseIcs · 跨天与窗口", () => {
  it("全天多日事件按 DTEND 排他铺开（Google 单日全天 = DTSTART 当天 / DTEND 次日）", () => {
    const { start, end } = win([2026, 9, 1], [2026, 9, 30]);
    const out = parseIcs(
      vcal(vevent(["UID:m", "SUMMARY:出差", "DTSTART;VALUE=DATE:20260914", "DTEND;VALUE=DATE:20260917"])),
      start,
      end
    );
    expect(out.map((e) => e.date)).toEqual(["2026-09-14", "2026-09-15", "2026-09-16"]);
    expect(out.map((e) => e.uid)).toEqual(["m:2026-09-14", "m:2026-09-15", "m:2026-09-16"]);
  });

  it("定时多日事件：首日带开始时间，后续天不带；超 24h 不显示结束时间", () => {
    const { start, end } = win([2026, 9, 1], [2026, 9, 30]);
    const out = parseIcs(
      vcal(vevent(["UID:t", "SUMMARY:研讨会", "DTSTART:20260914T090000", "DTEND:20260916T170000"])),
      start,
      end
    );
    expect(out.map((e) => [e.date, e.time, e.endTime])).toEqual([
      ["2026-09-14", "09:00", ""],
      ["2026-09-15", "", ""],
      ["2026-09-16", "", ""]
    ]);
  });

  it("早于窗口开始的长事件从窗口起点铺开，窗口外日期不产出", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 16]);
    const out = parseIcs(
      vcal(vevent(["UID:l", "SUMMARY:长期", "DTSTART;VALUE=DATE:20260901", "DTEND;VALUE=DATE:20261001"])),
      start,
      end
    );
    expect(out.map((e) => e.date)).toEqual(["2026-09-14", "2026-09-15", "2026-09-16"]);
  });

  it("完全落在窗口外的事件不产出", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    expect(
      parseIcs(vcal(vevent(["UID:o", "SUMMARY:过去", "DTSTART:20260901T090000", "DTEND:20260901T100000"])), start, end)
    ).toEqual([]);
  });
});

describe("parseIcs · RRULE", () => {
  it("WEEKLY + COUNT 展开固定次数", () => {
    const { start, end } = win([2026, 9, 1], [2026, 10, 31]);
    const out = parseIcs(
      vcal(
        vevent([
          "UID:w",
          "SUMMARY:周会",
          "DTSTART:20260914T100000",
          "DTEND:20260914T110000",
          "RRULE:FREQ=WEEKLY;COUNT=3"
        ])
      ),
      start,
      end
    );
    expect(out.map((e) => e.date)).toEqual(["2026-09-14", "2026-09-21", "2026-09-28"]);
    expect(out.every((e) => e.time === "10:00" && e.endTime === "11:00")).toBe(true);
  });

  it("DAILY + INTERVAL=2 只落在隔天，且不越过 UNTIL", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 30]);
    const out = parseIcs(
      vcal(
        vevent(["UID:dl", "SUMMARY:隔天", "DTSTART;VALUE=DATE:20260914", "RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20260919"])
      ),
      start,
      end
    );
    expect(out.map((e) => e.date)).toEqual(["2026-09-14", "2026-09-16", "2026-09-18"]);
  });

  it("重复实例只产出落在窗口内的那些（DTSTART 早于窗口时回看推进）", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const out = parseIcs(
      vcal(vevent(["UID:b", "SUMMARY:每周", "DTSTART:20260601T090000", "RRULE:FREQ=WEEKLY"])),
      start,
      end
    );
    expect(out.map((e) => e.date)).toEqual(["2026-09-14"]); // 6-1 起每周一，窗口内只有 9-14
  });

  it("不支持的 FREQ 整条跳过", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    expect(
      parseIcs(vcal(vevent(["UID:h", "SUMMARY:每小时", "DTSTART:20260914T090000", "RRULE:FREQ=HOURLY"])), start, end)
    ).toEqual([]);
  });
});

describe("parseIcs · 排序", () => {
  it("按日期再按时间升序，全天（空 time）排在当天最前", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const out = parseIcs(
      vcal(
        vevent(["UID:1", "SUMMARY:晚", "DTSTART:20260915T180000"]),
        vevent(["UID:2", "SUMMARY:早", "DTSTART:20260914T080000"]),
        vevent(["UID:3", "SUMMARY:全天", "DTSTART;VALUE=DATE:20260915"]),
        vevent(["UID:4", "SUMMARY:午", "DTSTART:20260915T120000"])
      ),
      start,
      end
    );
    expect(out.map((e) => e.title)).toEqual(["早", "全天", "午", "晚"]);
  });
});

describe("parseIcs · BYDAY / EXDATE / VALARM", () => {
  it("WEEKLY + BYDAY=MO,WE 每周展开两个星期几（DTSTART 之前不生成）", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 27]);
    const out = parseIcs(
      vcal(vevent(["UID:bd", "SUMMARY:双日课", "DTSTART:20260916T100000", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE"])),
      start,
      end
    );
    // DTSTART 周三 9-16；所在周周一 9-14 早于 DTSTART 不生成。
    expect(out.map((e) => e.date)).toEqual(["2026-09-16", "2026-09-21", "2026-09-23"]);
  });

  it("MONTHLY + BYDAY=2TU 展开每月第二个周二", () => {
    const { start, end } = win([2026, 9, 1], [2026, 10, 31]);
    const out = parseIcs(
      vcal(vevent(["UID:m2", "SUMMARY:月度会", "DTSTART:20260908T090000", "RRULE:FREQ=MONTHLY;BYDAY=2TU"])),
      start,
      end
    );
    expect(out.map((e) => e.date)).toEqual(["2026-09-08", "2026-10-13"]); // 9 月第 2 个周二=8 日，10 月=13 日
  });

  it("EXDATE 排除单次实例（DATE 与 DATETIME 两种写法）", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 30]);
    const out = parseIcs(
      vcal(
        vevent([
          "UID:ex",
          "SUMMARY:周课",
          "DTSTART:20260914T080000",
          "RRULE:FREQ=WEEKLY;COUNT=3",
          "EXDATE;VALUE=DATE:20260921",
          "EXDATE:20260928T080000"
        ])
      ),
      start,
      end
    );
    expect(out.map((e) => e.date)).toEqual(["2026-09-14"]); // 后两场都被排除
  });

  it("VALARM TRIGGER 折算提前提醒分钟（正值/畸形视为无）", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const out = parseIcs(
      vcal(
        vevent([
          "UID:va",
          "SUMMARY:带提醒",
          "DTSTART:20260915T090000",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "TRIGGER:-PT30M",
          "END:VALARM"
        ]),
        vevent(["UID:vb", "SUMMARY:坏提醒", "DTSTART:20260915T100000", "BEGIN:VALARM", "TRIGGER:PT15M", "END:VALARM"]),
        vevent(["UID:vc", "SUMMARY:天级提醒", "DTSTART:20260915T110000", "BEGIN:VALARM", "TRIGGER:-P1D", "END:VALARM"])
      ),
      start,
      end
    );
    expect(out.find((e) => e.uid.startsWith("va"))?.remind).toBe(30);
    expect(out.find((e) => e.uid.startsWith("vb"))?.remind).toBe(0);
    expect(out.find((e) => e.uid.startsWith("vc"))?.remind).toBe(1440);
  });

  it("RRULE 语义直译：无 BYDAY/COUNT 时映射 repeat/interval/until", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 30]);
    const out = parseIcs(
      vcal(
        vevent(["UID:tr", "SUMMARY:双周", "DTSTART:20260914T090000", "RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=20261001"])
      ),
      start,
      end
    );
    expect(out[0]).toMatchObject({ repeat: "weekly", repeatEvery: 2, repeatUntil: "2026-10-01" });
    // 带 BYDAY 的规则导入语义保守回退 none（避免导入后过度重复）。
    const byday = parseIcs(
      vcal(vevent(["UID:tb", "SUMMARY:BYDAY", "DTSTART:20260916T100000", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE"])),
      start,
      end
    );
    expect(byday[0].repeat).toBe("none");
  });
});

describe("buildCalendarIcs · 导出", () => {
  const ev = (p: Partial<Parameters<typeof buildCalendarIcs>[0][string][number]>) => ({
    id: "x",
    text: "事件",
    time: "09:00",
    endTime: "",
    repeat: "none",
    repeatEvery: 1,
    repeatUntil: "",
    excepted: [],
    remind: 0,
    location: "",
    note: "",
    ...p
  });

  it("定时事件：DTSTART/DTEND 浮动时间；全天：VALUE=DATE 且 DTEND 次日", () => {
    const ics = buildCalendarIcs({
      "2026-09-14": [ev({ id: "t1", text: "定时", time: "09:00", endTime: "10:30" })],
      "2026-09-15": [ev({ id: "a1", text: "全天", time: "" })]
    });
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("DTSTART:20260914T090000");
    expect(ics).toContain("DTEND:20260914T103000");
    expect(ics).toContain("DTSTART;VALUE=DATE:20260915");
    expect(ics).toContain("DTEND;VALUE=DATE:20260916"); // 排他次日
    expect(ics).toContain("SUMMARY:定时");
    expect(ics).toContain("SUMMARY:全天");
  });

  it("重复/例外/提醒全量映射：RRULE + EXDATE + VALARM", () => {
    const ics = buildCalendarIcs({
      "2026-09-14": [
        ev({
          id: "r1",
          text: "双周会",
          time: "14:00",
          endTime: "15:00",
          repeat: "weekly",
          repeatEvery: 2,
          repeatUntil: "2026-12-31",
          excepted: ["2026-09-28"],
          remind: 15,
          location: "A 栋",
          note: "带\\;分号"
        })
      ]
    });
    expect(ics).toContain("RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=20261231T235959");
    // R10-P2-2：EXDATE 必须与实例 DTSTART 精确相等（14:00），此前写死 T000000
    // 会被外部日历忽略（被删的发生重新出现）。
    expect(ics).toContain("EXDATE:20260928T140000");
    expect(ics).toContain("TRIGGER:-PT15M");
    expect(ics).toContain("LOCATION:A 栋");
    expect(ics).toContain("DESCRIPTION:带\\\\\\;分号"); // 源 `\;`（1 反斜杠）→ 转义后 `\\` + `\;`（3 反斜杠）
  });

  it("导出 → parseIcs 往返：重复/例外/提醒语义保留", () => {
    const ics = buildCalendarIcs({
      "2026-09-14": [ev({ id: "rt", text: "每周", time: "10:00", endTime: "11:00", repeat: "weekly", remind: 30 })]
    });
    const back = parseIcs(ics, new Date(2026, 8, 14), new Date(2026, 8, 27));
    expect(back.map((e) => e.date)).toEqual(["2026-09-14", "2026-09-21"]);
    expect(back[0]).toMatchObject({ time: "10:00", endTime: "11:00", remind: 30, repeat: "weekly" });
  });

  it("R10-P2-2：EXDATE 时刻精确匹配，导出→导入往返例外日被排除", () => {
    const ics = buildCalendarIcs({
      "2026-09-14": [
        ev({ id: "x1", text: "周会", time: "14:00", endTime: "15:00", repeat: "weekly", excepted: ["2026-09-28"] })
      ]
    });
    expect(ics).toContain("EXDATE:20260928T140000");
    const back = parseIcs(ics, new Date(2026, 8, 1), new Date(2026, 9, 31));
    const dates = back.map((e) => e.date);
    expect(dates).toContain("2026-09-21");
    expect(dates).not.toContain("2026-09-28");
  });

  it("R10-P3：全天重复 UNTIL 用 DATE 型；24:00 结束落次日 T000000", () => {
    const ics = buildCalendarIcs({
      "2026-10-31": [
        ev({ id: "a1", text: "月末", time: "", repeat: "monthEnd", repeatUntil: "2026-12-31" }),
        ev({ id: "a2", text: "夜班", time: "23:00", endTime: "24:00" })
      ]
    });
    expect(ics).toContain("RRULE:FREQ=MONTHLY;BYMONTHDAY=-1;UNTIL=20261231");
    expect(ics).not.toContain("UNTIL=20261231T235959");
    expect(ics).toContain("DTEND:20261101T000000");
    expect(ics).not.toContain("T240000");
  });

  it("长行折行（≤74 字符续行）与 CRLF 行尾", () => {
    const ics = buildCalendarIcs({
      "2026-09-14": [ev({ id: "long", text: "很长的标题".repeat(30) })]
    });
    const lines = ics.split("\r\n");
    expect(lines.every((l) => l.length <= 75)).toBe(true);
    expect(ics).toContain("\r\n ");
  });

  /* 折行口径：RFC 5545 §3.1 的 75 是 **octets** 不是字符——中文一字三字节，
     按字符切会让一行长达 222 octets，严格解析器（Google/Outlook/Apple）拒收。 */
  it("折行按 UTF-8 字节（中文行≤ 75 octets、不劈开多字节字符、末尾有 CRLF）", () => {
    const title = "很长的标题".repeat(30);
    const ics = buildCalendarIcs({ "2026-09-14": [ev({ id: "cjk", text: title })] });
    const enc = new TextEncoder();
    const physical = ics.split("\r\n");
    expect(physical.every((l) => enc.encode(l).length <= 75)).toBe(true);
    expect(physical.some((l) => l.startsWith(" "))).toBe(true);
    // 反向展开后必须逐字还原——证明切点落在字符边界，未劈开三字节汉字。
    const logical = ics.replace(/\r\n[ \t]/g, "").split("\r\n");
    expect(logical).toContain(`SUMMARY:${title}`);
    // RFC 要求每条内容行（含最后一行）以换行终止。
    expect(ics.endsWith("\r\n")).toBe(true);
  });
});

/**
 * WD-2（R-前端-2 同型）：RRULE 展开的 600 周期配额此前从 DTSTART 起数——
 * daily 系列距窗口起点超约 20 个月即在抵达窗口前烧光配额，订阅面静默丢失。
 * 修复后配额窗口相对（p0 + 600），且 COUNT 仍从 DTSTART 精确计数。
 */
describe("parseIcs · WD-2 周期配额窗口相对化", () => {
  it("DTSTART 早于窗口起点约 2 年的 daily 系列：窗口内实例正常展开（不再静默丢失）", () => {
    const { start, end } = win([2026, 10, 1], [2026, 10, 31]);
    const out = parseIcs(
      vcal(vevent(["UID:old-daily", "SUMMARY:每日打卡", "DTSTART:20240101T090000", "RRULE:FREQ=DAILY"])),
      start,
      end
    );
    // 2024-01-01 → 窗口起点约 33 个月 > 600 天：修复前此处为空数组。
    expect(out.length).toBe(31);
    expect(out[0]).toMatchObject({ date: "2026-10-01", time: "09:00" });
    expect(out[30]).toMatchObject({ date: "2026-10-31" });
  });

  it("COUNT 从 DTSTART 精确计数（预跳不改变 COUNT 语义）：早期 COUNT=3 系列不进窗口", () => {
    const { start, end } = win([2026, 10, 1], [2026, 10, 31]);
    const out = parseIcs(
      vcal(vevent(["UID:cnt", "SUMMARY:三次课", "DTSTART:20240101T090000", "RRULE:FREQ=DAILY;COUNT=3"])),
      start,
      end
    );
    expect(out).toEqual([]);
  });

  it("weekly 长龄系列同样覆盖（600 周 ≈ 11.5 年，正常路径不回归）", () => {
    const { start, end } = win([2026, 10, 1], [2026, 10, 31]);
    const out = parseIcs(
      vcal(vevent(["UID:old-weekly", "SUMMARY:周会", "DTSTART:20100104T090000", "RRULE:FREQ=WEEKLY"])),
      start,
      end
    );
    // 2010 年起的每周一：2026 年 10 月有 4 个周一（5/12/19/26）。
    expect(out.length).toBe(4);
    expect(out.every((o) => new Date(o.date).getDay() === 1)).toBe(true);
  });
});

/**
 * WD-12（第九轮审查）：RRULE 实例跨天铺开——emit 此前只输出实例开始日，
 * 与非重复分支（firstDay 钳制 + 逐日 spread≤400 + 全天 DTEND 排他）语义
 * 不一致：三天周会在周二/周三的窗口查询里凭空消失。
 */
describe("parseIcs · WD-12 重复实例跨天铺开", () => {
  /** 周一 09:00 → 周三 09:00 的三天周会（覆盖周一/周二/周三）。 */
  const weekly3d = vcal(
    vevent(["UID:wd12a", "SUMMARY:三天周会", "DTSTART:20260914T090000", "DTEND:20260916T090000", "RRULE:FREQ=WEEKLY"])
  );

  it("周二窗口：实例持续入窗，产出周二一条（非首日无时间）", () => {
    const { start, end } = win([2026, 9, 15], [2026, 9, 15]);
    const out = parseIcs(weekly3d, start, end);
    expect(out.map((e) => [e.uid, e.date, e.time])).toEqual([["wd12a:2026-09-15", "2026-09-15", ""]]);
  });

  it("周三窗口：末日（DTEND 当天 09:00 结束）同样在覆盖范围内", () => {
    const { start, end } = win([2026, 9, 16], [2026, 9, 16]);
    const out = parseIcs(weekly3d, start, end);
    expect(out.map((e) => e.date)).toEqual(["2026-09-16"]);
  });

  it("开始日落在窗口前一天但持续入窗的实例不被丢弃；窗口外日期不产出", () => {
    const { start, end } = win([2026, 9, 15], [2026, 9, 16]);
    const out = parseIcs(weekly3d, start, end);
    expect(out.map((e) => e.date)).toEqual(["2026-09-15", "2026-09-16"]);
    // 整周窗口：首日 09:00 带时间（跨天 ≥24h 不显示结束时间），14/15/16 各一条；
    // 下周一（9-21）实例在窗口（止于周日 9-20）外不产出。
    const { start: ws, end: we } = win([2026, 9, 14], [2026, 9, 20]);
    const full = parseIcs(weekly3d, ws, we);
    expect(full.map((e) => [e.date, e.time, e.endTime])).toEqual([
      ["2026-09-14", "09:00", ""],
      ["2026-09-15", "", ""],
      ["2026-09-16", "", ""]
    ]);
  });

  it("全天重复事件按排他 DTEND 铺开（DTEND 9-17 → 覆盖 14/15/16 三天）", () => {
    const allday3d = vcal(
      vevent([
        "UID:wd12ad",
        "SUMMARY:三天值班",
        "DTSTART;VALUE=DATE:20260914",
        "DTEND;VALUE=DATE:20260917",
        "RRULE:FREQ=WEEKLY"
      ])
    );
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const out = parseIcs(allday3d, start, end);
    expect(out.map((e) => [e.date, e.time])).toEqual([
      ["2026-09-14", ""],
      ["2026-09-15", ""],
      ["2026-09-16", ""]
    ]);
    // 下一轮（9-21 起）落在后一周窗口里同样铺开。
    const { start: s2, end: e2 } = win([2026, 9, 21], [2026, 9, 23]);
    const next = parseIcs(allday3d, s2, e2);
    expect(next.map((e) => e.date)).toEqual(["2026-09-21", "2026-09-22", "2026-09-23"]);
  });

  it("单日重复事件行为不变：每天一条、带起止时间，无逐日复制", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 16]);
    const out = parseIcs(
      vcal(
        vevent(["UID:wd12s", "SUMMARY:日报", "DTSTART:20260914T100000", "DTEND:20260914T110000", "RRULE:FREQ=DAILY"])
      ),
      start,
      end
    );
    expect(out.map((e) => [e.date, e.time, e.endTime])).toEqual([
      ["2026-09-14", "10:00", "11:00"],
      ["2026-09-15", "10:00", "11:00"],
      ["2026-09-16", "10:00", "11:00"]
    ]);
  });

  it("400 天铺开上限仍生效（跨窗口长持续重复实例钳制在 400 条）", () => {
    const { start, end } = win([2026, 1, 1], [2027, 12, 31]);
    const out = parseIcs(
      vcal(
        vevent([
          "UID:wd12cap",
          "SUMMARY:长持续",
          "DTSTART:20250101T090000",
          "DTEND:20300101T090000",
          "RRULE:FREQ=DAILY;COUNT=1"
        ])
      ),
      start,
      end
    );
    // 覆盖日 2026-01-01..2027-12-31 共 730 天 > 400 → 钳制；实例开始日
    // （2025-01-01）在窗口外，从窗口起点铺开且均为无时间的持续日。
    expect(out).toHaveLength(400);
    expect(out[0]).toMatchObject({ date: "2026-01-01", time: "" });
    expect(out[399].date).toBe("2027-02-04");
  });
});

/**
 * WD-9/WD-10（第八轮审查）：转义顺序与 VALUE=DATE 前缀误匹配。
 */
describe("parseIcs · 文本转义与参数边界（WD-9/WD-10）", () => {
  it("WD-9：标题含字面「反斜杠+n」（Windows 路径）解析不失真", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    // 导出侧 icsEscape 对 C:\new folder 产出 SUMMARY:C:\\new folder
    //（转义反斜杠 + 字面 n）——旧链式 replace 会误还原成换行。
    const out = parseIcs(vcal(vevent(["UID:wd9", "SUMMARY:C:\\\\new folder", "DTSTART:20260914T090000"])), start, end);
    expect(out[0]?.title).toBe("C:\\new folder");
  });

  it("WD-9：地点含转义逗号/分号与转义反斜杠混合，全部正确还原", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const out = parseIcs(
      vcal(vevent(["UID:wd9b", "SUMMARY:x", "LOCATION:a\\,b\\;c\\\\d", "DTSTART:20260914T090000"])),
      start,
      end
    );
    expect(out[0]?.location).toBe("a,b;c\\d");
  });

  it("WD-10：显式 VALUE=DATE-TIME 参数的事件不再被当全天解析丢弃", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const out = parseIcs(
      vcal(
        vevent([
          "UID:wd10",
          "SUMMARY:显式DATE-TIME",
          "DTSTART;VALUE=DATE-TIME:20260914T090000",
          "DTEND;VALUE=DATE-TIME:20260914T100000"
        ])
      ),
      start,
      end
    );
    // 显式 DATE-TIME 不得因 VALUE=DATE 前缀误匹配而整事件丢弃。
    expect(out.length).toBe(1);
    expect(out[0]?.time).toBe("09:00");
    expect(out[0]?.endTime).toBe("10:00");
  });

  it("WD-10：真正的 VALUE=DATE 全天事件不受负向前缀影响", () => {
    const { start, end } = win([2026, 9, 14], [2026, 9, 20]);
    const out = parseIcs(vcal(vevent(["UID:wd10b", "SUMMARY:全天", "DTSTART;VALUE=DATE:20260915"])), start, end);
    expect(out.length).toBe(1);
    expect(out[0]?.time).toBe("");
  });
});
