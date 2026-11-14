/**
 * 便签共享存储：普通便签 + 回收站（删除后先进入回收站，可在设置中恢复）。
 * 小组件与设置页共用同一组 localStorage key，保证删除/恢复实时一致。
 */

import { persistMirrored, scheduleMirrorSync } from "../local-backup";
import { pruneCorruptQuarantineCopies } from "../quarantine-prune";
import { currentWindowLabel, invoke, isTauri } from "../tauri";
/* 保留视图名（view/views/trash/templates）与布局键同命名空间：布局键
   `focus-desk.screen.<N>.widgets.<view>.v1` 在 view 取这些名字时其实是元数据键
   （回收站凭证的条目同样带 id）。存活判定必须排除，否则「已删除组件」会从
   回收站键里被当成活的。只引这个纯字符串集合，不引整条持久化链。 */
import { RESERVED_VIEW_IDS } from "../../widget/store/persist/keys";
/* 存活判据走共享归约（`display` 用途：回收站不算活），本模块只提供跨屏布局桶。 */
import { liveInstanceList } from "../../widget/store/live-instances";
import { NOTES_KEY_PREFIX, noteDraftKey as notesDraftKey, notesKey, notesTrashKey as trashKey } from "../storage-keys";

/** 回收站保留天数（软删除 30 天后由数据层自动清理；主窗启动时执行一轮）。 */
export const NOTES_TRASH_RETENTION_DAYS = 30;
/** 每实例便签条数上限：超出部分按 updatedAt 最旧的转回收站（可恢复，
 *  置顶豁免）。防长年使用无限增长撑爆 localStorage 配额。 */
export const NOTES_CAP = 500;

export type Note = {
  id: string;
  text: string;
  updatedAt: string;
  pinned?: boolean;
  /** W-062 便签颜色（默认无色）。 */
  color?: string;
  /** W-064 手动排序序号（小者在前，仅 sortBy=manual 时生效）。 */
  order?: number;
  /**/
  remindAt?: string;
};
/**
 * 便签持久化仓储（按实例分键的 localStorage + 防抖镜像）。
 * 职责：便签列表与回收站的读写、软删除/恢复/彻底清除、Markdown 导入导出。
 * 所有写入走 persistMirrored（进备份）；删除为软删除（回收站保留 30 天语义
 * 由 UI 层展示，数据层不自动清理）。
 */

export type TrashNote = {
  id: string;
  text: string;
  updatedAt: string;
  deletedAt: string;
  /* P2-22：回收站条目保留置顶/颜色/手动排序，恢复时原样回填——此前删除即
     剥掉三者，恢复出来的便签掉色、取消置顶、排序错位（「恢复的不是同一张」）。
     `remindAt` 仍不保留：删除即取消提醒（见 deleteToTrash 的理由）。 */
  pinned?: boolean;
  color?: string;
  order?: number;
};

/* ---- 模块级轻量 pub/sub：便签数据变更通知 ----
   供只读订阅方（灵动岛磁贴摘要等）使用，替代此前的定时盲轮询——
   轮询不判 document.hidden、不对比结果，磁贴挂一天就空转 2880 次。
   写路径（`commitNotes` / `saveNotes` / `saveTrash`）落盘后触发；跨窗口写入由
   `state:layout` 的 notes 切片经 `applyRemoteNotes*` 写缓存后同样会走到这里。 */
type NotesListener = () => void;
const notesListeners = new Set<NotesListener>();

/** 订阅任一便签实例的数据变更；返回退订函数。 */
export function subscribeNotes(fn: NotesListener): () => void {
  notesListeners.add(fn);
  return () => {
    notesListeners.delete(fn);
  };
}

function notifyNotesChanged(): void {
  for (const fn of notesListeners) fn();
}

/* ---- 跨窗权威（M6）：SQLite 是唯一权威，localStorage 退化为本窗缓存 ----
   写入路径 = 写缓存（`persistMirrored`，供同步读取）→ 通知本窗订阅方 →
   推给 layout 域服务（`layout_set_notes` / `layout_set_notes_trash`）。
   Rust 落库成功后广播 `state:layout { kind: notes | notes-trash }`，其它窗口
   以 `applyRemoteNotes*` 只写缓存 + 通知（不回推）。
   文本编辑逐键触发写入，故推送走 400ms 防抖（ADR-0015 的文本输入档）；
   回收站/恢复等显式动作立即冲刷。pagehide 时统一冲刷，避免尾包蒸发。 */

const NOTES_PUSH_DEBOUNCE_MS = 400;
const notesPushTimers = new Map<string, number>();
const trashPushTimers = new Map<string, number>();
/** 在途整表写：启动快照不能拿旧值覆盖这些实例（P1-1）。 */
const notesInFlight = new Set<string>();
const trashInFlight = new Set<string>();

function pushNotesNow(instanceId: string, notes: Note[]): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  notesInFlight.add(instanceId);
  return invoke("layout_set_notes", { instanceId, notes })
    .then(() => undefined)
    .catch((err: unknown) => {
      // P2-1：失败必须让调用方看见（速记窗据此保留窗口重试），不能吞成成功。
      console.warn("[notes] backend write failed", err);
      throw err;
    })
    .finally(() => {
      notesInFlight.delete(instanceId);
    });
}

function pushTrashNow(instanceId: string, trash: TrashNote[]): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  trashInFlight.add(instanceId);
  return invoke("layout_set_notes_trash", { instanceId, trash })
    .then(() => undefined)
    .catch((err: unknown) => {
      console.warn("[notes] backend trash write failed", err);
      throw err;
    })
    .finally(() => {
      trashInFlight.delete(instanceId);
    });
}

function scheduleNotesPush(instanceId: string): void {
  if (!isTauri()) return;
  if (notesPushTimers.has(instanceId)) return;
  notesPushTimers.set(
    instanceId,
    window.setTimeout(() => {
      notesPushTimers.delete(instanceId);
      // 防抖路径没有接收方：失败只保留缓存并留诊断（下一次编辑会重推整表）。
      void pushNotesNow(instanceId, loadNotes(instanceId)).catch(() => {
        // pushNotesNow 已 console.warn；这里只阻止未处理拒绝。
      });
    }, NOTES_PUSH_DEBOUNCE_MS)
  );
}

