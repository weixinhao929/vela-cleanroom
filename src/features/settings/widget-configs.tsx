/**
 * 小组件配置表单注册与路由：把各 config 模块的编辑组件按 widget type
 * 组织起来，供 SettingsView 按 `widget-config-<instanceId>` 页面渲染。
 */

import { useEffect, useMemo, useState, type ComponentType } from "react";
import { Trash2 } from "lucide-react";
import { getWidgetMeta } from "../../widget/registry";
import { useWidgetUIStore, useWidgetStore } from "../../widget/widget-store";
import { widgetConfigKey } from "../../lib/storage-keys";
import { SettingRow } from "../../components/ui/settings-row";
import {
  loadWidgetConfig as loadSharedWidgetConfig,
  saveWidgetConfig as saveSharedWidgetConfig,
  CHANGE_EVENT,
  type WidgetConfig
} from "../../widget/widget-config";
import { sanitizeWidgetConfig, type WidgetConfigOf, type WidgetSpecType } from "../../widget/config-schemas";
import { useT } from "../../i18n-lite";
import { confirmDialog } from "../../components/PromptDialog";
import { widgetDisplayName } from "../../widget/display-name";
import { promptRenameInstance } from "../../widget/rename";
import { type Page, SettingToggleRow, SectionTitle } from "./shared";
import { M3Slider as Slider } from "../../components/ui/M3Slider";
import { ClockConfig, WeatherConfig, SystemMonitorConfig, HardwareConfig } from "./configs/ambient";
import { CalendarConfig, PomodoroWidgetConfig, TodoConfig, DeadlinesConfig } from "./configs/planner";
import { NotificationCenterConfig } from "./configs/notification-center";
import {
  NotesConfig,
  BookmarksConfig,
  FilesConfig,
  RecycleConfig,
  HabitConfig,
  TodayOverviewConfig,
  CountdownConfig
} from "./configs/notes";
import { EmailConfig, BluetoothConfig, ClipboardConfig } from "./configs/connect";
import {
  MusicConfig,
  NowPlayingConfig,
  GalleryConfig,
  SketchConfig,
  ColorPickerConfig,
  PinConfig
} from "./configs/media";
import { SysbarConfig } from "./configs/system";
import { AnalyticsConfig, CalculatorConfig, StopwatchConfig, UnitConverterConfig } from "./configs/tools";
import { ShortcutsConfig } from "./configs/shortcuts";
import { TimetableConfig } from "./configs/planner";

/** 实例通用行为行（透明度 / 鼠标穿透）：画布实例设置页与灵动岛
    磁贴设置页（绑定实例时）共用，直接改 store 实例字段。 */
