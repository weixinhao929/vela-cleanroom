/**
 * 跨窗口同步的「远端应用」门闩。
 *
 * 两个作用域，用途不同：
 *
 *  1. **全局**（begin/endRemoteApply）：用于「非用户编辑」的晚到写入——
 *     settings/app 两 store 的水合（hydrateSettingsFromDb / hydrateApp 的
 *     异步 DB 合并可能落在同步 hook 挂载之后）。这些写入不属于任何一条通道，
 *     一旦被订阅当成本地编辑，就会把一份陈旧 DB 快照盖上新时间戳广播成
 *     「全网最新值」（「设置里快速切换后一直来回切换」风暴的第一块多米诺）。
 *
 *  2. **按通道**（withChannelApply / isChannelApplying）：用于「采纳远端
 *     包」——此时只该压掉**同一条通道**的对外广播。
 *
 * 为什么必须按通道：#R2 之前 cross-window 用模块级单布尔 `applyingRemote`，
 * 所有通道共用。设置窗正在采纳 `sync:calendar-append` 的远端包时，若桌面窗推来
 * 一个 `sync:gallery`，`applyingRemote` 为真 → gallery 订阅的变更被吞掉，这次
 * 编辑一直到下一次任意编辑才补发；反过来两条通道也会互相压制。
 * 更糟的是嵌套采纳（gallery 采纳里又触发 calendar-append 对账）会把布尔提前
 * 置回 false，让外层的回声抑制失效——计数式通道作用域同时解决这两点。
 *
 * 门闩独立成模块（而非 cross-window 的模块级变量）正是为了允许 store 层
 * 引用而不制造初始化期循环依赖：两侧都只在运行期函数内取值。
 */

import type { SYNC_EVENTS } from "./sync/events";

/**
 * 采纳作用域：M6 起不再等于 `sync:*` 通道——`pomodoro` 是 `state:focus`
 * 的番茄控制态切片（已无同名通道），订阅侧仍需一个作用域来跳过回推。
 * 其余作用域从 SYNC_EVENTS 的 key 派生，避免第二份手工名单漂移。
 */
export type SyncChannel = keyof typeof SYNC_EVENTS | "pomodoro";

/* ── 全局作用域（水合等「非用户编辑」写入） ── */
let depth = 0;

/** 进入远端应用区段（可嵌套；务必在 finally 里配对 end）。 */
export function beginRemoteApply(): void {
  depth++;
}

/** 退出远端应用区段（下界 0，防误配对后永久卡死广播）。 */
export function endRemoteApply(): void {
  depth = Math.max(0, depth - 1);
}

/** 当前是否处于远端应用区段（同步订阅据此跳过广播与编辑盖章）。 */
export function isRemoteApplying(): boolean {
  return depth > 0;
}

/** 同步执行 fn 并抑制其对跨窗口广播的可见性；异常原样抛出。 */
export function withRemoteApply<T>(fn: () => T): T {
  beginRemoteApply();
  try {
    return fn();
  } finally {
    endRemoteApply();
  }
}

/* ── 按通道作用域（采纳某条通道的远端包） ── */
const channelDepth = new Map<SyncChannel, number>();

/**
 * 同步执行 fn，期间只压掉 `channel` 这条链路的对外广播。
 *
 * 计数而非布尔：widgets 的采纳过程里可能再触发 dock 对账（另一次
 * withChannelApply），嵌套时布尔会被内层提前置回，外层剩余区段就漏广播了。
 */
export function withChannelApply<T>(channel: SyncChannel, fn: () => T): T {
  channelDepth.set(channel, (channelDepth.get(channel) ?? 0) + 1);
  try {
    return fn();
  } finally {
    const next = (channelDepth.get(channel) ?? 1) - 1;
    if (next <= 0) channelDepth.delete(channel);
    else channelDepth.set(channel, next);
  }
}

/** 该通道当前是否处于远端采纳区段（该通道的订阅据此跳过广播）。 */
export function isChannelApplying(channel: SyncChannel): boolean {
  return (channelDepth.get(channel) ?? 0) > 0;
}

/**
 * 进入通道采纳区段（与 endChannelApply 配对，通常放在已有的 try/finally 里）。
 *
 * 与 withChannelApply 并存是有意为之：既有代码里 27 处采纳点已经写成
 * `flag = true; try { … } finally { flag = false; }`，用 begin/end 替换
 * 是逐字等价的最小改动（把「单布尔」换成「按通道计数」而不动控制流），
 * 新代码则直接用 withChannelApply。
 */
export function beginChannelApply(channel: SyncChannel): void {
  channelDepth.set(channel, (channelDepth.get(channel) ?? 0) + 1);
}

/** 退出通道采纳区段（下界 0，防误配对后该通道永久静默）。 */
export function endChannelApply(channel: SyncChannel): void {
  const next = (channelDepth.get(channel) ?? 1) - 1;
  if (next <= 0) channelDepth.delete(channel);
  else channelDepth.set(channel, next);
}

/** 测试专用：清空两个作用域（生产代码不得调用）。 */
export function resetSyncGateForTests(): void {
  depth = 0;
  channelDepth.clear();
}
