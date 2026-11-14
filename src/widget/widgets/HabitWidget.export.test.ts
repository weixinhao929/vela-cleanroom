import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * FW2-09（P3）：习惯 CSV 导出此前 createObjectURL → a.click() → 同步
 * revokeObjectURL，且 `a` 从未挂进文档——Chromium 可能在 revoke 之后才读
 * blob，偶发「点了导出没反应 / 空文件」。现在复用 downloadTextFile 的写法：
 * append → click → remove → 1s 后 revoke。
 */
import type { Habit } from "../../store/habits-store";
import { buildHabitCsv, downloadCsv } from "./HabitWidget";

const tr = (s: string) => s;

const habit = (id: string, name: string, done: Record<string, boolean>): Habit => ({ id, name, done });

describe("buildHabitCsv（纯函数）", () => {
  it("表头 + 仅已打卡记录（按习惯分组、组内日期升序），含 BOM", () => {
    const csv = buildHabitCsv(
      [
        habit("1", "早起", { "2026-10-24": true, "2026-10-22": true, "2026-10-23": false }),
        habit("2", "读书", { "2026-10-23": true })
      ],
      tr
    );
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv.slice(1).split("\n")).toEqual([
      "习惯,日期,完成",
      "早起,2026-10-22,是",
      "早起,2026-10-24,是",
      "读书,2026-10-23,是"
    ]);
  });

  it("含逗号 / 引号 / 换行的习惯名按 RFC 4180 转义", () => {
    const csv = buildHabitCsv([habit("1", 'a,b"c\nd', { "2026-10-24": true })], tr);
    expect(csv).toContain('"a,b""c\nd",2026-10-24,是');
  });
});

describe("downloadCsv（click 时序）", () => {
  let created: string;
  let revoked: string[];
  let inDocumentAtClick: boolean | null;
  let hrefAtClick: string | null;
  let downloadAtClick: string | null;

  beforeEach(() => {
    created = "";
    revoked = [];
    inDocumentAtClick = null;
    hrefAtClick = null;
    downloadAtClick = null;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: () => {
        created = "blob:habit-test";
        return created;
      }
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: (u: string) => {
        revoked.push(u);
      }
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      inDocumentAtClick = document.body.contains(this);
      hrefAtClick = this.getAttribute("href");
      downloadAtClick = this.getAttribute("download");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("click 时 anchor 已挂载、revoke 延迟执行", () => {
    vi.useFakeTimers();
    downloadCsv("habits-2026-10-24.csv", "\uFEFFa,b\n1,2");
    // click 那一刻：a 在文档里、href 指向 blob、文件名正确。
    expect(inDocumentAtClick).toBe(true);
    expect(hrefAtClick).toBe(created);
    expect(downloadAtClick).toBe("habits-2026-10-24.csv");
    // click 之后 a 被摘掉，但 URL 仍存活（不能同步 revoke）。
    expect(document.body.querySelector("a[download]")).toBeNull();
    expect(revoked).toEqual([]);

    vi.advanceTimersByTime(999);
    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(revoked).toEqual([created]);
  });
});