export function InstanceBehaviorRows({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const inst = useWidgetStore((s) => s.instances.find((i) => i.id === instanceId));

  /* 透明度拖动会话：onChange 只写瞬态预览（桌面画布不重渲），松手/键盘步进
     一次性写回 instances；受控 value 读预览避免拖动中回跳。 */
  const previewOpacity = useWidgetUIStore((s) =>
    s.opacityPreview && s.opacityPreview.id === instanceId ? s.opacityPreview.value : null
  );
  /* T-9（第三轮审查修复）：设置页同款透明度滑条此前只有 onCommitEnd 提交、
     无卸载兜底——拖动中导航离开本页（组件卸载、WakeSlider 的 pointer
     capture 静默丢失）时预览残留 store、桌面停在预览值但从未落盘。卸载时
     按预览值落盘（与弹层 N-19 同语义：等效完成提交，保留用户意图），只碰
     本行管辖的 id。 */
  useEffect(
    () => () => {
      const st = useWidgetStore.getState();
      const pv = useWidgetUIStore.getState().opacityPreview;
      if (pv && pv.id === instanceId) {
        st.setOpacityPreview(null);
        st.updateWidget(instanceId, { opacity: pv.value });
      }
    },
    [instanceId]
  );
  if (!inst) return null;
  return (
    <>
      {/* 通用：显示名（R2：独立卡此前无重命名入口——只有编组成员能改）。
          按钮文案即当前自定义名，留空回落「重命名」；弹窗留空恢复默认名。 */}
      <SettingRow title={tr("名称")} desc={tr("自定义名称用于卡片标题与编组标签；留空恢复默认")}>
        <button className="tm-btn-secondary" onClick={() => void promptRenameInstance(instanceId, tr)} data-interactive>
          {inst.label?.trim() || tr("重命名")}
        </button>
      </SettingRow>
      {/* 通用：独立透明度 */}
      <SettingRow title={tr("透明度")} desc={tr("此小组件的独立透明度（按总透明度比例叠加）")}>
        <Slider
          label="透明度"
          value={Math.round((previewOpacity ?? inst.opacity ?? 1) * 100)}
          min={0}
          max={100}
          step={1}
          suffix="%"
          onChange={(v) => {
            useWidgetStore.getState().setOpacityPreview({ id: instanceId, value: v / 100 });
          }}
          onCommitEnd={() => {
            const st = useWidgetStore.getState();
            const pv = useWidgetUIStore.getState().opacityPreview;
            st.setOpacityPreview(null);
            if (pv && pv.id === instanceId) st.updateWidget(instanceId, { opacity: pv.value });
          }}
        />
      </SettingRow>
      <SettingToggleRow
        title={tr("悬浮最上方")}
        desc={tr("仅此小组件显示在其他应用上方；编组随当前成员，编辑时回到统一画布")}
        on={inst.alwaysOnTop === true}
        onChange={(v) => useWidgetStore.getState().updateWidget(instanceId, { alwaysOnTop: v })}
      />
      <SettingToggleRow
        title={tr("鼠标靠近时隐藏")}
        desc={tr("进入此小组件区域时隐藏并穿透，移开恢复；编辑和拖动期间暂停")}
        on={inst.hideOnHover === true}
        onChange={(v) => useWidgetStore.getState().updateWidget(instanceId, { hideOnHover: v })}
      />
      {/* 通用：鼠标穿透 */}
      <SettingToggleRow
        title={tr("鼠标穿透")}
        desc={tr("开启后点击直接穿透到桌面，此小组件不再响应鼠标")}
        on={inst.clickThrough === true}
        onChange={(v) => useWidgetStore.getState().updateWidget(instanceId, { clickThrough: v })}
      />
    </>
  );
}

/** 小组件配置的共享存储键（与 `widget/widget-config.ts` 同源，storage 事件只能按字面键过滤）。
 *  F7-03：设置页补 `storage` 兜底通道时用。 */
const widgetConfigStorageKey = widgetConfigKey;

/** 数组条目的身份键（用于「保留远端新增」的合并）。对象优先取 id/path/key/url，
 *  标量按值比较；无可用身份字段的对象退化为 JSON 全等。 */
function arrayItemKey(item: unknown): string {
  if (item && typeof item === "object") {
    const o = item as Record<string, unknown>;
    const id = o.id ?? o.path ?? o.key ?? o.url;
    if (typeof id === "string") return `#${id}`;
    return `j${JSON.stringify(item)}`;
  }
  return `s${String(item)}`;
}

/**
 * F7-03：数组字段合并而非整表覆盖。
 *
 * 本页的数组控件（快捷方式 chips / 内置位置 / 分区芯片 …）都以 props 里的
 * 数组算新数组。一旦跨窗的 `state:layout` 投影丢过包，props 就落后于
 * 权威存储，随手点一个数组控件就会按旧数组整表写回，把对端刚加进去的条目
 * 抹掉。这里在写前把「现读基底里有、本页却没见过」的条目（= 外部新增）补进
 * 本次差量：本页意图（勾选/取消）保持不变，外部新增也不丢。
 *
 * 与基底同步的常规路径上 `missing` 恒为空，结果与直接整包一致（零行为漂移）；
 * 嵌套在对象里的数组（如 autoOrganize.extensions）不在本函数覆盖范围，按原有
 * 对象整包写回。
 */
function withRemoteArrayItems(
  base: WidgetConfig,
  local: WidgetConfig,
  patch: Partial<WidgetConfig>
): Partial<WidgetConfig> {
  const out: Partial<WidgetConfig> = { ...patch };
  for (const [key, value] of Object.entries(patch)) {
    if (!Array.isArray(value)) continue;
    const baseArr = base[key];
    const localArr = local[key];
    if (!Array.isArray(baseArr) || !Array.isArray(localArr)) continue;
    const inPatch = new Set(value.map(arrayItemKey));
    const inLocal = new Set(localArr.map(arrayItemKey));
    const remoteOnly = baseArr.filter((it) => {
      const id = arrayItemKey(it);
      return !inPatch.has(id) && !inLocal.has(id);
    });
    if (remoteOnly.length > 0) out[key] = [...value, ...remoteOnly];
  }
  return out;
}

export function WidgetConfigPage({ instanceId, onNavigate }: { instanceId: string; onNavigate: (p: Page) => void }) {
  const tr = useT();
  const instances = useWidgetStore((s) => s.instances);
  const inst = instances.find((i) => i.id === instanceId);
  const removeWidget = useWidgetStore((s) => s.removeWidget);
  // 用共享 schema 洗掉损坏字段、补全缺失默认值，保证设置页读到的配置合法。
  const [config, setConfig] = useState<WidgetConfig>(() =>
    inst ? sanitizeWidgetConfig(inst.type, loadSharedWidgetConfig(instanceId)) : {}
  );

  const update = (patch: Partial<WidgetConfig>) => {
    // 写前现读权威配置做基底：本页的异步操作（文件对话框等）回来后，渲染
    // 闭包里的 config 可能已落后于桌面端的并发改动，拿旧闭包当基底会把它
    // 们静默覆盖丢失——CHANGE_EVENT 重读只救得了下一次渲染，救不了仍在
    // 进行中的旧闭包。保存前过 schema，保证落盘数据与定义一致。
    const type = useWidgetStore.getState().instances.find((i) => i.id === instanceId)?.type ?? "";
    const base = sanitizeWidgetConfig(type, loadSharedWidgetConfig(instanceId));
    // F7-03：数组字段按「基底 ∪ 差量」合并，避免按陈旧 props 整表覆盖外部新增。
    const merged = withRemoteArrayItems(base, config, patch);
    const next = sanitizeWidgetConfig(type, { ...base, ...merged });
    setConfig(next);
    saveSharedWidgetConfig(instanceId, next);
  };

  // 桌面端（如时钟内置弹窗、课表导入）改了配置后，已打开的设置页要重读；
  // 否则下次 update() 以旧 state 为基底，会把桌面端的改动静默覆盖回去。
  useEffect(() => {
    const reload = () => {
      const type = useWidgetStore.getState().instances.find((i) => i.id === instanceId)?.type;
      if (type) setConfig(sanitizeWidgetConfig(type, loadSharedWidgetConfig(instanceId)));
    };
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<string>).detail === instanceId) reload();
    };
    window.addEventListener(CHANGE_EVENT, onChanged);
    return () => window.removeEventListener(CHANGE_EVENT, onChanged);
  }, [instanceId]);
  /* 第三通道（F7-03）：storage 兜底重读。跨窗同步此前只有一条 emit 通道
     （现为 `state:layout`，失败只 console.error），一旦丢包，本页会一直停在旧值，
     用户随后点任一数组控件就按旧数组整表覆盖。小组件侧
     （`widget/widget-config.ts` 的 useWidgetConfig）早已加了 storage 兜底，
     设置页没有——这里对齐同一口径：只对本实例的 key 生效（别的实例的写不
     触发本页重读），本窗口自己的写不触发 storage（规范如此），与 CHANGE_EVENT
     无重叠。 */
  useEffect(() => {
    const key = widgetConfigStorageKey(instanceId);
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== key) return;
      const type = useWidgetStore.getState().instances.find((i) => i.id === instanceId)?.type;
      if (type) setConfig(sanitizeWidgetConfig(type, loadSharedWidgetConfig(instanceId)));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [instanceId]);

  // 当小组件被删除（取消选中）时，配置区自动收起：绑定它的灵动岛磁贴仍在时
  // 回到该磁贴的配置页（岛磁贴要像正常视图一样可配置，而不是弹出视图小组件
  // 列表）；没有磁贴引用才回小组件列表页。
  useEffect(() => {
    if (inst) return;
    const tile = useWidgetStore.getState().dock.tiles.find((t) => t.instanceId === instanceId);
    onNavigate(tile ? `dock-tile-${tile.id}` : "widgets");
  }, [inst, instanceId, onNavigate]);

  if (!inst) {
    return null;
  }

  const meta = getWidgetMeta(inst.type);
  if (!meta) return null;

  return (
    <section className="tm-section">
      <SectionTitle>
        {/* R1：标题走 widgetDisplayName——重命名后配置页不再显示旧类型名。 */}
        {widgetDisplayName(inst.type, inst.id, instances, tr)} · {tr("配置")}
      </SectionTitle>
      <div className="tm-config-grid">
        <InstanceBehaviorRows instanceId={instanceId} />
        <WidgetTypeConfigFields type={inst.type} instanceId={instanceId} config={config} update={update} />
      </div>
      <div className="tm-config-danger">
        <button
          className="tm-btn-danger"
          onClick={async () => {
            if (
              await confirmDialog({
                title: tr("删除小组件"),
                message: tr("确定删除此小组件？"),
                confirmLabel: tr("删除"),
                danger: true
              })
            )
              removeWidget(instanceId);
          }}
        >
          <Trash2 size={14} /> {tr("删除此小组件")}
        </button>
      </div>
    </section>
  );
}