function scheduleTrashPush(instanceId: string): void {
  if (!isTauri()) return;
  if (trashPushTimers.has(instanceId)) return;
  trashPushTimers.set(
    instanceId,
    window.setTimeout(() => {
      trashPushTimers.delete(instanceId);
      void pushTrashNow(instanceId, loadTrash(instanceId)).catch(() => {
        // 同上：诊断已在 pushTrashNow 内。
      });
    }, NOTES_PUSH_DEBOUNCE_MS)
  );
}

/**
 * 立即把某实例的便签表推给后端（取消在途防抖）。速记 / 命令面板等一次性
 * 写入口在写完调用它，保证关窗/切走前不丢最后一次编辑。
 */
export function flushNotesToBackend(instanceId: string, notes: Note[] = loadNotes(instanceId)): Promise<void> {
  const timer = notesPushTimers.get(instanceId);
  if (timer) {
    window.clearTimeout(timer);
    notesPushTimers.delete(instanceId);
  }
  return pushNotesNow(instanceId, notes);
}

/** pagehide：把在途防抖立即落地（关窗尾包不能随定时器蒸发）。 */
function flushAllNotesPushes(): void {
  const noteIds = [...notesPushTimers.keys()];
  const trashIds = [...trashPushTimers.keys()];
  for (const timer of notesPushTimers.values()) window.clearTimeout(timer);
  for (const timer of trashPushTimers.values()) window.clearTimeout(timer);
  notesPushTimers.clear();
  trashPushTimers.clear();
  for (const id of noteIds)
    void pushNotesNow(id, loadNotes(id)).catch(() => {
      // pagehide 尾包：失败无从补救，诊断已在 pushNotesNow 内。
    });
  for (const id of trashIds)
    void pushTrashNow(id, loadTrash(id)).catch(() => {
      // 同上。
    });
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushAllNotesPushes);
}

/** 测试专用：清空在途推送定时器（生产代码不得调用）。 */
export function resetNotesPushTimersForTests(): void {
  for (const timer of notesPushTimers.values()) window.clearTimeout(timer);
  for (const timer of trashPushTimers.values()) window.clearTimeout(timer);
  notesPushTimers.clear();
  trashPushTimers.clear();
}

/**
 * 外部写路径（删除 / 恢复 / 清空）：立即把两张表推给后端。
 *
 * @param notesOverride - 调用方已算出的「删除后」便签表（deleteToTrash 的
 *   此刻组件内存还没摘掉该条，直接读缓存会把刚删的便签又推回后端）。
 */
function syncNotesToBackend(instanceId: string, notesOverride?: Note[]): void {
  const notes = notesOverride ?? loadNotes(instanceId);
  const trash = loadTrash(instanceId);
  flushNotesToBackend(instanceId, notes).catch(() => {
    // 显式外部动作：诊断已在 pushNotesNow 内。
  });
  const timer = trashPushTimers.get(instanceId);
  if (timer) {
    window.clearTimeout(timer);
    trashPushTimers.delete(instanceId);
  }
  void pushTrashNow(instanceId, trash).catch(() => {
    // 同上。
  });
}

/* ---- 远端投影（state:layout 的 notes / notes-trash 切片） ---- */

/** 写入远端便签表到本窗缓存（不回推）。 */
export function applyRemoteNotes(instanceId: string, notes: unknown): boolean {
  if (!Array.isArray(notes)) return false;
  persistMirrored(notesKey(instanceId), JSON.stringify(notes));
  notifyNotesChanged();
  return true;
}

/** 写入远端回收站到本窗缓存（不回推）。 */
function applyRemoteNotesTrash(instanceId: string, trash: unknown): boolean {
  if (!Array.isArray(trash)) return false;
  persistMirrored(trashKey(instanceId), JSON.stringify(trash));
  notifyNotesChanged();
  return true;
}

type NotesLayoutEvent = {
  revision?: number;
  kind?: string;
  source?: string;
  instanceId?: string;
  notes?: unknown;
  trash?: unknown;
};

/**
 * 启动便签投影：先挂 `state:layout` 监听，再整量拉一次 `layout_notes_all`。
 * 快照带 revision，旧快照不会覆盖已落地的新事件；Tauri 之外 no-op。
 *
 * @returns 注销函数。
 */
