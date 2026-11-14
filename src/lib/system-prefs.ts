/**
 * 系统副作用偏好（开机启动 / 桌面图标显隐）的唯一下发定义。
 *
 * 这两项与 `settings.general` 其余字段不同：真正生效的地方在 OS（注册表 Run
 * 项 / explorer 桌面显示），Rust 命令是**副作用**而不是「写一个我有权威的
 * 值」——纯 setter 可以盲写，这两条不行：
 *  - `set_desktop_icons` 在 Rust 侧是切换（0x7402），盲写会把方向搞反；
 *  - `set_autostart` 会被组策略拒绝，写成功也不等于生效。
 * 所以两项都必须「先读系统真值对账、必要时才写、写完回读校正」。
 *
 * 单一入口（2026-11 S4）：
 *  - 设置页开关只写 store（即时视觉反馈 + 落盘）；
 *  - 下发由 `usePreferenceActuator` 承担（挂载对账 / 串行 / 代际丢弃 / 失败
 *    回标），挂载点见 `app/handlers/settings-sync.tsx` 的 `SystemPrefsSync`；
 *  - 导入设置 / 恢复备份走 `applySystemPreferences()`——同样经执行器的串行
 *    链，并且 **await 到落定**，不再是 fire-and-forget。
 * 除本文件外不得再直接 invoke 这两个命令（重置流程的显式归零是唯一例外，
 * 它随后整窗 reload，见 GeneralPage.resetVela）。
 */
import { invoke, isTauri } from "./tauri";
import { showToast } from "../components/ToastHost";
import { t } from "../i18n-lite";
import { useSettingsStore, type GeneralSettings, type SettingsState } from "../store/settings-store";
import { flushPreference, type PreferenceTarget } from "./preference-actuator";

/** 一个「OS 状态 ↔ store 布尔」开关的下发要素。 */
type SystemToggleSpec = {
  id: string;
  /** store 侧取值（开关本体）。 */
  select: (state: SettingsState) => boolean;
  /** 读系统真值（失败时由 apply 兜底，不在此吞错）。 */
  read: () => Promise<boolean>;
  /** 写系统状态；语义必须与 `read` 对得上（读不到对应关系时不能盲写）。 */
  write: (on: boolean) => Promise<void>;
  /** 回读到不一致时写回 store 的补丁。 */
  patch: (on: boolean) => Partial<GeneralSettings>;
  /** 失败提示文案（沿用设置页既有文案，i18n 词典不变）。 */
  failureText: string;
};

function makeSystemToggleTarget(spec: SystemToggleSpec): PreferenceTarget<boolean> {
  return {
    id: spec.id,
    select: spec.select,
    /* apply 自己消化失败（回标 + toast），不让异常冒到执行器的 onFailure：
       两种失败的用户语义相同，冒泡只会变成第二条提示。 */
    apply: async (want, { isCurrent }) => {
      /* 挂载对账：先读系统真值，已经一致就不发写。挂载 / 导入 / 跨窗同步都会
         走这里，重复下发不该反复写注册表（桌面图标那条更是会把状态翻反）。 */
      const before = await spec.read().catch(() => null);
      if (!isCurrent()) return;
      if (before === want) return;
      let failed: unknown = null;
      try {
        await spec.write(want);
      } catch (err) {
        failed = err;
      }
      if (!isCurrent()) return;
      /* 失败回标：写失败（组策略锁 Run 键）或被系统拒绝时，UI 不能停在「已
         开」。回读系统真值校正 store；回读也失败时按写入是否成功推断——写
         失败一律回到写之前的真值（读不到才退回反值），绝不假装生效。 */
      const after = await spec.read().catch(() => (failed ? (before ?? !want) : want));
      if (!isCurrent()) return;
      if (after === want) return;
      useSettingsStore.getState().setGeneral(spec.patch(after));
      if (failed) console.warn(`[preference] ${spec.id} apply failed`, failed);
      showToast(t(spec.failureText), "error");
    }
  };
}

/** 开机启动（注册表 Run 项）：Rust 侧 set 是赋值语义，可幂等重发。 */
export const AUTOSTART_TARGET: PreferenceTarget<boolean> = makeSystemToggleTarget({
  id: "autostart",
  select: (s) => s.general.launchOnStartup,
  read: () => invoke<boolean>("get_autostart"),
  write: (on) => invoke("set_autostart", { enabled: on }),
  patch: (on) => ({ launchOnStartup: on }),
  failureText: "开机启动设置失败"
});

/**
 * 桌面图标显隐（explorer 0x7402）：后端是**切换**而非赋值，读与写必须成对，
 * 因此这里先 get 再决定是否 set——盲写会把「已隐藏」写成「已显示」。
 */
export const DESKTOP_ICONS_TARGET: PreferenceTarget<boolean> = makeSystemToggleTarget({
  id: "desktop-icons",
  select: (s) => s.general.showDesktopIcons,
  read: () => invoke<boolean>("get_desktop_icons"),
  write: (on) => invoke("set_desktop_icons", { show: on }),
  patch: (on) => ({ showDesktopIcons: on }),
  failureText: "桌面图标切换失败"
});

/** 全部系统副作用项（顺序即命令式下发顺序）。 */
const SYSTEM_PREF_TARGETS: readonly PreferenceTarget<boolean>[] = [AUTOSTART_TARGET, DESKTOP_ICONS_TARGET];

/**
 * 把两项系统副作用按 store 当前值下发并**等它们落定**。
 *
 * 导入设置 / 恢复备份后调用：`setGeneral` 已把导入值写进 store，这里补上
 * 系统侧那一半（此前导入路径 `void invoke(...)` 即发即忘，失败无声、也没有
 * 与设置页开关共用同一条串行链）。失败由 target 内部回标 + toast，本函数不
 * 抛错——导入本身已经成功，副作用失败不该把结果翻成 false。
 */
export async function applySystemPreferences(): Promise<void> {
  if (!isTauri()) return;
  for (const target of SYSTEM_PREF_TARGETS) await flushPreference(target);
}
