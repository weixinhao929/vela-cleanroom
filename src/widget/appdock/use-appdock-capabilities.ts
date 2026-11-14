/**
 * AppDock 能力协商（§2.2）：设置页（AppDockPage）与桌面栏（AppDockShell）
 * 此前各写一遍 `getAppDockCapabilities → setCaps` + 卸载守卫的 effect。
 *
 * 返回 `snapshot` 能力（能否用 Windows 11 的缩略图快照），`reason` 透传后端
 * 的诊断原因；浏览器模式与 IPC 失败一律回落 `{ snapshot: false }`（不伪造）。
 */
import { useEffect, useState } from "react";
import { getAppDockCapabilities, type AppDockCapabilities } from "../../lib/appdock-api";
import { isTauri } from "../../lib/tauri";

type AppDockCaps = Pick<AppDockCapabilities, "snapshot" | "reason">;

export function useAppDockCapabilities(): AppDockCaps {
  const [caps, setCaps] = useState<AppDockCaps>({ snapshot: false });
  useEffect(() => {
    if (!isTauri()) return;
    /* 卸载守卫：设置页/栏是懒加载的，用户可能在 IPC 回来前切走。迟到的
       setState 在覆盖率高负载 / StrictMode 下会升级成 unhandled rejection。 */
    let alive = true;
    void getAppDockCapabilities()
      .then((c) => {
        if (!alive) return;
        if (c && typeof c.snapshot === "boolean") setCaps({ snapshot: c.snapshot, reason: c.reason });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return caps;
}