export function startNotesProjection(): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  let lastRevision = 0;
  let un: (() => void) | null = null;
  let snapshotAttempts = 0;
  let listenAttempts = 0;
  let snapshotTimer = 0;
  let listenTimer = 0;
  const selfLabel = currentWindowLabel();

  const retryDelay = (attempt: number): number => Math.min(500 * 2 ** Math.max(0, attempt - 1), 8000);

  const pullSnapshot = async (): Promise<void> => {
    if (disposed) return;
    try {
      const snapshot = await invoke<{
        revision?: number;
        notes?: Record<string, { notes?: unknown; trash?: unknown }>;
      }>("layout_notes_all");
      if (disposed) return;
      const revision = typeof snapshot?.revision === "number" ? snapshot.revision : 0;
      if (revision <= lastRevision) return;
      for (const [instanceId, entry] of Object.entries(snapshot.notes ?? {})) {
        // 本窗有在途整表写：旧快照不能覆盖它（P1-1）。
        if (entry?.notes !== undefined && !notesInFlight.has(instanceId)) {
          applyRemoteNotes(instanceId, entry.notes);
        }
        if (entry?.trash !== undefined && !trashInFlight.has(instanceId)) {
          applyRemoteNotesTrash(instanceId, entry.trash);
        }
      }
      lastRevision = revision;
      snapshotAttempts = 0;
    } catch (err) {
      console.error("[notes] projection snapshot failed", err);
      snapshotAttempts += 1;
      if (!disposed && snapshotAttempts <= 5) {
        window.clearTimeout(snapshotTimer);
        snapshotTimer = window.setTimeout(() => void pullSnapshot(), retryDelay(snapshotAttempts));
      }
    }
  };

  const attach = (): void => {
    if (disposed || un) return;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<NotesLayoutEvent>("state:layout", (event) => {
          const payload = event.payload;
          if (disposed || !payload || typeof payload !== "object") return;
          // P1-1：只有 notes 实体的事件才能推进 notes revision。此前任何
          // layout 事件（views/instances/dock…）都会推进，导致随后的启动
          // 快照被整体丢弃，其他实例的便签永远补不上。
          if (payload.kind !== "notes" && payload.kind !== "notes-trash") return;
          const revision = typeof payload.revision === "number" ? payload.revision : 0;
          if (revision <= lastRevision) return;
          lastRevision = revision;
          // 自回声：本窗写出的整表已在本窗缓存里，不拿回放覆盖在途编辑。
          if (selfLabel && payload.source === selfLabel) return;
          if (!payload.instanceId) return;
          if (payload.kind === "notes") {
            if (!notesInFlight.has(payload.instanceId)) {
              applyRemoteNotes(payload.instanceId, payload.notes);
            }
          } else if (!trashInFlight.has(payload.instanceId)) {
            applyRemoteNotesTrash(payload.instanceId, payload.trash);
          }
        })
      )
      .then((unlisten) => {
        if (disposed) {
          unlisten();
          return;
        }
        un = unlisten;
        listenAttempts = 0;
        void pullSnapshot();
      })
      .catch((err: unknown) => {
        console.error("[notes] listen failed", err);
        listenAttempts += 1;
        if (!disposed && listenAttempts <= 5) {
          window.clearTimeout(listenTimer);
          listenTimer = window.setTimeout(attach, retryDelay(listenAttempts));
        }
      });
  };

  attach();

  return () => {
    disposed = true;
    window.clearTimeout(snapshotTimer);
    window.clearTimeout(listenTimer);
    un?.();
    un = null;
  };
}

/**
 * 解析失败时按仓库既定约定抢救原文：另存 `${key}.corrupt-<ts>` 并移除原键。
 *
 * FW1-05：此前读入层解析失败直接返回空集合，组件挂载后的保存 effect 首帧
 * 就把空表写回同一键——原始文本（断电写坏 / 手工改库 / 旧格式）被永久覆盖，
 * 唯一副本消失。写副本前先清旧隔离副本（与 persistence 适配器同策略，防
 * `.corrupt-` 键累积蚀掉配额）；移除原键让后续读取不再反复隔离同一份垃圾。
 *
 * @param key - 损坏的存储键（副本键在它后面追加 `.corrupt-<ts>`）。
 * @param raw - 损坏的原始文本（原样保存，便于人工取证恢复）。
 */
function quarantineCorrupt(key: string, raw: string): void {
  // 隔离副本自身（`<key>.corrupt-<ts>`）永不二次隔离：它的内容本来就是损坏
  // 原文，再隔离只会把取证副本改名成链式键（`…corrupt-1.corrupt-2`）并让
  // 原文在反复读取中不断"搬家"（listNoteInstances 会把这类键误当实例读取）。
  if (key.includes(".corrupt-")) return;
  try {
    pruneCorruptQuarantineCopies(key);
    localStorage.setItem(`${key}.corrupt-${Date.now()}`, raw);
    localStorage.removeItem(key);
  } catch {
    // best-effort：隔离失败不能阻断读取（下方 warn 仍留证据）。
  }
  console.warn("[notes-store] corrupt payload quarantined for recovery:", key);
  /* P3-29：隔离此前只有 console.warn——用户只感知「便签全没了」，不知道原文
     已另存、更不知道还能恢复。低频路径，动态 import 不进主链。 */
  void import("../../i18n-lite")
    .then(async ({ t }) => {
      const { pushAppToast } = await import("../../components/ToastHost");
      pushAppToast(t("便签数据损坏，原文已另存副本"), t("可从设置页的备份/隔离副本恢复"), "error");
    })
    .catch(() => {
      /* 提示失败不影响隔离本身（控制台仍有证据）。 */
    });
}

/**
 * 读取便签列表；缺失返回空数组，损坏时先隔离另存再返回空数组。
 *
 * @param instanceId - 便签组件实例 id。
 * @returns Note 数组（不保证排序，排序由 UI 层负责）。
 */
export function loadNotes(instanceId: string): Note[] {
  const key = notesKey(instanceId);
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as Note[];
  } catch {
    // 落到下方隔离分支
  }
  if (raw) quarantineCorrupt(key, raw);
  return [];
}

/**
 * 回收站整体落盘（**不**广播）：saveNotes 的溢出分支要在 notesKey 写完之前
 * 先把溢出条目搬进回收站，此刻广播会让订阅方回读到旧便签表并整表回写，
 * 已裁剪的结果被覆盖（见 {@link saveNotes}）。
 *
 * FW1-10：按 id 去重（保留首次出现）——连点删除期间同一便签可能两次进入
 * `deleteToTrash`，旧实现纯 append 会在回收站留下同 id 幽灵条目（恢复一条
 * 后另一条无法清理）。回收站条目 id 本就唯一，去重不改变正常语义。
 */
function writeTrash(instanceId: string, trash: TrashNote[]) {
  const seen = new Set<string>();
  const deduped = trash.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
  persistMirrored(trashKey(instanceId), JSON.stringify(deduped));
  scheduleTrashPush(instanceId);
}

/**
 * 溢出裁剪：超过 {@link NOTES_CAP} 时把最旧的非置顶便签转入回收站，返回保留表。
 *
 * P2-25：溢出分支必须走**无通知**的内部写（{@link writeTrash}），两张表都落完
 * 后再由 {@link commitNotes} 统一通知一次——此前溢出分支走 `saveTrash`（内部
 * 立即 notify），而那一刻 notesKey 尚未更新，订阅方（NotesWidget）回读到旧表
 * 就把内存替换成旧表，待保存又把旧表整表写回，新增条被静默丢弃且与回收站记录
 * 错位。
 *
 * @param instanceId - 实例 id。
 * @param notes - 待落盘的完整便签数组。
 * @returns 实际保留（可能已裁剪）的便签数组。
 */
