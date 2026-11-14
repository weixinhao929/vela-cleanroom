/**/
import { Hourglass } from "lucide-react";
import { useT } from "../../../i18n-lite";
import type { CountdownItem } from "../calendar-shared";

export function CalendarCountdownBar({ items, onOpen }: { items: CountdownItem[]; onOpen: (dateKey: string) => void }) {
  const tr = useT();
  return (
    <div className="widget-cal-countdowns" aria-label={tr("倒数日")}>
      {items.map((it) => {
        const label =
          it.days === 0
            ? tr("今天")
            : it.days > 0
              ? tr("还有 {n} 天", { n: it.days })
              : tr("已过 {n} 天", { n: -it.days });
        return (
          <button
            key={it.id}
            className={`widget-cal-countdown${it.days === 0 ? " is-today" : ""}${it.days < 0 ? " is-past" : ""}`}
            style={it.color ? { ["--ev-c" as string]: it.color } : undefined}
            onClick={() => onOpen(it.dateKey)}
            title={`${it.text} · ${it.dateKey}`}
            data-interactive
          >
            <Hourglass size={10} aria-hidden="true" />
            <span className="widget-cal-countdown-text">{it.text}</span>
            <strong>{label}</strong>
          </button>
        );
      })}
    </div>
  );
}
