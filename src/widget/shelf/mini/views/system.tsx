/**
 * CPU / 内存 / 磁盘与硬件、系统栏三张读数卡。
 * 读数与空值语义来自 `widgets/surface/system`（§1.9）；网速文案用 lib/network 的共享格式化。
 */
import { Activity, Cpu, Gauge, HardDrive, Monitor } from "lucide-react";
import { useT } from "../../../../i18n-lite";
import { formatRateStyled } from "../../../../lib/network";
import { useWidgetConfigValues } from "../../../widget-config";
import { useHardwareSurface, useSysbarSurface, useSystemSurface } from "../../../widgets/surface/system";
import { Bar, Stat } from "./shared";

export function SystemView() {
  const tr = useT();
  const { cpu, mem, diskMount, diskFreeGb } = useSystemSurface(3);
  return (
    <Stat
      icon={Cpu}
      hero={cpu === null ? "–" : `${cpu}%`}
      sub={mem === null ? tr("系统") : `${tr("内存")} ${mem}%`}
      detail={diskMount && diskFreeGb !== null ? `${tr("磁盘 · {m}", { m: diskMount })} ${diskFreeGb}G` : undefined}
      footer={<Bar value={(cpu ?? 0) / 100} />}
    />
  );
}

export function HardwareView() {
  const tr = useT();
  const { cpu, gpu, gpuMemUsedGb, gpuMemTotalGb } = useHardwareSurface(3);
  return (
    <Stat
      icon={Gauge}
      hero={cpu === null ? "–" : `${cpu}%`}
      sub={gpu === null ? tr("硬件") : `GPU ${gpu}%`}
      detail={
        gpuMemUsedGb !== null && gpuMemTotalGb > 0
          ? tr("显存 {a}/{b}G", { a: gpuMemUsedGb.toFixed(1), b: String(Math.round(gpuMemTotalGb)) })
          : undefined
      }
      footer={<Bar value={(cpu ?? 0) / 100} tone="success" />}
    />
  );
}

export function SysbarView({ instanceId }: { instanceId: string }) {
  const { config } = useWidgetConfigValues(instanceId, "sysbar");
  /* 网卡口径跟卡片的 networkMode（默认 first，与 SystemMini 一致）。 */
  const { cpu, mem, netRx, diskPercent } = useSysbarSurface(config.networkMode, 1);
  return (
    <div className="shelf-mini is-wide is-split">
      <span className="shelf-mini-cell">
        <span className="shelf-mini-cell-label">
          <Cpu size={11} aria-hidden="true" />
          CPU
        </span>
        <b>{cpu === null ? "–" : `${cpu}%`}</b>
      </span>
      <span className="shelf-mini-cell">
        <span className="shelf-mini-cell-label">
          <Monitor size={11} aria-hidden="true" />
          MEM
        </span>
        <b>{mem === null ? "–" : `${mem}%`}</b>
      </span>
      <span className="shelf-mini-cell">
        <span className="shelf-mini-cell-label">
          <Activity size={11} aria-hidden="true" />
          NET
        </span>
        <b>{netRx === null ? "–" : formatRateStyled(netRx, { compact: true })}</b>
      </span>
      <span className="shelf-mini-cell">
        <span className="shelf-mini-cell-label">
          <HardDrive size={11} aria-hidden="true" />
          DISK
        </span>
        <b>{diskPercent === null ? "–" : `${diskPercent}%`}</b>
      </span>
    </div>
  );
}
