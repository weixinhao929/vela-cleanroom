/**
 * 入口型迷你卡（剪贴板 / 亮度 / 课程表 / 邮箱 / 蓝牙）与兜底卡片：
 * 这些类型的完整组件还没有可读的轻量数据源，按纪律只给「图标 + 名称 + 用途」，
 * 不摆假数字。
 */
import { Bluetooth, CalendarDays, Clipboard, Inbox, LayoutGrid, SunDim } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useT } from "../../../../i18n-lite";
import type { WidgetMeta } from "../../../registry";
import { Stat } from "./shared";

export function ClipboardView() {
  const tr = useT();
  return <Stat icon={Clipboard} hero={tr("剪贴板")} sub={tr("历史回看")} compact />;
}

export function BrightnessView() {
  const tr = useT();
  return <Stat icon={SunDim} hero={tr("亮度")} sub={tr("逐屏调节")} compact />;
}

export function TimetableView() {
  const tr = useT();
  return <Stat icon={CalendarDays} hero={tr("课程表")} sub={tr("周视图课表")} compact />;
}

export function EmailView() {
  const tr = useT();
  return <Stat icon={Inbox} hero={tr("收件箱")} sub={tr("多账号聚合")} compact />;
}

export function BluetoothView() {
  const tr = useT();
  return <Stat icon={Bluetooth} hero={tr("蓝牙")} sub={tr("设备状态")} compact />;
}

function EntryView({ icon, name, desc }: { icon: LucideIcon; name: string; desc: string }) {
  return <Stat icon={icon} hero={name} sub={desc} compact tone="muted" />;
}

/** 兜底（登记缺失 / 未来新类型）：图标 + 名称 + 摘要，仍是一张完整卡片。 */
export function ShelfMiniFallback({ meta, instanceId }: { meta: WidgetMeta; instanceId: string }) {
  const tr = useT();
  const summary = meta.miniSummary?.(instanceId) ?? "";
  return <EntryView icon={meta.icon ?? LayoutGrid} name={tr(meta.name)} desc={summary || tr(meta.desc)} />;
}
