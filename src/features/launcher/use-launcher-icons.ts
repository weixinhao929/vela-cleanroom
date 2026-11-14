/**
 * 启动台图标加载：`lib/app-icon` 的薄包装。
 *
 * 取数/缓存/单飞/并发/超时/命令链回退/失败重试全部在共享服务里；这里只保留
 * 启动台特有的「尺寸」参数（`ICON_SIZE × DPR`）。视图仍按 IntersectionObserver
 * 只把进过视口的条目喂给 `request`。
 */
import { useAppIcons, type AppIcons } from "../../lib/app-icon";

type LauncherIcons = AppIcons;

export function useLauncherIcons(px: number): LauncherIcons {
  return useAppIcons({ size: px });
}
