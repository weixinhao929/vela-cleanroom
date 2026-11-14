/**
 * 镜像基线的读写（docs/specs/todoist-mirror.md §4 / todoist-writeback.md §6.2）。
 *
 * 基线 = 「上一次成功镜像落地后，本地行的形态」。它是 local-wins 覆盖策略
 * 与删除回传四条件的**唯一事实源**：两个判定都问同一个问题——「这行用户动过吗」。
 *
 * 抽到 lib 而非留在 features/ingest：删除回传的判定发生在 app-store 的
 * deleteTask 里，而分层门禁 R3 禁止 lib → features 反向依赖、store 也不该
 * import features。两处共用一份实现，避免基线格式各写一套而悄悄发散。
 *
 * 「用户动过吗」的**字段策略**也单点定义在这里（{@link sameEditableFields}）：
 * 摄取落盘侧「本地行与镜像目标态是否已一致」的判定直接复用同一份，不再各手列
 * 一份字段清单。基线条目本身用 lib/canonical-json 的规范化串（键序无关），
 * 跨窗口 / 跨轮次 / 跨版本的比对才不受键序影响。
 *
 * 存储：主小组件窗的 window-local localStorage。唯一写者是该窗的落盘流程
 * （ScheduleIngestHost → writeTasks），故无需跨窗同步；读方（app-store 的
 * 删除判定）与写方同进程同窗，读到的是同一份。
 *
 * 键：`focus-desk.mirror.lastBaseline`（storage-keys 登记）。旧键
 * `mirror:lastBaseline` 不在 `focus-desk.*` 命名空间里，备份收集与前缀扫描都
 * 看不见它；读路径对新键缺失回退旧键并顺手搬家（{@link readRawBaseline}），
 * 写路径落新键后清旧键——已存在的旧基线不会丢，也不会长期留着两份。
 */
import type { Task } from "../domain/schemas";
import { canonicalJson } from "./canonical-json";
import { LEGACY_MIRROR_BASELINE_KEY, MIRROR_BASELINE_KEY } from "./storage-keys";

/**
 * 不参与「用户动过」判定的字段：身份与系统字段。
 *
 * 判定只问一件事——**用户看得见、改得动的字段变了没有**。所以这里刻意是
 * 排除集而不是纳入集：除下列字段外，其余字段（含**将来新增的任何用户可编辑
 * 字段**）自动参与比较。旧实现手列 `title/dueAt/priority/completed/tags`
 * 五个字段，Task 新增字段（如备注、子任务）永远不会被识别成「用户改过」——
 * local-wins 会静默覆盖用户的编辑。
 *  - `id`：行身份，派生自来源（`<source>:<externalId>`），不是用户可编辑内容；
 *  - `createdAt`：创建时刻，由落盘侧生成（镜像 upsert 也刻意沿用本地值）；
 *  - `sortOrder`：手动排序权重，拖拽排序会改它，但它不承载行的语义、也不上线
 *    （写回只推内容字段，见 app-store 的 maybeQueueUpdate）。
 */
export const MIRROR_IDENTITY_FIELDS: ReadonlySet<string> = new Set(["id", "createdAt", "sortOrder"]);

/**
 * 字段缺省值（口径与 domain/schemas.ts 的 `TaskSchema` 的 `.default(...)` 一致）。
 *
 * 基线条目可能来自旧版本（缺字段），本地行则总是经 schema 补全。缺字段的一侧
 * 按 schema 缺省值补齐后再比，否则「旧基线缺 `dueAt` + 本地是 `""`」会被读成
 * 用户改动（local-wins 从此永久跳过该行、基线再不前进）。
 * `title` / `completed` 在 schema 里是必填（无 `.default`），这里仍给出它们的
 * 自然空值：缺字段意味着数据不完整，按「与空标题/未完成不同才算出改动」处理
 * 比按 `undefined` 判死更保守。
 *
 * 维护：schema 新增**带 `.default(...)`** 的字段时在这里补一行。不带缺省的字段
 * 无需登记——缺字段按 `undefined` 比较（两侧都缺 = 相等，只有一侧有值 = 改过）。
 */
const FIELD_DEFAULTS: Readonly<Record<string, unknown>> = {
  title: "",
  completed: false,
  dueAt: "",
  priority: 0,
  tags: []
};

/** 取字段的比较值：缺失（`undefined`）按 schema 缺省值补齐。 */
function fieldValue(record: Record<string, unknown>, key: string): unknown {
  const v = record[key];
  return v === undefined ? FIELD_DEFAULTS[key] : v;
}

/** 按给定字段集比较两侧：跳过身份/系统字段，缺省按 schema 补齐，值按规范化 JSON 比。 */
function sameOnKeys(a: Record<string, unknown>, b: Record<string, unknown>, keys: Iterable<string>): boolean {
  for (const key of keys) {
    if (MIRROR_IDENTITY_FIELDS.has(key)) continue;
    if (canonicalJson(fieldValue(a, key)) !== canonicalJson(fieldValue(b, key))) return false;
  }
  return true;
}

