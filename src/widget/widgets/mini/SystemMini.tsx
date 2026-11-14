/**
 * 系统监控迷你磁贴（ISLAND-MINI）：CPU / 内存 / 网络三行 3px 细条。
 * 数据只读 lib/system-stats 的 useSystemBroadcast（Rust 侧 sys:stats 订阅制
 * 广播，无自建轮询）。订阅者子组件 LiveRows 仅在 active 时挂载——接管期间
 * （active=false）卸载即退订，磁贴层重新可见再订阅；磁贴移出岛同样退订。
 * 细条走 transform: scaleX（合成器友好），不动 width。
 *
 * W-145 新增网络行：速率类指标没有固定满量程，细条按「近 HISTORY_LEN 帧
 * 峰值」归一（与 sparkline 同口径），数值显示 ↓ 下载速率。
 */
import { useEffect, useRef } from "react";
import {
  netHistMax,
  selectNetworkRows,
  useNetRate,
  useSystemBroadcast,
  type NetworkMode,
  type SystemBroadcast
} from "../../../lib/system-stats";
import type { MiniComponentProps } from "../../registry";
import { useWidgetConfigValues } from "../../widget-config";

const valid = (v: number | undefined): v is number => v != null && Number.isFinite(v);

/** 网络细条归一窗口：迷你磁贴场景 20 帧 ≈ 1 分钟足够。 */
const NET_WINDOW = 20;

/** 行级配置：越线告警阈值与告警总开关（config.alertThreshold / thresholdAlert，
 *  与完整卡片同源）。 */
type RowOpts = { threshold: number; thresholdAlert: boolean };

function Row({ label, value, threshold, thresholdAlert }: { label: string; value: number | undefined } & RowOpts) {
  const ratio = valid(value) ? Math.max(0, Math.min(1, value / 100)) : 0;
  const alert = thresholdAlert && valid(value) && value >= threshold;
  return (
    <span className={`dock-mini-sys-row${alert ? " is-alert" : ""}`}>
      <span className="dock-mini-sys-label">{label}</span>
      <span className="dock-mini-bar" aria-hidden="true">
        <i style={{ transform: `scaleX(${ratio})` }} />
      </span>
      <span className="dock-mini-sys-pct">{valid(value) ? `${Math.round(value)}%` : "–"}</span>
    </span>
  );
}

function NetRow({ frame, mode }: { frame: SystemBroadcast | null; mode: NetworkMode }) {
  const { fmt } = useNetRate();
  const hist = useRef<number[]>([]);
  const rx = frame ? (selectNetworkRows(frame.networks, mode)[0]?.rx ?? 0) : 0;
  // 历史按「帧」追加而非按「值」：速率恒为 0 的空闲期（值不变）effect 不再
  // 触发，历史停更会让峰值归一锚在旧峰上。一帧一样本与 sysbar/system 同款。
  useEffect(() => {
    if (!frame) return;
    hist.current = [...hist.current, rx].slice(-NET_WINDOW);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rx 是 frame 的派生值，按帧追加是有意为之
  }, [frame]);
  const peak = netHistMax(hist.current.length ? hist.current : [0]);
  const ratio = frame ? Math.max(0, Math.min(1, rx / peak)) : 0;
  return (
    <span className="dock-mini-sys-row">
      <span className="dock-mini-sys-label">NET</span>
      <span className="dock-mini-bar" aria-hidden="true">
        <i style={{ transform: `scaleX(${ratio})` }} />
      </span>
      <span className="dock-mini-sys-text">{frame ? `↓${fmt(rx)}` : "–"}</span>
    </span>
  );
}

function Rows({
  frame,
  mode,
  threshold,
  thresholdAlert
}: { frame: SystemBroadcast | null; mode: NetworkMode } & RowOpts) {
  return (
    <>
      <Row label="CPU" value={frame?.stats.cpu_usage} threshold={threshold} thresholdAlert={thresholdAlert} />
      <Row label="MEM" value={frame?.stats.mem_percent} threshold={threshold} thresholdAlert={thresholdAlert} />
      <NetRow frame={frame} mode={mode} />
    </>
  );
}

function LiveRows({ mode, threshold, thresholdAlert, interval }: { mode: NetworkMode; interval: number } & RowOpts) {
  return (
    <Rows frame={useSystemBroadcast(interval)} mode={mode} threshold={threshold} thresholdAlert={thresholdAlert} />
  );
}

export function SystemMini({ instanceId, active }: MiniComponentProps) {
  /* 磁贴吃配置（2026-10-17）：网卡口径 / 告警阈值 / 采样间隔三项都与完整卡片同源。
     此前硬编码 aggregate + 无阈值 + 固定 3s，磁贴「配置」里的这三项全被忽略。
     回落默认必须与 schema 同值（systemConfigSchema）：networkMode="first"、
     alertThreshold=80、thresholdAlert=true——否则空配置磁贴（新增磁贴 tile.config
     为空）行为与弹层显示的默认值相反。 */
  const { config } = useWidgetConfigValues(instanceId ?? "", "system");
  /* select 模式在磁贴上按 first 处理（磁贴只显示一块网卡的吞吐，没有选择器）。 */
  const mode: NetworkMode =
    config.networkMode === "all" || config.networkMode === "aggregate" ? config.networkMode : "first";
  const thresholdAlert = config.thresholdAlert;
  const threshold = config.alertThreshold;
  const interval = config.refreshInterval;
  return (
    <span className="dock-mini dock-mini-system">
      {active ? (
        <LiveRows mode={mode} threshold={threshold} thresholdAlert={thresholdAlert} interval={interval} />
      ) : (
        <Rows frame={null} mode={mode} threshold={threshold} thresholdAlert={thresholdAlert} />
      )}
    </span>
  );
}
