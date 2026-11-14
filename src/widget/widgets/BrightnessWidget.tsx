/**
 * §4.12 亮度控制小组件（实验性）。
 *
 * 每台显示器一组滑条：内置屏走 WMI（key `wmi:` 前缀）、外接屏走
 * DDC/CI（key `ddc:` 前缀），枚举与通道解析全在 Rust 侧（brightness.rs）。
 * 数据与写入节流由共享 store（lib/brightness）负责：本地乐观值逐帧跟手，
 * IPC 合并到 120ms + 尾发；写失败经 `brightness:write-failed` 回标「不支持」。
 * 探测失败的屏显示降级行而不是让整个小组件报错。
 * OSD 仍留在本组件：订阅 store 的实际写入节拍（迷你磁贴不发，防自藏）。
 */
import { useEffect } from "react";
import { MonitorX, RefreshCw, SunDim } from "lucide-react";
import { useT } from "../../i18n-lite";
import { subscribeBrightnessWrites, useBrightness } from "../../lib/brightness";
import { notifyOsd } from "../../lib/osd-events";
import { isTauri } from "../../lib/tauri";
import { M3Slider } from "../../components/ui/M3Slider";
import "../../styles/feature-brightness.css";

export function BrightnessWidget() {
  const tr = useT();
  const { monitors: list, values, failed, loading, error, setValue, reload } = useBrightness(true);

  /* G10：画布内调亮度 → 灵动岛 OSD 接管（岛内 BrightnessMini 不发，防自藏）。
     订阅 store 的实际写入节拍，OSD 与 IPC 同为 120ms 合并 + 尾发。 */
  useEffect(() => subscribeBrightnessWrites((_key, value) => notifyOsd("brightness", tr("亮度"), `${value}%`)), [tr]);

  /* 浏览器预览：整块降级说明。 */
  if (!isTauri()) {
    return (
      <div className="bright-panel">
        <div className="bright-head">
          <SunDim size={14} className="bright-ico" />
          <span className="bright-title">{tr("亮度")}</span>
          <span className="bright-badge">{tr("实验性")}</span>
        </div>
        <p className="bright-empty">{tr("浏览器预览下不可用，请在桌面模式使用")}</p>
      </div>
    );
  }

  return (
    <div className="bright-panel">
      <div className="bright-head">
        <SunDim size={14} className="bright-ico" />
        <span className="bright-title">{tr("亮度")}</span>
        <span className="bright-badge">{tr("实验性")}</span>
        <button
          type="button"
          className="bright-refresh"
          data-interactive
          title={tr("重新检测")}
          aria-label={tr("重新检测")}
          disabled={loading}
          onClick={reload}
        >
          <RefreshCw size={13} className={loading ? "bright-spinning" : undefined} />
        </button>
      </div>

      {error !== null && (
        <p className="bright-empty">
          {tr("读取亮度信息失败")}
          <span className="bright-error-detail">{error}</span>
        </p>
      )}
      {error === null && list !== null && list.length === 0 && (
        <p className="bright-empty">{tr("未检测到支持亮度控制的显示器")}</p>
      )}

      {error === null && list !== null && list.length > 0 && (
        <div className="bright-rows">
          {list.map((m) => {
            const unsupported = !m.supported || failed.has(m.key);
            const shown = values[m.key] ?? m.current ?? 100;
            return (
              <div className={`bright-row${unsupported ? " is-unsupported" : ""}`} key={m.key}>
                <div className="bright-row-head">
                  <span className="bright-label" title={m.label}>
                    {m.label}
                  </span>
                  {m.slot !== null && (
                    <span className="bright-slot">{tr("屏 {n}").replace("{n}", String(m.slot + 1))}</span>
                  )}
                  <span className="bright-kind">{m.kind === "internal" ? tr("内置屏") : tr("外接屏 · DDC/CI")}</span>
                  {unsupported && (
                    <span className="bright-unsupported">
                      <MonitorX size={11} />
                      {tr("不支持")}
                    </span>
                  )}
                </div>
                {unsupported ? (
                  <div className="bright-unsupported-bar" />
                ) : (
                  <M3Slider
                    value={Math.round(shown)}
                    min={0}
                    max={100}
                    step={1}
                    suffix="%"
                    label={m.label}
                    onChange={(v) => setValue(m.key, v)}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      <p className="bright-foot">{tr("外接屏经 DDC/CI 控制；HDR 开启或线材转接时可能失效")}</p>
    </div>
  );
}
