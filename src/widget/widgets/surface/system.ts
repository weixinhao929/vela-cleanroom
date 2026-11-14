/**
 * 系统监控 surface model（§1.9）：CPU / 内存 / 磁盘 / GPU / 网速的唯一读数口径。
 *
 * 侧栏迷你卡（`SystemView` / `HardwareView` / `SysbarView`）与画布卡片此前各自
 * 从 `useSystemBroadcast` 帧里取字段、各自判断「有没有数据」。这里只做取值与
 * 空值语义（null = 无数据，UI 渲 `–`，不伪造数字）；画面布局与色阶留在各面。
 */
import { useSystemBroadcast, selectNetworkRows, type NetworkMode } from "../../../lib/system-stats";

type SystemReading = {
  cpu: number | null;
  mem: number | null;
  /** 第一块磁盘的挂载点名与占用百分比（无磁盘时为空）。 */
  diskMount: string;
  diskPercent: number | null;
  /** 第一块磁盘剩余容量（GB，取整）。 */
  diskFreeGb: number | null;
};

function roundOrNull(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
}

/** CPU / 内存 / 磁盘读数。 */
export function useSystemSurface(intervalSec = 3): SystemReading {
  const frame = useSystemBroadcast(intervalSec);
  const disk = frame?.disks?.[0];
  return {
    cpu: frame ? roundOrNull(frame.stats.cpu_usage) : null,
    mem: frame ? roundOrNull(frame.stats.mem_percent) : null,
    diskMount: disk?.mount ?? "",
    diskPercent: disk ? roundOrNull(disk.percent) : null,
    diskFreeGb: disk ? Math.max(0, Math.round(disk.total_gb - disk.used_gb)) : null
  };
}

type HardwareReading = {
  cpu: number | null;
  gpu: number | null;
  gpuMemUsedGb: number | null;
  gpuMemTotalGb: number;
};

/** CPU / GPU 占用与显存读数（GPU 不存在的机器上 gpu 为 null）。 */
export function useHardwareSurface(intervalSec = 3): HardwareReading {
  const frame = useSystemBroadcast(intervalSec);
  const present = !!frame?.stats.gpu_present;
  return {
    cpu: frame ? roundOrNull(frame.stats.cpu_usage) : null,
    gpu: present ? roundOrNull(frame.stats.gpu_usage) : null,
    gpuMemUsedGb: present ? (frame?.stats.gpu_mem_used_gb ?? null) : null,
    gpuMemTotalGb: present ? (frame?.stats.gpu_mem_total_gb ?? 0) : 0
  };
}

type SysbarReading = {
  cpu: number | null;
  mem: number | null;
  /** 按网卡模式求和的接收速率（bps）；无帧为 null。 */
  netRx: number | null;
  diskPercent: number | null;
};

/** 系统栏四格读数（网卡口径跟配置的 networkMode，默认 first）。 */
export function useSysbarSurface(networkMode: unknown, intervalSec = 1): SysbarReading {
  const frame = useSystemBroadcast(intervalSec);
  const mode: NetworkMode = networkMode === "all" || networkMode === "aggregate" ? networkMode : "first";
  const disk = frame?.disks?.[0];
  return {
    cpu: frame ? roundOrNull(frame.stats.cpu_usage) : null,
    mem: frame ? roundOrNull(frame.stats.mem_percent) : null,
    netRx: frame ? selectNetworkRows(frame.networks, mode).reduce((sum, n) => sum + (n.rx ?? 0), 0) : null,
    diskPercent: disk ? roundOrNull(disk.percent) : null
  };
}
