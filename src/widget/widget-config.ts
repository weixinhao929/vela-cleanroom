import { useCallback, useEffect, useMemo, useRef, useState } from "react";
/* config-schemas 只以 `import type` 反向引用本文件的 WidgetConfig（编译期擦除），
   故此处运行时导入不构成循环依赖。 */
import { sanitizeWidgetConfig, type WidgetConfigOf } from "./config-schemas";
import { widgetConfigKey as configKey } from "../lib/storage-keys";
import { localStorageWriteWithBackup } from "./store/persist/ls";
import { writeWidgetConfig } from "./store/persist/backend";

/**
 * 小组件独立配置的共享读写层。
 *
 * 所有小组件与设置页共用同一个 key：`focus-desk.widget-config.<instanceId>.v1`。
 * 同窗口内通过 CustomEvent 实时同步；独立设置窗口与桌面层之间经
 * `layout_set_widget_config` 写后端、由 `state:layout` 事件投影（携带完整
 * 配置，接收方直接应用），这样在设置页改动配置后桌面小组件立即生效。
 */

/** 小组件配置：自由键值对，各组件自行约定字段（config-schemas.ts 校验）。 */
export type WidgetConfig = Record<string, unknown>;

/** 配置键名构造（单点：key 族与备份收集都认 storage-keys 的登记）。 */

/**
 * 读取某实例的配置。
 *
 * @param instanceId - 小组件实例 id。
 * @returns 配置对象；缺失/损坏/非纯对象时返回 `{}`（防御原值展开成垃圾键）。
 * @throws 无。
 */
export function loadWidgetConfig(instanceId: string): WidgetConfig {
  try {
    const raw = localStorage.getItem(configKey(instanceId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    // Only accept a plain object; a primitive/array would spread into garbage
    // keys and could crash widget renderers reading config.<field>.
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as WidgetConfig) : {};
  } catch {
    return {};
  }
}

/**
 * 持久化某实例配置并广播变更。落盘（persistMirrored）同步；跨窗 Tauri 事件
 * 150ms 尾随防抖（见文件头「跨窗广播防抖」）；本窗口 CustomEvent 即时。
 *
 * @param instanceId - 小组件实例 id。
 * @param config - 完整配置对象（整体覆写，非增量）。
 * @returns 无。
 */
export function saveWidgetConfig(instanceId: string, config: WidgetConfig) {
  // 本地启动缓存同步写（组件 hook 立即能读到）；权威写走 Rust 命令（内部按
  // 实例合并/去抖，滑条连续调整只保留最后一次）。
  try {
    localStorageWriteWithBackup(configKey(instanceId), JSON.stringify(config));
  } catch {
    // 缓存写失败只影响下次首帧；权威仍在 SQLite。
  }
  writeWidgetConfig(instanceId, config);
  notifyWidgetConfigChanged(instanceId, config);
}

/** 本窗口小组件配置变更事件名（供跨组件订阅其它小组件的配置变化）。 */
export const CHANGE_EVENT = "focus-desk:widget-config-changed";

/** 通知本窗口监听该 instanceId 的小组件重读配置。跨窗口同步不走这里——
 *  emit 已收归防抖 flush（saveWidgetConfig），避免滑条拖动逐帧整包广播。 */
function notifyWidgetConfigChanged(instanceId: string, _config?: WidgetConfig) {
  try {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: instanceId }));
  } catch {
    // ignore
  }
}

/**
 * 读取并订阅某实例配置（hook）。
 * 同窗口经 CHANGE_EVENT 实时更新；跨窗口由 `state:layout` 写缓存 + 派发同一
 * CustomEvent（见 persist/backend），畸形载荷不会进入这里。
 *
 * @param instanceId - 小组件实例 id。
 * @returns `{ config, update }`：当前配置与增量合并函数
 *          （update(patch) 合并后自动持久化 + 广播）。
 *
 * @example
 * ```tsx
 * const { config, update } = useWidgetConfig(instanceId);
 * <Toggle checked={config.showTags !== false} onChange={(v) => update({ showTags: v })} />
 * ```
 */