function enforceNotesCap(instanceId: string, notes: Note[]): Note[] {
  if (notes.length <= NOTES_CAP) return notes;
  // 置顶豁免；其余按 updatedAt 最旧的出列（时间缺失视为最旧）。
  // i 必须是原数组下标（先 map 后 filter），否则与 overflowIdx 比对时错位。
  const candidates = notes
    .map((n, i) => ({ n, i, at: Date.parse(n.updatedAt) || 0 }))
    .filter((c) => !c.n.pinned)
    .sort((a, b) => a.at - b.at || a.i - b.i);
  const overflowCount = notes.length - NOTES_CAP;
  const overflowIdx = new Set(candidates.slice(0, overflowCount).map((c) => c.i));
  const trash = loadTrash(instanceId);
  const kept = notes.filter((_, i) => !overflowIdx.has(i));
  writeTrash(instanceId, [
    ...trash,
    ...notes
      .filter((_, i) => overflowIdx.has(i))
      // P2-22：溢出条目同样保留颜色/手动排序（置顶本就豁免，不会走到这里）。
      .map(({ id, text, updatedAt, color, order }) => ({
        id,
        text,
        updatedAt,
        ...(color ? { color } : {}),
        ...(typeof order === "number" ? { order } : {}),
        deletedAt: new Date().toISOString()
      }))
  ]);
  return kept;
}

/* ---- 便签表唯一写入口（R5） ----
   所有写便签表的地方（组件编辑、速记、跨窗采纳、提醒清除、回收站恢复）都
   必须走这里；读-改-写类操作请用 {@link patchNote}，避免调用方拿旧快照整表
   覆盖别人的改动。

   推送纪律（M6，权威在 SQLite）：
   - `local` / `legacy` / `reminder`：写缓存 + 400ms 防抖后推后端（组件逐键
     编辑，立即推送会把 IPC 打成逐键）。
   - `external`：回收站恢复/删除/清空等外部可见状态，`broadcast: true` 时
     **立即**把两张表推后端（不等防抖，避免用户随后关窗丢动作）。
   - `remote`：只写缓存 + 通知，**绝不回推**（投影路径不经过本函数）。 */
type NotesWriteSource = "local" | "remote" | "reminder" | "external" | "legacy";

type CommitNotesOptions = {
  /** 写入来源；缺省 `"local"`。只影响推送策略，不影响落盘语义。 */
  source?: NotesWriteSource;
  /** 是否立即推送后端（外部可见动作）；缺省 `false` = 走 400ms 防抖。 */
  broadcast?: boolean;
};

/**
 * 便签表唯一写入口：裁剪溢出 → 写缓存（persistMirrored）→ 通知本窗订阅方 →
 * 按 source / broadcast 推给 layout 域服务。
 *
 * @param instanceId - 实例 id。
 * @param next - 完整便签数组（整体覆写）。
 * @param opts - 写入来源与推送开关，见 {@link CommitNotesOptions}。
 * @returns 实际落盘的便签数组（超 {@link NOTES_CAP} 时已裁剪）。
 */
export function commitNotes(instanceId: string, next: Note[], opts: CommitNotesOptions = {}): Note[] {
  const { source = "local", broadcast = false } = opts;
  const kept = enforceNotesCap(instanceId, next);
  persistMirrored(notesKey(instanceId), JSON.stringify(kept));
  notifyNotesChanged();
  if (source !== "remote") {
    if (broadcast) syncNotesToBackend(instanceId);
    else scheduleNotesPush(instanceId);
  }
  return kept;
}

/**
 * 整体保存便签列表（兼容包装）：等价于 `commitNotes(source: "legacy")`。
 *
 * 保留给不经组件、只做一次性落盘的调用方（速记兜底桶吸收、命令面板存为便签、
 * 磁贴中继等）；推送走后端防抖，需要立即冲刷的调用方补 `flushNotesToBackend`。
 *
 * @param instanceId - 实例 id。
 * @param notes - 完整便签数组（整体覆写）。
 */
export function saveNotes(instanceId: string, notes: Note[]): void {
  commitNotes(instanceId, notes, { source: "legacy" });
}

/**
 * 单条便签的读-改-写（唯一写入口内的原子更新）：从**存储现值**读整表，只替换
 * 被 patch 的那一条，再经 {@link commitNotes} 落盘。
 *
 * 这条 API 存在的理由：提醒扫描器、提醒徽标这类「只动一个字段」的写入若各自
 * 在外面读全表再整表写回，就会与组件/另一窗口刚写入的其它便签互相覆盖。
 *
 * @param instanceId - 实例 id。
 * @param noteId - 目标便签 id。
 * @param patch - 返回新便签对象；返回 `null` 表示「无需改动」，不落盘也不通知。
 * @param opts - 写入来源与广播开关，见 {@link CommitNotesOptions}。
 * @returns 被更新的便签；目标不存在或 patch 返回 `null` 时返回 `null`。
 */
export function patchNote(
  instanceId: string,
  noteId: string,
  patch: (note: Note) => Note | null,
  opts: CommitNotesOptions = {}
): Note | null {
  const list = loadNotes(instanceId);
  const idx = list.findIndex((n) => n.id === noteId);
  if (idx < 0) return null;
  const updated = patch(list[idx]);
  if (!updated) return null;
  const next = list.slice();
  next[idx] = updated;
  commitNotes(instanceId, next, opts);
  return updated;
}

/**
 * 清除某条便签的提醒时间（设提醒 / 提醒到点共用一条读-改-写路径）。
 *
 * updatedAt 不动：设提醒 / 清除提醒都不该把便签顶到「最近修改」排序的最上面。
 *
 * @param instanceId - 实例 id。
 * @param noteId - 目标便签 id。
 * @param opts - 写入来源与广播开关，见 {@link CommitNotesOptions}。
 * @returns 清除 remindAt 后的便签；无 remindAt 可清或便签不存在时返回 `null`。
 */
export function clearNoteReminder(instanceId: string, noteId: string, opts: CommitNotesOptions = {}): Note | null {
  return patchNote(
    instanceId,
    noteId,
    (note) => {
      if (!note.remindAt) return null;
      const { remindAt: _drop, ...rest } = note;
      void _drop;
      return rest as Note;
    },
    opts
  );
}

