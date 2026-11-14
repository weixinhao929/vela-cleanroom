/**
 * 日详情的两个浮层：删除确认（底部 sheet，非重复=确认删除；重复=仅此日 /
 * 此日及以后 / 整个系列）与撤销条（5s 内可撤销）。外部点击 / Esc 关闭
 * 由壳组件统一处理。
 */
import { X } from "lucide-react";
import { useT } from "../../../i18n-lite";
import type { CalendarEventsApi, DeleteMenu } from "./use-calendar-events";

export function DeleteSheet({ menu, api }: { menu: DeleteMenu; api: CalendarEventsApi }) {
  const tr = useT();
  const close = () => api.setDeleteMenu(null);
  return (
    <div className="widget-cal-delmenu" role="presentation">
      <div className="widget-cal-delmenu-head">
        <span className="widget-cal-delmenu-label">{menu.repeating ? tr("删除重复事件") : tr("删除事件？")}</span>
        <button className="widget-cal-delmenu-close" onClick={close} aria-label={tr("关闭")} data-interactive>
          <X size={12} />
        </button>
      </div>
      <div className="widget-cal-delmenu-actions">
        {menu.repeating ? (
          <>
            <button onClick={() => api.removeOnce(menu)} data-interactive>
              {tr("仅此日")}
            </button>
            <button onClick={() => api.removeFrom(menu)} data-interactive>
              {tr("此日及以后")}
            </button>
            <button className="danger" onClick={() => api.removeWhole(menu.key, menu.id)} data-interactive>
              {tr("整个系列")}
            </button>
          </>
        ) : (
          <button className="danger" onClick={() => api.removeWhole(menu.key, menu.id)} data-interactive>
            {tr("删除")}
          </button>
        )}
        <button className="ghost" onClick={close} data-interactive>
          {tr("取消")}
        </button>
      </div>
    </div>
  );
}

export function UndoToast({ api }: { api: CalendarEventsApi }) {
  const tr = useT();
  if (!api.undo) return null;
  return (
    <div className="widget-cal-undo" role="status">
      <span>
        {tr("已删除")} · {api.undo.prev.text}
      </span>
      <button onClick={api.undoLast} data-interactive>
        {tr("撤销")}
      </button>
    </div>
  );
}