/* ---- 各小组件类型配置字段的统一分派：实例配置页与杂项面板的组件设置页共用。
   instanceId 供 notes / gallery 等需要按实例读写独立数据的配置组件使用
   （杂项面板条目传 `<tileId>:<itemId>`，与画布渲染的取数键一致）。

   **注册表而非 `&&` 并列链**（R5）：历史缺陷「秒表整类在设置页空白」就是手写
   分派表的产物——schema、渲染组件、齿轮弹层三处都有，唯独这张表漏了一行，
   编译与测试全绿。改成 Record 后，新增类型只有「登记 / 不登记」两种状态，
   不存在「写了半行」；`settings-coverage.test.tsx` 再对每个有 schema 的注册
   类型渲染一次空配置兜底（漏登记即红）。 ---- */

/** 各类型配置组件的统一入参。`config` 按类型收窄（M4 单源）：新组件应声明
 *  `WidgetConfigOf<"xxx">`，存量组件仍收 `WidgetConfig`（超集，参数逆变天然
 *  可赋值），逐批迁移即可，无需在调用点写 `as`。 */
export type WidgetConfigFieldProps<T extends WidgetSpecType = WidgetSpecType> = {
  config: WidgetConfigOf<T>;
  update: (p: Partial<WidgetConfig>) => void;
  instanceId: string;
};