/** 读取回收站条目；缺失返回空数组，损坏时先隔离另存（同 loadNotes）。 */
export function loadTrash(instanceId: string): TrashNote[] {
  const key = trashKey(instanceId);
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as TrashNote[];
  } catch {
    // 落到下方隔离分支
  }
  if (raw) quarantineCorrupt(key, raw);
  return [];
}

/**
 * 整体保存回收站（persistMirrored + 广播）。
 *
 * 去重口径见 {@link writeTrash}（FW1-10）。
 */
export function saveTrash(instanceId: string, trash: TrashNote[]) {
  writeTrash(instanceId, trash);
  notifyNotesChanged();
}

/**
 * 删除一条便签：不直接抹除，而是移入回收站（保留原文与删除时间）。
 * 注意：这是纯副作用函数，必须在 React state updater 之外调用——
 * StrictMode 下 updater 会被双调用，若在此写回收站会导致便签重复入站。
 */
export function deleteToTrash(instanceId: string, note: Note): void {
  // remindAt 一并剥掉：删除即取消提醒——否则已过期的 remindAt 随回收站幸存，
  // 恢复后 ≤30s 内被提醒扫描器当「错过补发」弹出陈旧通知。
  // P2-22：pinned/color/order 不再剥掉（存进回收站，恢复时原样回填）。
  const { remindAt: _remindAt, ...rest } = note;
  void _remindAt;
  const trash = loadTrash(instanceId);
  saveTrash(instanceId, [...trash, { ...rest, deletedAt: new Date().toISOString() }]);
  /* P1-04：删除是外部可见状态——两张表立即推后端（其它窗口的回收站徽标/
     列表随 `state:layout` 事件跟上）。载荷用「移出后」的便签表：此刻调用方
     （NotesWidget）还没把该条从内存里摘掉，直接读缓存会把刚删的推回去。 */
  syncNotesToBackend(
    instanceId,
    loadNotes(instanceId).filter((n) => n.id !== note.id)
  );
}

/** 从回收站恢复：放回便签列表顶部，并移除回收站记录。
 *  FW1-01：同 id 已在列表中时先剔除再前置——恢复是幂等动作，重复调用或
 *  历史上已被重复插入的实例都不该再叠一张（同 id 双条会让编辑/提醒同时
 *  作用于两张、删一张连带另一张）。 */
export function restoreFromTrash(instanceId: string, id: string): Note | null {
  const trash = loadTrash(instanceId);
  const item = trash.find((t) => t.id === id);
  if (!item) return null;
  saveTrash(
    instanceId,
    trash.filter((t) => t.id !== id)
  );
  /* P2-22：回收站条目携带的 pinned/color/order 原样回填；remindAt 仍剥离
     （历史回收站条目可能仍带它，恢复即弹陈旧提醒与 deleteToTrash 同口径）。 */
  const { deletedAt: _deletedAt, ...rest } = item as TrashNote & { remindAt?: string };
  const { remindAt: _remindAt, ...note } = rest;
  void _deletedAt;
  void _remindAt;
  const restored: Note = { ...note, updatedAt: new Date().toISOString() };
  /* P1-04：落盘 + 广播一次搞定（source="external"）——设置页/组件回收站恢复的
     便签必须让其它窗口的 NotesWidget 同步内存，否则其下一次编辑会把恢复的便签
     整表覆写掉。`commitNotes` 的广播载荷就是刚落盘的存储现值（含刚恢复的这条）。 */
  commitNotes(instanceId, [restored, ...loadNotes(instanceId).filter((n) => n.id !== restored.id)], {
    source: "external",
    broadcast: true
  });
  return restored;
}

/** 彻底删除回收站中的一条记录（不可恢复）。 */
export function purgeTrash(instanceId: string, id: string): void {
  saveTrash(
    instanceId,
    loadTrash(instanceId).filter((t) => t.id !== id)
  );
  // P1-04：其它窗口的回收站徽标/面板需跟随（两张表立即推后端）。
  syncNotesToBackend(instanceId);
}

/** 清空回收站。 */
export function emptyTrash(instanceId: string): void {
  saveTrash(instanceId, []);
  // P1-04：同上——桌面组件回收站徽标在其它窗口清空后要归零。
  syncNotesToBackend(instanceId);
}

/**
 * W-096 聚合便签回收站：枚举所有便签实例的回收站条目，供组件回收站统一
 * 管理（原先便签回收站只在各便签组件内部，与组件回收站割裂两处）。
 */
export type TrashNoteRef = { instanceId: string; note: TrashNote };

/**
 * 当前 localStorage 键名快照（P3-17）。
 *
 * `loadNotes` / `loadTrash` 命中损坏时会隔离（`removeItem` 原键）。若一边
 * 按下标枚举一边删除，后续键整体左移，`i` 自增会跳过紧跟其后的那个键——
 * 本轮就漏聚合该实例的回收站 / 漏掉命令面板搜索命中。枚举前先快照键名。
 *
 * @returns 键名数组；localStorage 不可用（极端）时为空。
 */
function snapshotStorageKeys(): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key) keys.push(key);
    }
  } catch {
    // localStorage 不可用：调用方拿到空集合，按「无数据」降级。
  }
  return keys;
}

export function listAllNotesTrash(): TrashNoteRef[] {
  const out: TrashNoteRef[] = [];
  const prefix = NOTES_KEY_PREFIX;
  const suffix = ".trash";
  for (const key of snapshotStorageKeys()) {
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const instanceId = key.slice(prefix.length, key.length - suffix.length);
    if (!instanceId) continue;
    for (const note of loadTrash(instanceId)) out.push({ instanceId, note });
  }
  return out;
}

/**
 * 回收站过期自动清理：删除软删除超过 {@link NOTES_TRASH_RETENTION_DAYS}
 * 天的条目（与组件回收站 purgeExpiredTrash 同语义，补齐便签侧——此前
 * 注释自述「数据层不自动清理」，删除的便签全文永久滞留 localStorage）。
 * 由主窗启动时调用一轮；返回清理条数供观测/测试。
 */
