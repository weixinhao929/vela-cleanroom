/**
 * 侧栏迷你卡的共享外壳（§3.17 按 seam 拆分后的公用件）：
 * `Stat` / `Bar` / `Ring` / `Meter` 与分钟数格式化。
 *
 * 这些件只认「一格最多三层」的版式约定，不读任何数据；数据面在
 * `widgets/surface/*`（§1.9），各域视图在 `views/*.tsx`。
 */
/* eslint-disable react-refresh/only-export-components */
import type { LucideIcon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";

type Tone = "accent" | "success" | "warn" | "danger" | "muted";

type StatProps = {
  icon: LucideIcon;
  /** 大字：一格只讲一件事（数字 / 时间 / 温度 / 名称）。 */
  hero: ReactNode;
  /** 一行说明（缺省不占位）。 */
  sub?: ReactNode;
  /** 第三行：再淡一档的真实数据（最近一条 / 平均 / 剩余天数…），不放说明文。 */
  detail?: ReactNode;
  tone?: Tone;
  /** hero 用小一号字（长文本：曲名 / 文件夹名 / 方程式）。 */
  compact?: boolean;
  /** 宽卡（跨两列）。 */
  wide?: boolean;
  footer?: ReactNode;
};

export function Stat({ icon: Icon, hero, sub, detail, tone = "accent", compact, wide, footer }: StatProps) {
  return (
    <div className={`shelf-mini${wide ? " is-wide" : ""}`} data-tone={tone}>
      <span className={`shelf-mini-hero${compact ? " is-compact" : ""}`}>
        <Icon className="shelf-mini-ico" size={13} aria-hidden="true" />
        <span className="shelf-mini-value">{hero}</span>
      </span>
      {sub ? <span className="shelf-mini-sub">{sub}</span> : null}
      {detail ? <span className="shelf-mini-detail">{detail}</span> : null}
      {footer}
    </div>
  );
}

/** 底部进度条（0–1）。用 scaleX 而不是 width：宽度过渡是逐帧重排（门禁禁止）。 */
export function Bar({ value, tone = "accent" }: { value: number; tone?: Tone }) {
  const v = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  return (
    <span className="shelf-mini-bar" data-tone={tone}>
      <i style={{ "--bar-v": v } as CSSProperties} />
    </span>
  );
}

/** 进度环（0–1）。 */
export function Ring({ value, tone = "accent", size = 34 }: { value: number; tone?: Tone; size?: number }) {
  const v = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  const stroke = 3;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <svg
      className="shelf-mini-ring"
      data-tone={tone}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
    >
      <circle className="shelf-mini-ring-track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} />
      <circle
        className="shelf-mini-ring-fill"
        cx={size / 2}
        cy={size / 2}
        r={r}
        strokeWidth={stroke}
        strokeDasharray={c}
        strokeDashoffset={c * (1 - v)}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

/** 进度条 + 右侧数值（媒体进度 / 磁盘占用）：比纯条多一个可读信息点。 */
export function Meter({ value, tone = "accent", label }: { value: number; tone?: Tone; label: ReactNode }) {
  return (
    <span className="shelf-mini-meter">
      <Bar value={value} tone={tone} />
      <b className="shelf-mini-meter-label">{label}</b>
    </span>
  );
}

/** 分钟数的紧凑展示：<60 → `12m`，≥60 → `1h05`。 */
export function fmtMinutes(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h}h${String(rest).padStart(2, "0")}` : `${h}h`;
}