/** §2.4：注册表按类型收窄（`{ [K in WidgetSpecType]?: ComponentType<Props<K>> }`）。
 *  组件声明更宽（`WidgetConfig`）时仍可赋值（函数参数逆变）。 */
const CONFIG_FIELDS: { [K in WidgetSpecType]?: ComponentType<WidgetConfigFieldProps<K>> } = {
  clock: ClockConfig,
  weather: WeatherConfig,
  system: SystemMonitorConfig,
  hardware: HardwareConfig,
  calendar: CalendarConfig,
  pomodoro: PomodoroWidgetConfig,
  todo: TodoConfig,
  deadlines: DeadlinesConfig,
  notes: NotesConfig,
  bookmarks: BookmarksConfig,
  files: FilesConfig,
  habit: HabitConfig,
  countdown: CountdownConfig,
  email: EmailConfig,
  bluetooth: BluetoothConfig,
  music: MusicConfig,
  nowplaying: NowPlayingConfig,
  calculator: CalculatorConfig,
  unitconverter: UnitConverterConfig,
  gallery: GalleryConfig,
  /* F7-08：贴图（钉图）此前只有 src 字段、没有任何配置入口——图片失效后只能
     删卡重钉。schema 已补 pin（config-schemas.ts），本表单可重新选图。 */
  pin: PinConfig,
  sysbar: SysbarConfig,
  shortcuts: ShortcutsConfig,
  recycle: RecycleConfig,
  sketch: SketchConfig,
  analytics: AnalyticsConfig,
  colorpicker: ColorPickerConfig,
  stopwatch: StopwatchConfig,
  timetable: TimetableConfig,
  todayoverview: TodayOverviewConfig,
  clipboard: ClipboardConfig,
  notifications: NotificationCenterConfig
};

/** 已登记配置组件的类型（供测试与工具核对，避免新增类型时漏登记）。 */
export const CONFIGURED_WIDGET_TYPES = Object.keys(CONFIG_FIELDS);

export function WidgetTypeConfigFields({
  type,
  instanceId,
  config,
  update
}: {
  type: string;
  instanceId: string;
  config: WidgetConfig;
  update: (p: Partial<WidgetConfig>) => void;
}) {
  /* 注册表边界唯一一次 cast：`type` 是运行期字符串，映射表按类型收窄后
     各条目参数是交集，统一按最宽签名调用。 */
  const Fields = CONFIG_FIELDS[type as WidgetSpecType] as ComponentType<WidgetConfigFieldProps> | undefined;
  /* §2.4：注册组件已按 `WidgetConfigOf<T>`（字段 required）收窄、不再各写兜底，
     因此分发前必须补齐默认值——否则旧存储里缺键的配置会让控件读到 undefined。 */
  const clean = useMemo(() => sanitizeWidgetConfig(type, config), [type, config]);
  // 未登记的类型（含已下线类型）不渲染任何设置行：与旧 `&&` 链的空 fragment 等价。
  if (!Fields) return null;
  return <Fields config={clean} update={update} instanceId={instanceId} />;
}