export function purgeExpiredNotesTrash(): number {
  const prefix = NOTES_KEY_PREFIX;
  const suffix = ".trash";
  const cutoff = Date.now() - NOTES_TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let purged = 0;
  // P3-17：先快照键名——loadTrash 隔离损坏键时会删键，边删边枚举会跳过后续实例。
  for (const key of snapshotStorageKeys()) {
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const instanceId = key.slice(prefix.length, key.length - suffix.length);
    if (!instanceId) continue;
    const trash = loadTrash(instanceId);
    const kept = trash.filter((t) => (Date.parse(t.deletedAt) || 0) >= cutoff);
    if (kept.length !== trash.length) {
      purged += trash.length - kept.length;
      saveTrash(instanceId, kept);
    }
  }
  return purged;
}

// ── W-065 导出 / 导入 ─────────────────────────────────────────
// 导出格式（Markdown，带可解析的注释标记）：
//   <!-- vela-note id=<uuid> at=<ISO> -->
//   正文…
//   <!-- /vela-note -->
// 无任何标记的 .md/.txt 导入时整体作为一条新便签。

const NOTE_OPEN = /^<!--\s*vela-note id=([\w-]+) at=([^\s>]+)([^>]*)-->$/;
const NOTE_CLOSE = /^<!--\s*\/vela-note\s*-->$/;

/** 导出转义：正文里恰好独占一行、形如开/闭标记的文本会让导入解析提前
 * 闭合（后续正文被当新内容错切）。在行尾追加零宽空格打破整行匹配；导入
 * 侧统一剥离行尾零宽空格还原（用户正文的行尾 ZWSP 无语义）。 */
function escapeMarkerLines(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => (NOTE_OPEN.test(line.trim()) || NOTE_CLOSE.test(line.trim()) ? `${line}\u200B` : line))
    .join("\n");
}

export function exportNotesMarkdown(notes: Note[]): string {
  const head = `<!-- vela-notes-export v1 count=${notes.length} -->`;
  const body = notes
    .map((n) => {
      // order/remindAt 此前不进导出，round-trip 丢失手动排序与提醒设置。
      const meta = [
        n.pinned ? "pinned" : "",
        n.color ? `color=${n.color}` : "",
        typeof n.order === "number" && Number.isFinite(n.order) ? `order=${n.order}` : "",
        n.remindAt ? `remindAt=${n.remindAt}` : ""
      ]
        .filter(Boolean)
        .join(" ");
      const open = `<!-- vela-note id=${n.id} at=${n.updatedAt}${meta ? ` ${meta}` : ""} -->`;
      return `${open}\n${escapeMarkerLines(n.text)}\n<!-- /vela-note -->`;
    })
    .join("\n\n");
  return `${head}\n\n${body}\n`;
}

/** 解析导出的 Markdown；无标记的纯文本返回单条新便签。 */
export function parseNotesImport(raw: string): Note[] {
  /* FW1-08：标记判定必须用**未剥离**的行——导出侧给形似标记的正文行尾追加
     ZWSP 正是为了让整行匹配失败；旧实现先在循环外统一剥 ZWSP 再做标记判定，
     结果被转义的正文行重新变成"标记"，导入时错切出伪便签。改为逐行判定：
     命中标记就用原行；非标记才剥行尾 ZWSP 还原正文。 */
  const rawLines = raw.split(/\r?\n/);
  const out: Note[] = [];
  let current: Note | null = null;
  const now = new Date().toISOString();
  for (const rawLine of rawLines) {
    const markerLine = rawLine.trim();
    const open = markerLine.match(NOTE_OPEN);
    if (open) {
      if (current && current.text.trim()) out.push(current);
      const extra = open[3] ?? "";
      const orderRaw = extra.match(/(?:^|\s)order=(-?\d+(?:\.\d+)?)(?:\s|$)/)?.[1];
      const remindRaw = extra.match(/(?:^|\s)remindAt=([^\s>]+)(?:\s|$)/)?.[1];
      current = {
        id: open[1],
        text: "",
        updatedAt: open[2] || now,
        pinned: /(?:^|\s)pinned(?:\s|$)/.test(extra),
        color: extra.match(/(?:^|\s)color=([\w-]+)(?:\s|$)/)?.[1],
        ...(orderRaw !== undefined ? { order: Number(orderRaw) } : {}),
        // 已过期的提醒不还原：导入即弹陈旧通知（与回收站恢复同口径）。
        ...(remindRaw && Date.parse(remindRaw) > Date.now() ? { remindAt: remindRaw } : {})
      };
      continue;
    }
    if (NOTE_CLOSE.test(markerLine)) {
      if (current && current.text.trim()) out.push(current);
      current = null;
      continue;
    }
    const line = rawLine.replace(/\u200B+$/, "");
    if (current) current.text += (current.text ? "\n" : "") + line;
  }
  if (current && current.text.trim()) out.push(current);
  for (const n of out) n.text = n.text.replace(/\n+$/, "");
  if (out.length > 0) return out;
  // 整体无标记（普通 md/txt）：同样剥掉行尾 ZWSP 还原正文。
  const text = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/\u200B+$/, ""))
    .join("\n")
    .trim();
  return text ? [{ id: crypto.randomUUID(), text, updatedAt: now }] : [];
}

