/**
 * 「Enter 执行哪一条」的结果集解析（P2-39 纯函数，命令面板 / 设置搜索 /
 * 启动台共用）。
 *
 * 起因：面板渲染用的结果集由 `useDeferredValue(query)` 派生（输入首帧不被检索
 * 阻塞），而 Enter 处理器读的是**输入框此刻的值**。用户「打完最后一个字立刻
 * 回车」时 deferred 还落后一拍：高亮刚被 `onChange` 重置到第 0 项，执行的却是
 * 上一轮查询的第 0 项——命令面板首屏是基础命令，最坏会切视图 / 进编辑模式 /
 * 开面板，而面板会立刻收起，用户很难察觉。
 *
 * 口径：只有 `query === deferredQuery` 时才复用已渲染的结果集；否则用同步
 * query 现算一份。
 *
 * 这里是**唯一实现**（L1）：`resolveEnterResults` 同时给出「结果集」与
 * 「是否同源」两件事，启动台的 `enterSelection`（`features/launcher/
 * launcher-search-session.ts`）在此基础上再叠高亮下标规则，`enterResults`
 * 保持原签名供命令面板 / 设置搜索使用。不要在调用点重写这段三元式。
 */

type EnterResolution<T> = {
  /** 与同步 query 同源的结果集。 */
  list: readonly T[];
  /** `true` = 复用已渲染结果（调用方的高亮下标可信）。 */
  sameSource: boolean;
};

/**
 * 解析 Enter 该用的结果集。
 *
 * @param query - 输入框此刻的值（同步）。
 * @param deferredQuery - 渲染结果集对应的查询（可能落后一拍）。
 * @param rendered - 已渲染的结果集。
 * @param compute - 按查询现算结果集的函数（仅在同源判定失败时调用）。
 */
export function resolveEnterResults<T>(
  query: string,
  deferredQuery: string,
  rendered: readonly T[],
  compute: (q: string) => readonly T[]
): EnterResolution<T> {
  const sameSource = query === deferredQuery;
  return { list: sameSource ? rendered : compute(query), sameSource };
}

/**
 * 只取结果集（P2-39 原签名，命令面板 / 设置搜索在用）。
 *
 * 高亮下标由调用方自行钳制——启动台那条规则更严（不同源时不复用旧下标），
 * 走 `launcher-search-session.enterSelection`。
 */
export function enterResults<T>(
  query: string,
  deferredQuery: string,
  rendered: readonly T[],
  compute: (q: string) => readonly T[]
): readonly T[] {
  return resolveEnterResults(query, deferredQuery, rendered, compute).list;
}
