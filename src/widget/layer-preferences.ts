import type { WidgetInstance } from "./widget-store";

export function isTopWidgetLayer(): boolean {
  return new URLSearchParams(window.location.hash.slice(1)).get("layer") === "top";
}

export function rendersOnLayer(alwaysOnTop: unknown, topLayer: boolean, editing: boolean): boolean {
  return editing ? !topLayer : (alwaysOnTop === true) === topLayer;
}

export function groupAlwaysOnTop(activeId: string, instances: readonly WidgetInstance[]): boolean {
  return instances.find((instance) => instance.id === activeId)?.alwaysOnTop === true;
}