/** 下载文本文件（Blob + a[download]，无 Rust 依赖）。 */
export function downloadTextFile(filename: string, content: string, mime = "text/markdown"): void {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── W-067 全局速记 ────────────────────────────────────────────

/** 速记窗口没有任何便签实例可落时的兜底桶 id（见 {@link pickQuickNoteTarget}）。 */
export const QUICK_NOTE_FALLBACK_ID = "quicknote";

/**
 * 枚举所有便签实例及其内容（不含回收站）：命令面板内容级搜索等全局
 * 检索入口使用（便签按实例分键，没有这条就找不到「我的那条便签」）。
 */
export function listNoteInstances(): { instanceId: string; notes: Note[] }[] {
  const out: { instanceId: string; notes: Note[] }[] = [];
  const prefix = NOTES_KEY_PREFIX;
  const suffix = ".trash";
  // P3-17：快照键名——loadNotes 隔离损坏键时删键会让后续实例被跳过。
  for (const key of snapshotStorageKeys()) {
    if (!key.startsWith(prefix) || key.endsWith(suffix)) continue;
    // `.corrupt-<ts>` 隔离副本不是实例键（内容本就是损坏原文），不得当便签读。
    if (key.includes(".corrupt-")) continue;
    const instanceId = key.slice(prefix.length);
    if (!instanceId) continue;
    const notes = loadNotes(instanceId);
    if (notes.length > 0) out.push({ instanceId, notes });
  }
  return out;
}

/* ---- 实例存活判定（P1-09） ----
   速记落点此前只按「桶里条数最多」选，不看该实例是否还在任何布局里。删掉的
   便签组件在回收站保留期内数据桶仍在（views-trash 只在 purge / 逾期时才
   `destroyInstanceDataIfUnreferenced`），于是速记会写进一只桌面上看不见的
   「死桶」：保存成功却无处可见，只能靠命令面板内容搜索或恢复组件找回。

   布局键是 `focus-desk.screen.<N>.widgets.<view>.v1`（见 store/persist/keys），
   主键权威、`.bak` 是写前旧快照（`.v1.bak` 不匹配本正则，与 views-trash 的
   isInstanceLiveInAnyLayout 同口径）。这里只按**键**扫出布局桶（不读 store），
   归约交给 store/live-instances——速记窗与命令面板都会走到本模块。 */
const LAYOUT_MAIN_RE = /^focus-desk\.screen\.\d+\.widgets\.(.+?)\.v1$/;
/** 组件回收站键（各屏一份）：条目带实例 id，是「已删除但保留期内」的唯一标记。 */
const LAYOUT_TRASH_RE = /^focus-desk\.screen\.\d+\.widgets\.trash\.v1$/;

/** 从一个「带 id 的对象数组」键里收集 id（缺键 / 非数组 / 解析失败 = 空集合）。 */
function collectIds(raw: string | null): Set<string> {
  const ids = new Set<string>();
  if (!raw) return ids;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ids;
  }
  if (!Array.isArray(parsed)) return ids;
  for (const x of parsed) {
    if (x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string") {
      ids.add((x as { id: string }).id);
    }
  }
  return ids;
}

/**
 * 全部屏 / 全部视图布局里的实例（每个布局键一份桶；元数据键与 `.bak` 不算）。
 *
 * 「哪些键是布局」是本模块的存储知识（键名正则、保留视图名），存活判据本身
 * 不在这里——`store/live-instances` 的 reduce 消费这些桶。
 */
function layoutInstanceBuckets(): { id: string; type: string }[][] {
  const out: { id: string; type: string }[][] = [];
  for (const key of snapshotStorageKeys()) {
    const m = LAYOUT_MAIN_RE.exec(key);
    if (!m || RESERVED_VIEW_IDS.has(m[1])) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(localStorage.getItem(key) ?? "[]");
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    const bucket: { id: string; type: string }[] = [];
    for (const x of parsed) {
      if (!x || typeof x !== "object") continue;
      const { id, type } = x as { id?: unknown; type?: unknown };
      if (typeof id === "string") bucket.push({ id, type: typeof type === "string" ? type : "" });
    }
    out.push(bucket);
  }
  return out;
}

/** 全部屏 / 全部视图布局里的实例（id → type；后写覆盖先写）。 */
function liveLayoutInstances(): Map<string, string> {
  const out = new Map<string, string>();
  for (const bucket of layoutInstanceBuckets()) {
    for (const { id, type } of bucket) out.set(id, type);
  }
  return out;
}

/** 组件回收站里（各屏）的实例 id：删除后「桌面不可见、保留期内数据仍在」。 */
function trashedInstanceIds(): Set<string> {
  const ids = new Set<string>();
  for (const key of snapshotStorageKeys()) {
    if (!LAYOUT_TRASH_RE.test(key)) continue;
    for (const id of collectIds(localStorage.getItem(key))) ids.add(id);
  }
  return ids;
}

/**
 * 仍在**某个屏 / 某个视图布局**里的便签实例 id 集合（P3 提醒扫描的存活判定）。
 *
 * 口径：布局主键（跨屏扫描，不只看当前屏 / 当前视图）；`.bak`、元数据键与
 * 组件回收站都不算——便签组件删除后数据桶保留 30 天，期间实例已不在任何
 * 布局里，提醒不该再弹（桌面上没有任何入口能关掉它）。兜底桶
 * （{@link QUICK_NOTE_FALLBACK_ID}）同样不在布局里：其便签会被
 * {@link absorbQuickNoteOrphan} 在下一块便签组件挂载时吸收，提醒随之恢复。
 *
 * 判据已收口到 `store/live-instances` 的 `display` 用途（回收站不算活）：
 * 这里只提供「跨屏布局桶」与类型，归约本身不再另写一份。
 */
export function liveNoteInstanceIds(): Set<string> {
  return new Set(liveInstanceList("display", { layouts: layoutInstanceBuckets() }, "notes"));
}

/**
 * 为速记窗口挑选目标便签实例：在**仍存活**（存在于某个屏 / 视图的布局里）
 * 的便签实例中取便签数最多者（≈ 用户主用的列表）；没有任何存活便签实例时
 * 落到固定兜底桶（由 {@link absorbQuickNoteOrphan} 在便签组件挂载时吸收，
 * 数据不丢）。
 *
 * P1-09：死桶（已删除组件的数据桶）必须排除——只按条数选会把速记写进桌面
 * 上看不见的桶。存活实例哪怕还没写过便签（桶不存在）也要能当落点：那正是
 * 新建便签组件的第一次速记。
 */
export function pickQuickNoteTarget(): string {
  const live = liveLayoutInstances();
  let best: { id: string; count: number } | null = null;
  for (const [id, type] of live) {
    if (type !== "notes") continue;
    // loadNotes 顺带把损坏桶隔离（读坏桶不能当作可用落点，交给上面的循环跳过）。
    let count = 0;
    try {
      count = loadNotes(id).length;
    } catch {
      continue;
    }
    if (!best || count > best.count) best = { id, count };
  }
  return best?.id ?? QUICK_NOTE_FALLBACK_ID;
}

