/**
 * ICS（RFC 5545）文本格式化的最小公共集：值转义、折行、本地浮动时间戳。
 * 日历导出（lib/ics.ts）与课表导出（widget/timetable-extras.ts）共用。
 */

/** ICS 文本值转义（反斜杠/分号/逗号/换行）——日历与课表导出共用同一份。 */
export function icsEscape(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** 单个字符的 UTF-8 字节数（按码点判断，代理对算一个 4 字节字符）。 */
function utf8Bytes(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/** 折行后单行内容上限（octets，不含续行前导空格与 CRLF）。
 *  RFC 5545 §3.1：内容行 SHOULD NOT 超过 75 octets（含续行空格）。 */
const FOLD_OCTETS = 74;

/**
 * RFC 5545 折行：每 74 **octets** 续行（续行以单个空格开头，故总长 ≤ 75）。
 *
 * R10-P3：按码点累加 UTF-8 字节数切分（不再按 JS 字符数），且只在字符边界
 * 处断开——中文/emoji 不被劈开，也不会让一行 74 个汉字撑成 222 octets。
 */
export function foldLine(line: string): string {
  const segs: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const n = utf8Bytes(ch);
    if (bytes + n > FOLD_OCTETS && cur.length > 0) {
      segs.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  if (cur.length > 0) segs.push(cur);
  return segs.join("\r\n ");
}

const p2 = (n: number) => String(n).padStart(2, "0");

/**
 * 本地浮动时间戳 `YYYYMMDDTHHMMSS`。
 *
 * `seconds` 省略时取该时刻的真实秒（日历导出的 DTSTAMP/DTSTART）；课表导出
 * 的节次时刻本就整分对齐，调用方显式传 0 保持原输出的秒位恒为 00。
 */
export function icsLocalStamp(d: Date, seconds: number = d.getSeconds()): string {
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}T${p2(d.getHours())}${p2(d.getMinutes())}${p2(seconds)}`;
}
