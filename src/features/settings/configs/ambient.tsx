/**
 * 环境音/氛围类小组件的设置页配置表单集合（图库、涂鸦、音乐、环境音等）。
 * 每个导出组件对应一种 widget type，经 widget-configs.tsx 统一挂载。
 */
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useT } from "../../../i18n-lite";
import { getNetworkAdapters } from "../../../lib/network-info";
import { isTauri } from "../../../lib/tauri";
import { useSliderDraft } from "../../../lib/use-slider-draft";
import type { NetworkDetail } from "../../../lib/system-stats";
import type { WidgetConfigFieldProps } from "../widget-configs";
import { cityOf } from "../../../widget/clock-timezones";
import { ColorRow, Dropdown, Segmented, SettingRow, SettingToggleRow } from "../shared";
import { M3Slider as Slider } from "../../../components/ui/M3Slider";

/** 时钟可选时区（P3：从 ClockConfig 提为模块常量——每次渲染重建 16 元素
 *  数组，且列表本身是不可变的静态数据）。 */
const TIMEZONES: { id: string; label: string }[] = [
  { id: "auto", label: "本地时区" },
  { id: "Asia/Shanghai", label: "北京 / 上海 (UTC+8)" },
  { id: "Asia/Tokyo", label: "东京 (UTC+9)" },
  { id: "Asia/Seoul", label: "首尔 (UTC+9)" },
  { id: "Asia/Singapore", label: "新加坡 (UTC+8)" },
  { id: "Asia/Dubai", label: "迪拜 (UTC+4)" },
  { id: "Europe/London", label: "伦敦 (UTC+0)" },
  { id: "Europe/Paris", label: "巴黎 / 柏林 (UTC+1)" },
  { id: "Europe/Moscow", label: "莫斯科 (UTC+3)" },
  { id: "America/New_York", label: "纽约 (UTC-5)" },
  { id: "America/Chicago", label: "芝加哥 (UTC-6)" },
  { id: "America/Denver", label: "丹佛 (UTC-7)" },
  { id: "America/Los_Angeles", label: "洛杉矶 (UTC-8)" },
  { id: "America/Sao_Paulo", label: "圣保罗 (UTC-3)" },
  { id: "Australia/Sydney", label: "悉尼 (UTC+10)" },
  { id: "Pacific/Auckland", label: "奥克兰 (UTC+12)" }
];

