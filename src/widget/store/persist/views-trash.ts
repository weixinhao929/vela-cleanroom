/**
 * 回收站与命名布局模板的持久化机器（R1 拆分第 2 步，零行为变化）。
 *
 * 含：回收站读写（loadTrash / saveTrash + 元素级校验）、命名模板读写
 * （loadTemplates / saveTemplates）、销毁前的引用防线
 * （destroyInstanceDataIfUnreferenced）与逾期清理（purgeExpiredTrash）。
 *
 * 「该实例是否还活在某个布局里」的判据**不在这里**——那套跨屏扫描 + `.bak`
 * 权威口径已迁到 `store/live-instances` 的 isLiveInAnyLayout，与其余存活判据
 * 同源（本模块只负责回收站 / 模板，并在 purge 前问它一句）。
 *
 * 与 widget-store 的边界：保留期天数经 persist/runtime 注入（取设置 store 的
 * extra.recycleRetentionDays），不直接 import useSettingsStore。
 */

export function saveTrash(trash: TrashWidget[]) {
  /* N-13：恢复期间不写 LS/DB（同 saveViews 口径）。 */
  if (isPersistSuspended()) return;
  const json = JSON.stringify(trash);
  /* F2-03：回收站写失败此前是空 catch（配额满时删除凭证静默丢失，用户看不到
     任何提示）。与布局/编组/dock 同口径：写前 `.bak` 轮换（坏包不至于顶掉上
     一份好凭证）+ 失败上报（notifySaveFailure → 画布角落提示条 + 控制台证据）。 */
  try {
    localStorageWriteWithBackup(trashKeyFor(currentScreenId()), json);
  } catch (err) {
    console.error("[widgets] 回收站落盘失败", err);
    notifySaveFailure();
  }
  writeTrash(currentScreenId(), trash);
}

/** 读取命名布局模板（I2）。校验失败或无记录时返回空数组。 */
export function loadTemplates(): LayoutTemplate[] {
  try {
    const raw = localStorage.getItem(templatesKeyFor(currentScreenId()));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (t): t is LayoutTemplate =>
            !!t &&
            typeof (t as Record<string, unknown>).id === "string" &&
            typeof (t as Record<string, unknown>).name === "string" &&
            Array.isArray((t as Record<string, unknown>).instances)
        );
      }
    }
  } catch {
    // ignore
  }
  return [];
}

/** 持久化命名布局模板：写 localStorage + 走备份镜像（可在完整备份里恢复）。 */
export function saveTemplates(templates: LayoutTemplate[]) {
  /* T-12（第三轮审查修复）：入口整体挂闸（saveViews 同款 early-return）——
     此前 persistMirrored 内部虽挡了 LS 半边，其后的 sqliteRepo.setSetting
     仍会把恢复前的旧模板写回镜像库（恢复以 reload 收尾，跳过的写由恢复后
     的新内存态接管）。 */
  if (isPersistSuspended()) return;
  try {
    localStorageWriteWithBackup(templatesKeyFor(currentScreenId()), JSON.stringify(templates));
  } catch {
    notifySaveFailure();
  }
  writeTemplates(currentScreenId(), templates);
}
import { isPersistSuspended } from "../../../lib/persist-gate";
import { removeInstanceData } from "../../instance-data";
import { isLiveInAnyLayout } from "../live-instances";
import { isValidTrash } from "../codec";
import { TRASH_RETENTION_DAYS } from "../types";
import type { LayoutTemplate, TrashWidget } from "../types";
import { templatesKeyFor, trashKeyFor } from "./keys";
import { localStorageWriteWithBackup, notifySaveFailure } from "./ls";
import { writeTemplates, writeTrash } from "./backend";
import { currentScreenId } from "./screen";
import { persistRuntime } from "./runtime";

export function loadTrash(): TrashWidget[] {
  try {
    const raw = localStorage.getItem(trashKeyFor(currentScreenId()));
    if (raw) {
      const parsed = JSON.parse(raw);
      // Element-level validation: entries without a valid deletedAt/id would
      // break purge/restore and render oddly in the recycle bin UI.
      if (Array.isArray(parsed)) return parsed.filter(isValidTrash);
    }
  } catch {
    // ignore
  }
  return [];
}

/**
 * 无跨屏引用时才真正销毁实例数据（purge / 逾期清除 / 删视图旁路共用）。
 *
 * 「还有没有布局引用」由 `store/live-instances` 的 isLiveInAnyLayout 判定
 * （跨屏扫描 + 主键权威 / `.bak` 兜底，与读取侧同口径）——本模块不再自带一份。
 */
export function destroyInstanceDataIfUnreferenced(id: string): void {
  if (isLiveInAnyLayout(id)) return;
  removeInstanceData(id);
}

/**
 * Drops recycle-bin entries older than the retention window (W-093 天数可配，
 * 缺省读全局设置 extra.recycleRetentionDays，7–90 天，默认 30 天)。
 */
export function purgeExpiredTrash(trash: TrashWidget[], days?: number): TrashWidget[] {
  const d =
    typeof days === "number" && Number.isFinite(days) && days > 0
      ? days
      : persistRuntime().getRecycleRetentionDays() || TRASH_RETENTION_DAYS;
  const cutoff = Date.now() - d * 24 * 60 * 60 * 1000;
  return trash.filter((t) => {
    const ts = new Date(t.deletedAt).getTime();
    const keep = Number.isFinite(ts) && ts >= cutoff;
    // P2：逾期自动清除同样清理实例数据（数据桶 + gallery 磁盘副本）——只删
    // 几何条目会让数据永久滞留，30 天保留期对数据形同虚设。
    // 跨屏引用防线（P0）：该 id 若仍活在其它屏的布局里（复制布局保留 id），
    // 数据保留，只让本屏回收站条目过期消失。
    if (!keep && Number.isFinite(ts)) destroyInstanceDataIfUnreferenced(t.id);
    return keep;
  });
}