/**
 * 两个行形态在**用户可编辑字段**上是否一致（{@link MIRROR_IDENTITY_FIELDS} 之外的
 * 字段取两侧**并集**逐键比较；缺省按 schema 口径补齐，值按规范化 JSON 比）。
 *
 * 「用户动过」的字段策略单点定义在这里，两条判定共用：
 *  - {@link locallyTouched}：本地行 vs 基线（local-wins 与删除回传条件 ③）；
 *  - {@link sameFieldsAs}：写侧的「已一致、无需写」判定（摄取落盘）。
 * 此前两处各手列一份 `title/dueAt/priority/completed/tags`：新增字段时两边都得
 * 记得改，漏一处就写不出/白写一行，或多出一条「用户改过」的误判。
 *
 * 参数取 `object` 而非 `Task`：基线一侧是「当时落盘的形态」——可能缺字段（旧版本）、
 * 也可能多字段（镜像写入的 `desired` 不带 id/createdAt/sortOrder）。
 *
 * @param a - 一侧行形态（通常是本地行）。
 * @param b - 另一侧行形态（基线条目）。
 * @returns 两侧在用户可编辑字段上是否完全一致。
 */
export function sameEditableFields(a: object, b: object): boolean {
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  return sameOnKeys(ra, rb, new Set([...Object.keys(ra), ...Object.keys(rb)]));
}

/**
 * 以 `reference` 的字段集为准：`reference` 将要写的字段与 `other` 是否已一致。
 *
 * 写侧专用（摄取落盘的「本地行 vs 本次镜像目标态已一致 → 无需写库」）。与
 * {@link sameEditableFields} 的唯一差别是**字段集取自 reference**：`other`（本地行）
 * 独有、reference 不携带的字段不参与判定。并集口径在这里会让「镜像不携带的新字段」
 * 每轮都被读成「有变化」——白写一次库，且写路径的载荷不含该字段时会把用户填的
 * 内容写掉。
 *
 * @param reference - 将要写入的目标形态（镜像目标态）。
 * @param other - 另一侧行形态（本地行）。
 * @returns reference 携带的用户可编辑字段是否已与 other 完全一致。
 */
export function sameFieldsAs(reference: object, other: object): boolean {
  const rr = reference as Record<string, unknown>;
  return sameOnKeys(rr, other as Record<string, unknown>, Object.keys(rr));
}

/** 解析一条基线条目；非对象 / 语法错误按「无基线」（null）返回（见 {@link locallyTouched}）。 */
function parseBaselineEntry(baselineJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(baselineJson);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    /* 损坏条目按无基线处理：镜像下一轮会重写它。判死「改过」会让该行永久跳过同步。 */
    return null;
  }
}

/**
 * 读原始基线串：新键优先，缺失时回退旧键并**一次性迁移**（写新键 + 删旧键）。
 *
 * 幂等，且不缓存「已迁移」标志：标志会让「测试/其它窗口在标志置位后又写入旧键」
 * 的路径读不到基线（镜像会把用户改动当未改动、静默跳过回传）。多一次 getItem
 * 换取这条判定不失效，值得。
 *
 * 迁移写失败（配额 / 隐私模式）时仍返回旧键值，本次按旧基线继续判定。
 */
function readRawBaseline(): string | null {
  try {
    const current = localStorage.getItem(MIRROR_BASELINE_KEY);
    if (current !== null) return current;
    const legacy = localStorage.getItem(LEGACY_MIRROR_BASELINE_KEY);
    if (legacy === null) return null;
    try {
      localStorage.setItem(MIRROR_BASELINE_KEY, legacy);
      localStorage.removeItem(LEGACY_MIRROR_BASELINE_KEY);
    } catch {
      /* 搬家失败：保留旧键，本次照旧基线判定 */
    }
    return legacy;
  } catch {
    return null;
  }
}

export function readBaseline(): Record<string, string> {
  try {
    const raw = readRawBaseline();
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

export function writeBaseline(baseline: Record<string, string>): void {
  try {
    localStorage.setItem(MIRROR_BASELINE_KEY, JSON.stringify(baseline));
    // 新键已落地，旧键（升级前的 `mirror:lastBaseline`）不再需要，清掉免留双份。
    localStorage.removeItem(LEGACY_MIRROR_BASELINE_KEY);
  } catch {
    /* 隐私模式 / 配额满：local-wins 退化为「无基线=未改动」，不影响 poll-wins */
  }
}

/**
 * 本地行与基线是否一致（false = 用户在 Vela 侧改过这行）。
 *
 * 比较口径单点是 {@link sameEditableFields}：身份/系统字段之外**逐键**比
 * （本地与基线的键取并集），缺省按 schema 补，值按规范化 JSON 比。因此新增
 * 用户可编辑字段无需改这里——它自动进入判定。
 *
 * 无基线条目按「未改动」处理——首次启用 local-wins 或切换策略前的存量行，
 * 先让镜像追上（建立基线），之后的本地编辑才有基线可判。基线条目损坏
 * （手工改 LS / 半截写）同样按无基线处理：镜像下一轮会重写它，而判死「改过」
 * 会让该行永久跳过同步（与 readBaseline 整体损坏降级为 {} 同口径）。
 *
 * @param local - 当前本地行。
 * @param baselineJson - 该行上次镜像落地后的形态（{@link readBaseline} 的条目）。
 * @returns 用户是否改过这行（无基线 = false）。
 */
export function locallyTouched(local: Task, baselineJson: string | undefined): boolean {
  if (!baselineJson) return false;
  const baseline = parseBaselineEntry(baselineJson);
  if (!baseline) return false;
  return !sameEditableFields(local, baseline);
}

/** 该行是否「用户没手动改过」（删除回传的第 3 条件，规格 §6.2）。
 *  语义是 locallyTouched 的反面，且**无基线时视为未改过**——刚镜像下来的行
 *  天然没有编辑历史，让用户能删干净，而不是永远卡在「有本地改动」。 */
export function isUntouchedMirrorRow(local: Task): boolean {
  return !locallyTouched(local, readBaseline()[local.id]);
}