export function ClockConfig({ config, update }: WidgetConfigFieldProps<"clock">) {
  const tr = useT();
  /* 字号（W-005 fontScale）：此前只有卡片齿轮的就地弹层有这一项，设置页
     没有入口——用户按「设置里调字号」的思路找不到。滑杆走草稿、松手一次
     update（写入链含 zod sanitize + 落盘 + 跨窗广播，逐帧写会触发几十轮）。 */
  const fontScale = useSliderDraft((v) => update({ fontScale: v }));
  /* 世界时钟（W-001 zones）：字段与卡片渲染早就在，但此前只有卡片齿轮弹层
     的 ZonesEditor 能编辑，设置页无入口。这里补一套更轻的「已选城市芯片 +
     常用时区下拉」，与弹层写同一字段（zod 数组，字符串逐项过滤）。 */
  const zones = Array.isArray(config.zones)
    ? (config.zones as unknown[]).filter((z): z is string => typeof z === "string")
    : [];
  const [zonePick, setZonePick] = useState(TIMEZONES[1]?.id ?? "Asia/Tokyo");
  return (
    <>
      <SettingToggleRow
        title="显示秒"
        desc="在时钟上显示秒数"
        on={config.showSeconds !== false}
        onChange={(v) => update({ showSeconds: v })}
      />
      <SettingToggleRow
        title="显示日期"
        desc="在时钟下方显示日期"
        on={config.showDate}
        onChange={(v) => update({ showDate: v })}
      />
      <SettingToggleRow
        title="显示星期"
        desc="在日期前显示星期"
        on={config.showWeekday}
        onChange={(v) => update({ showWeekday: v })}
      />
      <SettingToggleRow
        title="透明（无底板）"
        desc="去掉小组件背景，只显示时钟文字"
        on={config.transparent}
        onChange={(v) => update({ transparent: v })}
      />
      <SettingRow title={tr("时区")} desc={tr("显示的时区（默认跟随系统）")}>
        <Dropdown<string> value={config.timeZone} options={TIMEZONES} onChange={(v) => update({ timeZone: v })} />
      </SettingRow>
      <SettingRow title={tr("显示星期的样式")} desc={tr("缩写（Mon/Tue）或完整（Monday/Tuesday）")}>
        <Segmented
          value={config.weekdayStyle}
          onChange={(v) => update({ weekdayStyle: v })}
          options={[
            { id: "short", label: "缩写" },
            { id: "long", label: "完整" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("时间格式")} desc={tr("12 小时制或 24 小时制")}>
        <Segmented
          value={config.hour12 ? "12h" : "24h"}
          onChange={(v) => update({ hour12: v === "12h" })}
          options={[
            { id: "12h", label: "12h" },
            { id: "24h", label: "24h" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("表盘样式")} desc={tr("数字时间，或带指针的模拟表盘")}>
        <Segmented
          value={config.face}
          onChange={(v) => update({ face: v })}
          options={[
            { id: "digital", label: "数字" },
            { id: "analog", label: "模拟表盘" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("日期格式")} desc={tr("自动（按语言）、中文或 yyyy/MM/dd")}>
        <Segmented
          value={config.dateStyle}
          onChange={(v) => update({ dateStyle: v })}
          options={[
            { id: "auto", label: "自动" },
            { id: "zh", label: "中文" },
            { id: "slash", label: "yyyy/MM/dd" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("样式")} desc={tr("紧凑、标准或宽松布局")}>
        <Segmented
          value={config.style}
          onChange={(v) => update({ style: v })}
          options={[
            { id: "compact", label: "紧凑" },
            { id: "standard", label: "标准" },
            { id: "loose", label: "宽松" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("字体大小")} desc={tr("时间、日期与世界时钟的整体缩放（双击滑条回到 1×）")}>
        <Slider
          label="字体大小"
          value={fontScale.draft ?? config.fontScale}
          min={0.6}
          max={1.6}
          step={0.05}
          suffix="×"
          defaultValue={1}
          onChange={fontScale.slide}
          onCommitEnd={fontScale.commitEnd}
        />
      </SettingRow>
      {/* W-005 续（2026-10-19）：文字颜色此前**只有**卡片齿轮 / 磁贴右键弹层
          有入口，设置页没有——用户在「更多设置」里找不到改色的地方（反馈
          「字体颜色改不了」）。字段本身早就在 schema（clock.color）与
          ClockWidget / ClockMini 的读取链上，这里只补缺失的 UI 入口。 */}
      <SettingRow title="文字颜色" desc="覆盖时钟文字的默认颜色；留空跟随主题">
        <ColorRow color={config.color} onChange={(c) => update({ color: c })} onReset={() => update({ color: "" })} />
      </SettingRow>
      <SettingRow stack title={tr("世界时钟")} desc={tr("选中的城市会并列显示当地时间；不选则只显示本地时钟")}>
        <div className="tm-zone-editor">
          {zones.length > 0 && (
            <div className="tm-zone-chips">
              {zones.map((z) => (
                <button
                  key={z}
                  type="button"
                  className="tm-zone-chip"
                  data-interactive
                  title={tr("移除")}
                  aria-label={`${tr("移除")} ${cityOf(z)}`}
                  onClick={() => update({ zones: zones.filter((x) => x !== z) })}
                >
                  {tr(cityOf(z))}
                  <X size={11} />
                </button>
              ))}
            </div>
          )}
          <div className="tm-zone-add">
            <Dropdown<string>
              value={zonePick}
              options={TIMEZONES.filter((t) => t.id !== "auto")}
              onChange={setZonePick}
            />
            <button
              type="button"
              className="tm-btn-secondary"
              data-interactive
              onClick={() => {
                if (!zones.includes(zonePick)) update({ zones: [...zones, zonePick] });
              }}
            >
              {tr("添加")}
            </button>
          </div>
        </div>
      </SettingRow>
    </>
  );
}

/** 刷新间隔滑条行（天气 / 监控 / 硬件三处同构，§1.7）：草稿提交由调用方持有。 */
function RefreshIntervalRow({
  desc,
  suffix,
  min,
  max,
  step,
  value,
  onChange,
  onCommitEnd
}: {
  desc: string;
  suffix: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (v: number) => void;
  onCommitEnd: () => void;
}) {
  const tr = useT();
  return (
    <SettingRow title={tr("刷新间隔")} desc={desc}>
      <Slider
        label={tr("刷新间隔")}
        value={value}
        min={min}
        max={max}
        step={step}
        suffix={suffix}
        onChange={onChange}
        onCommitEnd={onCommitEnd}
      />
    </SettingRow>
  );
}

export function WeatherConfig({ config, update }: WidgetConfigFieldProps<"weather">) {
  const tr = useT();
  /* P1-1：刷新间隔滑杆走草稿、松手（onCommitEnd）一次 update()。 */
  const refreshInterval = useSliderDraft((v) => update({ refreshInterval: v }));
  return (
    <>
      <SettingRow title={tr("温度单位")} desc={tr("摄氏或华氏")}>
        <Segmented
          value={(config.unit as string) || "celsius"}
          onChange={(v) => update({ unit: v })}
          options={[
            { id: "celsius", label: "°C" },
            { id: "fahrenheit", label: "°F" }
          ]}
        />
      </SettingRow>
      <SettingToggleRow
        title="显示风力和湿度"
        desc="在天气信息中显示风速与湿度"
        on={config.showWindHumidity}
        onChange={(v) => update({ showWindHumidity: v })}
      />
      <SettingToggleRow
        title="显示城市名"
        desc="在温度旁边显示当前城市名"
        on={config.showCity}
        onChange={(v) => update({ showCity: v })}
      />
      <SettingToggleRow
        title="显示未来预报"
        desc="显示未来几天的天气预报"
        on={config.showForecast}
        onChange={(v) => update({ showForecast: v })}
      />
      <SettingToggleRow
        title="显示逐时预报"
        desc="显示当前起 8 小时的温度趋势条"
        on={config.showHourly}
        onChange={(v) => update({ showHourly: v })}
      />
      <SettingToggleRow
        title="显示日出日落"
        desc="显示今日日出与日落时间"
        on={config.showSunTimes}
        onChange={(v) => update({ showSunTimes: v })}
      />
      <SettingToggleRow
        title="显示空气质量"
        desc="显示 AQI 空气质量指数与紫外线强度"
        on={config.showAqi}
        onChange={(v) => update({ showAqi: v })}
      />
      <SettingToggleRow
        title="预警系统通知"
        desc="新气象预警到达时推送系统通知"
        on={config.alertNotify}
        onChange={(v) => update({ alertNotify: v })}
      />
      <RefreshIntervalRow
        desc={tr("天气数据自动刷新间隔（分钟）")}
        suffix="分钟"
        min={5}
        max={120}
        step={5}
        value={refreshInterval.draft ?? config.refreshInterval}
        onChange={refreshInterval.slide}
        onCommitEnd={refreshInterval.commitEnd}
      />
    </>
  );
}

/** W-145 指定网卡选择行：显示时按需拉一次网卡列表（get_network_details）。 */
function AdapterSelectRow({
  show,
  value,
  onChange
}: {
  show: boolean;
  value: string;
  onChange: (name: string) => void;
}) {
  const tr = useT();
  const [adapters, setAdapters] = useState<NetworkDetail[]>([]);
  /* P2-6：枚举失败态与空列表区分开——失败保留原提示文案，并给「重试」
     按钮复用同一刷新回调（retry 作 effect 依赖，点击即重拉一次）。 */
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!show || !isTauri()) return;
    let alive = true;
    setFailed(false);
    void getNetworkAdapters()
      .then((d) => {
        if (alive) setAdapters(d ?? []);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [show, retry]);
  if (!show) return null;
  const options = adapters.map((a) => ({ id: a.name, label: a.name }));
  return (
    <SettingRow
      title={tr("选择网卡")}
      desc={adapters.length === 0 ? tr("未枚举到网卡，可稍后重试") : tr("指定后只显示该网卡的速率")}
    >
      {(failed || adapters.length === 0) && (
        <button className="tm-btn-secondary" onClick={() => setRetry((n) => n + 1)} data-interactive>
          {tr("重试")}
        </button>
      )}
      <Dropdown
        value={options.some((o) => o.id === value) ? value : ""}
        options={options.length > 0 ? options : [{ id: "", label: tr("暂无网卡") }]}
        onChange={(v) => onChange(v)}
      />
    </SettingRow>
  );
}

export function SystemMonitorConfig({ config, update }: WidgetConfigFieldProps<"system">) {
  const tr = useT();
  /* P1-1：刷新间隔滑杆走草稿、松手一次 update()（监控组件刷新间隔变更
     会重启采集定时器，逐 input 事件提交尤其浪费）。 */
  const refreshInterval = useSliderDraft((v) => update({ refreshInterval: v }));
  /* FSet-06：告警阈值此前 onChange 直连 update（逐帧 JSON.parse + sanitize +
     整包落盘 + 广播），与上面刷新间隔统一为草稿提交。 */
  const alertThreshold = useSliderDraft((v) => update({ alertThreshold: v }));
  return (
    <>
      <SettingToggleRow
        title="显示 CPU"
        desc="CPU 使用率"
        on={config.showCPU}
        onChange={(v) => update({ showCPU: v })}
      />
      <SettingToggleRow
        title="显示内存"
        desc="内存使用率"
        on={config.showRAM}
        onChange={(v) => update({ showRAM: v })}
      />
      <SettingToggleRow
        title="显示 GPU"
        desc="GPU 使用率"
        on={config.showGPU}
        onChange={(v) => update({ showGPU: v })}
      />
      <SettingToggleRow
        title="显示磁盘"
        desc="磁盘使用率"
        on={config.showDisk}
        onChange={(v) => update({ showDisk: v })}
      />
      <SettingToggleRow
        title="显示网络"
        desc="网络速度"
        on={config.showNetwork}
        onChange={(v) => update({ showNetwork: v })}
      />
      <SettingToggleRow
        title="紧凑模式"
        desc="使用更紧凑的布局显示监控数据"
        on={config.compactMode}
        onChange={(v) => update({ compactMode: v })}
      />
      <SettingToggleRow
        title={tr("趋势曲线")}
        desc={tr("每行末尾的迷你趋势曲线")}
        on={config.showTrend}
        onChange={(v) => update({ showTrend: v })}
      />
      <SettingToggleRow
        title={tr("全部磁盘")}
        desc={tr("显示全部磁盘（默认只显示第一块）")}
        on={config.showAllDisks}
        onChange={(v) => update({ showAllDisks: v })}
      />
      <SettingToggleRow
        title={tr("阈值告警")}
        desc={tr("高于阈值时进度条与数值变红")}
        on={config.thresholdAlert}
        onChange={(v) => update({ thresholdAlert: v })}
      />
      <SettingRow title={tr("告警阈值")} desc={tr("高于此值进度条与数值变红（%）")}>
        <Slider
          label={tr("告警阈值")}
          value={alertThreshold.draft ?? config.alertThreshold}
          min={10}
          max={100}
          step={5}
          suffix="%"
          onChange={alertThreshold.slide}
          onCommitEnd={alertThreshold.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("网卡显示")} desc={tr("自动选最活跃 / 全部网卡 / 聚合速率 / 指定网卡")}>
        <Segmented
          value={config.networkMode}
          onChange={(v) => update({ networkMode: v })}
          options={[
            { id: "first", label: tr("自动") },
            { id: "all", label: tr("全部") },
            { id: "aggregate", label: tr("聚合") },
            { id: "select", label: tr("指定") }
          ]}
        />
      </SettingRow>
      <AdapterSelectRow
        show={config.networkMode === "select"}
        value={config.networkSelect}
        onChange={(name) => update({ networkSelect: name })}
      />
      <SettingToggleRow
        title={tr("每核小格子")}
        desc={tr("CPU 每核占用小格子（任务管理器形态）")}
        on={config.showCoresGrid}
        onChange={(v) => update({ showCoresGrid: v })}
      />
      <RefreshIntervalRow
        desc={tr("监控数据刷新间隔（秒）")}
        suffix="秒"
        min={1}
        max={30}
        step={1}
        value={refreshInterval.draft ?? config.refreshInterval}
        onChange={refreshInterval.slide}
        onCommitEnd={refreshInterval.commitEnd}
      />
    </>
  );
}

export function HardwareConfig({ config, update }: WidgetConfigFieldProps<"hardware">) {
  const tr = useT();
  /* P1-1：趋势窗口 / 刷新间隔两滑杆走草稿、松手一次 update()。 */
  const historyLen = useSliderDraft((v) => update({ historyLen: v }));
  const refreshInterval = useSliderDraft((v) => update({ refreshInterval: v }));
  return (
    <>
      <SettingToggleRow title="CPU" desc="显示 CPU 详情" on={config.showCPU} onChange={(v) => update({ showCPU: v })} />
      <SettingToggleRow title="内存" desc="显示内存详情" on={config.showRAM} onChange={(v) => update({ showRAM: v })} />
      <SettingToggleRow title="GPU" desc="显示 GPU 详情" on={config.showGPU} onChange={(v) => update({ showGPU: v })} />
      <SettingToggleRow
        title="磁盘"
        desc="显示磁盘详情"
        on={config.showDisk}
        onChange={(v) => update({ showDisk: v })}
      />
      <SettingToggleRow
        title="网络"
        desc="显示网络速度"
        on={config.showNetwork}
        onChange={(v) => update({ showNetwork: v })}
      />
      <SettingToggleRow
        title="电池"
        desc="显示电池状态"
        on={config.showBattery}
        onChange={(v) => update({ showBattery: v })}
      />
      <SettingToggleRow
        title="显示趋势图"
        desc="显示 CPU / 内存 / GPU 的迷你趋势图"
        on={config.showTrend}
        onChange={(v) => update({ showTrend: v })}
      />
      <SettingToggleRow
        title={tr("静态信息头")}
        desc={tr("CPU/GPU 型号 + 总内存")}
        on={config.showStaticInfo}
        onChange={(v) => update({ showStaticInfo: v })}
      />
      <SettingToggleRow
        title={tr("开机时长与进程数")}
        desc={tr("信息头里追加开机时长 + 进程数")}
        on={config.showUptimeProcess}
        onChange={(v) => update({ showUptimeProcess: v })}
      />
      <SettingRow title={tr("趋势窗口")} desc={tr("趋势窗口样本数（刷新间隔 × N ≈ 时间范围）")}>
        <Slider
          label="趋势窗口"
          value={historyLen.draft ?? config.historyLen}
          min={10}
          max={120}
          step={5}
          suffix={tr("点")}
          onChange={historyLen.slide}
          onCommitEnd={historyLen.commitEnd}
        />
      </SettingRow>
      <SettingToggleRow
        title={tr("峰值虚线")}
        desc={tr("曲线上叠加峰值虚线")}
        on={config.showPeak}
        onChange={(v) => update({ showPeak: v })}
      />
      <RefreshIntervalRow
        desc={tr("监控数据刷新间隔（秒）")}
        suffix="秒"
        min={1}
        max={30}
        step={1}
        value={refreshInterval.draft ?? config.refreshInterval}
        onChange={refreshInterval.slide}
        onCommitEnd={refreshInterval.commitEnd}
      />
    </>
  );
}
