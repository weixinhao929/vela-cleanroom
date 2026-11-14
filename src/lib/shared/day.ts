/**
 * 本地时区的「日界」换算：自然语言日期解析用 Date 形态，任务看板用毫秒数形态，
 * 两种签名各自保留（内部 Calendar 字段取法不同，行为与各自原实现一致）。
 */

/** 同一时刻所在本地日的 00:00（Date 形态；入参不被修改）。 */
export function startOfDayDate(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

/** 本地时区某时刻所在日的 00:00 毫秒时间戳。 */
export function startOfDayMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
