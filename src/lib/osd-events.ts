/**/
import type { TakeoverKind } from "../widget/dock/dock-logic";

type OsdKind = Extract<TakeoverKind, "brightness" | "volume">;
export type OsdPayload = { kind: OsdKind; title: string; sub?: string };

export const OSD_EVENT = "focus-desk:osd";

/** 广播一条 OSD 接管（尽力而为，无监听者时静默丢弃）。 */
export function notifyOsd(kind: OsdKind, title: string, sub?: string): void {
  try {
    window.dispatchEvent(new CustomEvent<OsdPayload>(OSD_EVENT, { detail: { kind, title, sub } }));
  } catch {
    // ignore
  }
}