function useWidgetConfig(instanceId: string) {
  const [config, setConfig] = useState<WidgetConfig>(() => loadWidgetConfig(instanceId));
  // 最新值镜像：update 据此算 next，既保持 update 引用稳定（仅随 instanceId 变），
  // 又不必把副作用塞进 setState updater。
  const configRef = useRef(config);
  configRef.current = config;

  useEffect(() => {
    const onChanged = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === instanceId) {
        setConfig(loadWidgetConfig(instanceId));
      }
    };
    window.addEventListener(CHANGE_EVENT, onChanged);
    return () => window.removeEventListener(CHANGE_EVENT, onChanged);
  }, [instanceId]);

  /* 第二通道（2026-10-17）：设置窗写配置后，桌面层靠 Tauri 事件同步；事件
     一旦丢失/被拒，卡片会一直停在旧值，用户看到的就是「设置改了不生效」。
     localStorage 是同一 WebView 配置目录下的共享存储，写入会在**其它窗口**
     触发 storage 事件——用它做兜底重读（仅本 key 命中时才读，代价可忽略）。
     本窗口自己的写不会触发 storage（规范如此），所以与 CHANGE_EVENT 无重叠。 */
  useEffect(() => {
    const key = configKey(instanceId);
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === key) setConfig(loadWidgetConfig(instanceId));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [instanceId]);

  const update = useCallback(
    (patch: Partial<WidgetConfig>) => {
      // updater 必须纯函数：saveWidgetConfig（localStorage 写 + 后端写命令）
      // 放进 updater 会在 StrictMode 下双跑（CHANGE_EVENT 双派发、后端重复写）。
      // 改为从镜像 ref 取最新值、先 set 再落盘。
      const next = { ...configRef.current, ...patch };
      configRef.current = next;
      setConfig(next);
      saveWidgetConfig(instanceId, next);
    },
    [instanceId]
  );

  return { config, update };
}

/** `useWidgetConfigValues` 的返回值：schema 清洗后的配置 + 原样配置 + 增量更新。 */
type WidgetConfigValues<C = WidgetConfig> = {
  /** sanitizeWidgetConfig(type, raw) 清洗后的值：缺失字段已补默认、非法值已回退。 */
  config: C;
  /** 原样配置（保留 schema 未覆盖的前向兼容键）。 */
  raw: WidgetConfig;
  /** 合并补丁 → 持久化 + 跨窗广播（写入的仍是完整 raw）。 */
  update: (patch: Partial<WidgetConfig>) => void;
};

/**
 * 类型化的配置读取（P2-5）：清洗后的配置是组件读默认值的唯一来源，
 * 组件不再写 `config.x !== false` / `typeof config.x` 这类临时回退——
 * 默认值只存在于 config-schemas.ts，设置页与桌面卡片因此不会漂移。
 *
 * @param instanceId - 小组件实例 id。
 * @param type - 小组件类型（决定用哪个 schema 清洗）。
 * @returns `{ config, raw, update }`；`config` 仅在 `raw` 变化时重算。
 *
 * @example
 * ```tsx
 * const { config, update } = useWidgetConfigValues(instanceId, "clock");
 * <Toggle checked={config.showSeconds} onChange={(v) => update({ showSeconds: v })} />
 * ```
 */
export function useWidgetConfigValues<T extends string>(
  instanceId: string,
  type: T
): WidgetConfigValues<WidgetConfigOf<T>> {
  const { config: raw, update } = useWidgetConfig(instanceId);
  // 清洗只在 raw/type 变化时跑一次：滑条拖动等高频重渲不重复 parse。
  const config = useMemo(() => sanitizeWidgetConfig(type, raw) as WidgetConfigOf<T>, [type, raw]);
  return { config, raw, update };
}