/**
 * 可被吸收的「孤儿便签桶」：固定兜底桶（无实例期速记的落点）+ 已删除组件
 * （在组件回收站里、且不在任何布局中）留下的便签桶。
 *
 * 后者是 P1-09 的历史残留：删除便签组件后速记写进死桶，那些内容只有恢复
 * 组件或命令面板搜索才找得到。吸收进存活实例即可见，且保留期内不丢数据。
 * 只收**明确在回收站里**的死桶——桶不在布局里又不在回收站，可能只是新建
 * 实例的布局尚未落盘（saveInstances 有防抖），抢它的桶会串数据。
 */
function orphanNoteBuckets(instanceId: string): string[] {
  const live = liveLayoutInstances();
  const trashed = trashedInstanceIds();
  const out: string[] = [];
  for (const key of snapshotStorageKeys()) {
    if (!key.startsWith(NOTES_KEY_PREFIX) || key.endsWith(".trash")) continue;
    // 损坏隔离副本不算实例（同 listNoteInstances 的过滤）。
    if (key.includes(".corrupt-")) continue;
    const id = key.slice(NOTES_KEY_PREFIX.length);
    if (!id || id === instanceId) continue;
    if (id !== QUICK_NOTE_FALLBACK_ID) {
      if (live.has(id) || !trashed.has(id)) continue;
    }
    out.push(id);
  }
  return out;
}

/**
 * 便签实例挂载时吸收孤儿便签桶：用户在没有任何便签组件时用 Ctrl+Alt+Q
 * 速记的内容落到固定桶后，永远等不到同 id 的实例出现（实例 id 是随机 uid），
 * 形成「保存后再也看不见」的黑洞。第一块便签组件挂载时把孤儿便签搬进自己
 * 名下并删除原桶，修复该黑洞。返回被吸收的条数（0 = 无孤儿可收）。
 *
 * P1-09：除兜底桶外，已删除组件留下的便签桶一并吸收（见 orphanNoteBuckets）。
 */
export function absorbQuickNoteOrphan(instanceId: string): number {
  if (instanceId === QUICK_NOTE_FALLBACK_ID) return 0;
  const sources = orphanNoteBuckets(instanceId);
  if (sources.length === 0) return 0;
  let absorbed = 0;
  const incoming: Note[] = [];
  for (const src of sources) {
    const notes = loadNotes(src);
    if (notes.length === 0) continue;
    incoming.push(...notes);
    absorbed += notes.length;
  }
  if (absorbed === 0) return 0;
  saveNotes(instanceId, [...incoming, ...loadNotes(instanceId)]);
  /* F2-04：确认合并真的落盘后才清源桶——配额溢出时 saveNotes 会静默裁剪/失败，
     先删源键等于把速记永久丢掉。 */
  const savedIds = new Set(loadNotes(instanceId).map((n) => n.id));
  if (!incoming.every((n) => savedIds.has(n.id))) {
    console.warn("[notes] quick-note absorb not fully persisted; keeping source buckets");
    return 0;
  }
  for (const src of sources) localStorage.removeItem(notesKey(src));
  scheduleMirrorSync();
  return absorbed;
}

// ── P2-26 输入草稿（按实例 id 落盘） ─────────────────────────

/**
 * 未提交的输入草稿：新建框正文 + 内联编辑（连编辑目标 id 一起存，
 * 重挂载后才能回到编辑态；只有正文而不知道该编辑哪条等于没恢复）。
 */
type NotesDraft = {
  /** 新建框（`draft`）里尚未提交成便签的正文。 */
  text?: string;
  /** 内联编辑中的便签 id。 */
  editId?: string;
  /** 内联编辑框里尚未保存的正文。 */
  editText?: string;
};

/**
 * 草稿键。**刻意不**用 `focus-desk.notes.` 前缀：该前缀下的键会被实例枚举
 * （{@link listNoteInstances} / 提醒扫描）当便签桶读取，而草稿不是 Note 数组，
 * 会被 `loadNotes` 判成损坏并整块隔离（键定义见 storage-keys 的
 * `noteDraftKey`，登记处说明同一理由）。
 */

/**
 * 读取某实例的输入草稿（缺失 / 损坏按「无草稿」处理）。
 *
 * 草稿的语义是「未提交输入的兜底」，读不出来就当作没输入过——不值得像便签
 * 正文那样另存 `.corrupt-` 副本占配额。
 *
 * @param instanceId - 便签组件实例 id。
 */
export function loadNotesDraft(instanceId: string): NotesDraft {
  try {
    const raw = localStorage.getItem(notesDraftKey(instanceId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rec = parsed as NotesDraft;
    return {
      ...(typeof rec.text === "string" && rec.text ? { text: rec.text } : {}),
      ...(typeof rec.editId === "string" && rec.editId ? { editId: rec.editId } : {}),
      ...(typeof rec.editText === "string" ? { editText: rec.editText } : {})
    };
  } catch {
    return {};
  }
}

/**
 * 合并落盘某实例的输入草稿（读-改-写，只覆盖传入的字段）。
 *
 * 空值即「清空」：`text: ""` / `editId: ""` 会从记录里剔除，避免草稿记录
 * 永远挂着一个空串（编辑正文与编辑目标同生共死，没有 editId 就不可恢复）。
 *
 * @param instanceId - 便签组件实例 id。
 * @param patch - 要落盘的字段（见 {@link NotesDraft}）。
 */
export function saveNotesDraft(instanceId: string, patch: NotesDraft): void {
  if (!instanceId) return;
  const next: NotesDraft = { ...loadNotesDraft(instanceId), ...patch };
  const out: NotesDraft = {};
  if (next.text) out.text = next.text;
  if (next.editId) {
    out.editId = next.editId;
    out.editText = next.editText ?? "";
  }
  persistMirrored(notesDraftKey(instanceId), JSON.stringify(out));
}
