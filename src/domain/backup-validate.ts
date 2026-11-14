/**
 * 备份文档的唯一形状层：构造（导出）与解析（导入 / 恢复）都收在这一处。
 *
 * 为什么必须有：恢复流程原先只检查 `Array.isArray(data.tasks)`，随后就
 * 把整个对象灌进 `import_data` 并**清空覆盖** localStorage。一旦文件是
 * 别的应用的 JSON、被截断的半个文件、或未来版本的新结构，用户的现有
 * 数据已经被覆盖、而新数据是残缺的 —— 这是不可逆的数据丢失。
 *
 * 因此恢复必须遵守「先全量校验，再落地」：任何一条不通过就整体拒绝，
 * 绝不做部分导入。
 *
 * 三条路径共用同一份形状（B8 收敛前它们各有一套）：
 *  - 导出（DataPanel「导出 JSON」）：`buildBackupDocument` 构造 `BackupDocument`；
 *  - 导入（DataPanel「导入 JSON」→ `app-store.importData`）：`parseAndValidateBackup` 解析；
 *  - 恢复（vela-*.json / 自动备份列表）：同一个 `parseAndValidateBackup` 解析。
 * 「设置导出」是另一个产品功能（`features/settings/settings-document.ts`），
 * 不经过这里，只是同样遵守「形状只有一个入口」的原则。
 *
 * 版本策略：
 *  - 备份文件带 `schemaVersion`（当前 3）。
 *  - 无该字段的旧文件视为 v1，走迁移链补齐字段。
 *  - 高于当前版本的文件拒绝导入（旧客户端读不懂新结构，强行导入会丢字段）。
 *  - 旧「裸 store 快照」导出（无 `schemaVersion`、带 `pomodoro`/`pomodoroConfig`
 *    等顶层键）按 v1 迁移链读出，多出的番茄钟运行态经 `pomodoro` 单独返回；
 *    兼容判定只写在这里，调用方拿到的永远是规范化后的负载。
 */

import { t } from "../i18n-lite";
import { isPlainObject } from "../lib/shared/object";

/** 当前备份结构版本。新增不兼容字段时 +1 并补一条迁移。 */
export const BACKUP_SCHEMA_VERSION = 3;

/** 校验通过的备份负载。字段与 `import_data` 命令的入参一一对应。
    `sessions` / `interruptions` / `taskExternalRefs` 可选：缺失 = 旧备份没带该字段，
    恢复时不触碰库中现有记录（Rust 侧 `None` = 不 DELETE）；显式空数组才是"清空"。
    `deadlines` 是「清空覆盖」字段：v2+ 备份缺键且 tasks 非空时整体拒绝（F9-03）。 */
interface BackupPayload {
  schemaVersion: number;
  tasks: unknown[];
  deadlines: unknown[];
  sessions?: unknown[];
  settings: unknown[];
  interruptions?: unknown[];
  /** v3：Todoist 映射（Rust `TaskExternalRef`，线协议 camelCase）。缺失 = 保留现有映射。 */
  taskExternalRefs?: unknown[];
}

/** 校验结果：要么给出可安全导入的负载，要么给出可读的拒绝原因。 */
type ValidateResult =
  | {
      ok: true;
      payload: BackupPayload;
      warnings: string[];
      /** 旧「裸 store 快照」导出携带的番茄钟运行态（Rust 备份文件没有该键）。
          JSON 导入路径据此恢复计时状态；恢复路径忽略。字段级契约由
          `BackupDocumentSchema`（domain/schemas）校验。 */
      pomodoro?: unknown;
    }
  | {
      ok: false;
      reason: string;
      /** `json` = 文本不是合法 JSON（文件损坏/截断）；`structure` = 结构/版本/空文件。
          调用方据此选原有提示文案，不必再匹配字符串。 */
      problem: "json" | "structure";
    };

/**
 * 规范化备份文档：导出产物与导入/恢复共用的唯一形状。
 *
 * 与 `BackupPayload` 的区别只有一项：可选的 `pomodoro`（前端导出携带的番茄钟
 * 运行态）。Rust 侧 `AppData` 线协议没有这个键，故它只在 TS 侧存在。
 */
interface BackupDocument extends BackupPayload {
  pomodoro?: unknown;
}

/** 构造规范化备份文档的输入（导出路径的唯一入口参数）。 */
export interface BackupDocumentSource {
  tasks: readonly unknown[];
  deadlines: readonly unknown[];
  /** 设置键值镜像；前端导出拿不到（在 SQLite 里），缺省 = 不带设置。 */
  settings?: readonly unknown[];
  sessions?: readonly unknown[];
  interruptions?: readonly unknown[];
  taskExternalRefs?: readonly unknown[];
  /** 番茄钟运行态：仅前端导出携带，恢复路径不消费（缺省不写该键）。 */
  pomodoro?: unknown;
}

/**
 * 由运行态数据构造一份规范化备份文档（导出侧唯一构造入口）。
 *
 * 恒写 `schemaVersion` 与三个必带数组；`sessions` / `interruptions` /
 * `taskExternalRefs` 遵循线协议的「缺失 = 保留库中现有记录」语义——源里没有
 * 该字段就不写键，绝不补 `[]`（补空数组等于清空）。
 *
 * @param source - 各域现状（store 快照或等价结构）。
 * @returns 可直接 `JSON.stringify` 落盘的文档。
 *
 * @example
 * ```ts
 * const doc = buildBackupDocument({ tasks, deadlines, sessions, interruptions, pomodoro });
 * ```
 */
export function buildBackupDocument(source: BackupDocumentSource): BackupDocument {
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    tasks: [...source.tasks],
    deadlines: [...source.deadlines],
    settings: [...(source.settings ?? [])],
    ...(source.sessions ? { sessions: [...source.sessions] } : {}),
    ...(source.interruptions ? { interruptions: [...source.interruptions] } : {}),
    ...(source.taskExternalRefs ? { taskExternalRefs: [...source.taskExternalRefs] } : {}),
    ...(source.pomodoro !== undefined ? { pomodoro: source.pomodoro } : {})
  };
}

/**
 * 数组字段校验：允许缺失（视为空数组），但存在时必须是数组。
 * 返回 `null` 表示类型错误。
 */
function readArray(obj: Record<string, unknown>, key: string): unknown[] | null {
  const v = obj[key];
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : null;
}

/** 每条记录都应是对象；混入字符串/数字说明文件已损坏。 */
function allObjects(list: unknown[]): boolean {
  return list.every((x) => isPlainObject(x));
}

/**
 * v1 → v2 迁移。
 *
 * v1 备份没有 `schemaVersion`，且 `sessions` / `settings` 可能整体缺失
 * （早期版本只导出 tasks 与 deadlines）。迁移只做补齐，不改动已有数据。
 * `settings` 走 UPSERT，补成 `[]` 无副作用；`sessions` **不能**补 `[]`——
 * Rust 侧对 `Some([])` 是"先 DELETE 再插入 0 条"，恢复一份合法的 v1 备份
 * 会把用户全部专注历史清空。缺失就保持缺失（= 保留现有记录）。
 */
function migrateV1ToV2(obj: Record<string, unknown>): Record<string, unknown> {
  return {
    ...obj,
    schemaVersion: 2,
    settings: Array.isArray(obj.settings) ? obj.settings : []
  };
}

/**
 * v2 → v3 迁移。
 *
 * v3 只新增了可选的 `taskExternalRefs`（Todoist 映射），无结构变化。
 * 与 `sessions` 同理**不能**补 `[]`——Rust 侧对 `Some([])` 会按载荷做
 * upsert + 孤儿清理，缺失就保持缺失（= 保留库中现有映射）。
 */
function migrateV2ToV3(obj: Record<string, unknown>): Record<string, unknown> {
  return {
    ...obj,
    schemaVersion: 3
  };
}

/** 迁移链：索引即"从该版本升到下一版本"的函数。 */
const MIGRATIONS: Array<(o: Record<string, unknown>) => Record<string, unknown>> = [
  migrateV1ToV2, // 1 → 2
  migrateV2ToV3 // 2 → 3
];

/** 解析策略（默认 = 恢复路径的严格口径）。 */
interface BackupParseOptions {
  /**
   * 允许「零记录」文档通过结构校验。
   *
   * 只给「导入 JSON」（核心数据导入）用：该入口是 `import_core_data_merge_history`
   * （tasks/deadlines 整表替换 + 历史并集），空载荷是否可接受由 Rust 侧按库中
   * 现状判决（`import_inner` 已有「载荷不含 tasks/deadlines 而库中仍有行则拒绝」
   * 的后端守卫）。恢复路径必须保持严格：`import_data` 是整库覆盖，恢复一份空
   * 文件等于清空全部数据。
   */
  allowEmptyRecords?: boolean;
}

/**
 * 校验并（必要时）迁移一个已 `JSON.parse` 的备份对象。
 *
 * 只做结构与类型层面的校验；单条记录的字段级校验交给 Rust 侧
 * `import_data`（它有权威的表结构定义），JSON 导入路径额外再过一遍
 * `BackupDocumentSchema`（domain/schemas）。这里的目标是挡住"根本不是
 * 备份文件"和"版本读不懂"这两类会造成数据丢失的情况。
 *
 * @param parsed - 已解析的备份对象。
 * @param options - 解析策略（见 {@link BackupParseOptions}）。
 */
export function validateBackup(parsed: unknown, options: BackupParseOptions = {}): ValidateResult {
  if (!isPlainObject(parsed)) {
    return { ok: false, problem: "structure", reason: "备份文件的顶层结构不是对象" };
  }

  // 版本判定：缺失即 v1（历史文件）。
  const rawVersion = parsed.schemaVersion;
  let version: number;
  if (rawVersion === undefined || rawVersion === null) {
    version = 1;
  } else if (typeof rawVersion === "number" && Number.isInteger(rawVersion) && rawVersion >= 1) {
    version = rawVersion;
  } else {
    return { ok: false, problem: "structure", reason: "备份文件的版本号无效" };
  }

  if (version > BACKUP_SCHEMA_VERSION) {
    return {
      ok: false,
      problem: "structure",
      reason: `备份文件版本（v${version}）高于当前应用支持的版本（v${BACKUP_SCHEMA_VERSION}），请先更新应用`
    };
  }
  /** 迁移前的原始版本：F9-03 的严格度按它分流（v1 历史文件保持宽松语义）。 */
  const isLegacyV1 = version === 1;

  // tasks 是备份的必需字段：完全没有它基本可以断定不是本应用的备份。
  if (!Array.isArray(parsed.tasks)) {
    return { ok: false, problem: "structure", reason: "备份文件缺少任务数据（tasks）" };
  }

  // 逐版本迁移到当前版本。
  let obj: Record<string, unknown> = parsed;
  const warnings: string[] = [];
  while (version < BACKUP_SCHEMA_VERSION) {
    const migrate = MIGRATIONS[version - 1];
    if (!migrate) {
      return { ok: false, problem: "structure", reason: `缺少 v${version} 到 v${version + 1} 的迁移路径` };
    }
    obj = migrate(obj);
    warnings.push(`已从 v${version} 迁移到 v${version + 1}`);
    version += 1;
  }

  // 三个必带数组字段的类型校验。任一不通过即整体拒绝。
  const tasks = readArray(obj, "tasks");
  const deadlines = readArray(obj, "deadlines");
  const settings = readArray(obj, "settings");
  const fields: Array<[string, unknown[] | null]> = [
    ["tasks", tasks],
    ["deadlines", deadlines],
    ["settings", settings]
  ];
  for (const [name, list] of fields) {
    if (list === null) return { ok: false, problem: "structure", reason: `备份文件的 ${name} 字段不是数组` };
    if (!allObjects(list)) return { ok: false, problem: "structure", reason: `备份文件的 ${name} 中存在损坏的记录` };
  }

  /* F9-03：`deadlines` 是「清空覆盖」语义的必带字段。Rust `import_inner` 在
     ReplaceAll 下无条件 `DELETE FROM tasks; DELETE FROM deadlines;`，而缺键被
     `readArray` 静默当成 `[]` —— 恢复一份没有 deadlines 的 JSON 会把库里全部
     DDL 清空，确认框却只显示 "DDL 0"。本应用自身导出（export_all）永远带该键，
     v2+ 文件缺键只可能来自手工裁剪/他应用 JSON，故 v2+ 下「缺键 + tasks 非空」
     直接拒绝；v1 历史文件（早期只导出 tasks+deadlines，字段语义按空处理）保持
     迁移兼容，但同样给出告警，把「会清空 DDL」摆到确认框里。 */
  const deadlinesMissing = obj.deadlines === undefined || obj.deadlines === null;
  if (deadlinesMissing) {
    if (!isLegacyV1 && tasks!.length > 0) {
      return { ok: false, problem: "structure", reason: "备份文件缺少 DDL 数据（deadlines），恢复会清空现有 DDL" };
    }
    warnings.push("备份文件缺少 deadlines 字段，恢复后现有 DDL 将被清空");
  }

  // sessions / interruptions / taskExternalRefs 是可选字段：缺失/为 null = 不带
  // （旧备份，恢复时保留现有记录）；存在则必须是全对象的数组。
  type OptionalList = { ok: true; list: unknown[] | undefined } | Extract<ValidateResult, { ok: false }>;
  const readOptional = (key: string): OptionalList => {
    const raw = obj[key];
    if (raw === undefined || raw === null) return { ok: true, list: undefined };
    if (!Array.isArray(raw)) return { ok: false, problem: "structure", reason: `备份文件的 ${key} 字段不是数组` };
    if (!allObjects(raw)) return { ok: false, problem: "structure", reason: `备份文件的 ${key} 中存在损坏的记录` };
    return { ok: true, list: raw };
  };
  const sessionsRead = readOptional("sessions");
  if (!sessionsRead.ok) return sessionsRead;
  const sessions = sessionsRead.list;
  const interruptionsRead = readOptional("interruptions");
  if (!interruptionsRead.ok) return interruptionsRead;
  const interruptions = interruptionsRead.list;
  const refsRead = readOptional("taskExternalRefs");
  if (!refsRead.ok) return refsRead;
  const taskExternalRefs = refsRead.list;

  // 全空文件几乎肯定是误选或导出失败的产物，恢复它等于清空所有数据。
  const totalRecords =
    tasks!.length +
    deadlines!.length +
    (sessions?.length ?? 0) +
    settings!.length +
    (interruptions?.length ?? 0) +
    (taskExternalRefs?.length ?? 0);
  if (totalRecords === 0 && !options.allowEmptyRecords) {
    return { ok: false, problem: "structure", reason: "备份文件不包含任何记录，恢复会清空现有数据" };
  }

  /* 旧「裸 store 快照」导出（`JSON.stringify(useAppStore.getState())`）额外带
     番茄钟运行态与 pomodoroConfig / 计数器等顶层键。它们不是 `AppData` 线协议
     字段，但 JSON 导入路径需要番茄钟运行态（否则「导出→导入」把计时状态丢了）。
     兼容判定只在这里做一次：认得就取出对象形态，其余顶层键一律忽略。 */
  const pomodoro = isPlainObject(obj.pomodoro) ? obj.pomodoro : undefined;

  return {
    ok: true,
    warnings,
    payload: {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      tasks: tasks!,
      deadlines: deadlines!,
      settings: settings!,
      ...(sessions !== undefined ? { sessions } : {}),
      ...(interruptions !== undefined ? { interruptions } : {}),
      ...(taskExternalRefs !== undefined ? { taskExternalRefs } : {})
    },
    ...(pomodoro !== undefined ? { pomodoro } : {})
  };
}

/**
 * 解析原始备份文本并校验（JSON 语法错误也归一为可读 reason）。
 *
 * **三条路径唯一的解析入口**：导出产物（`BackupDocument`）、vela-*.json 完整
 * 备份、旧版裸 store 快照都从这里进来，拿到的都是规范化 `BackupPayload`；
 * 旧格式差异一律在本文件内部消化，调用方不再各自判断形状。
 *
 * @param raw - 备份文件原文。
 * @param options - 解析策略（见 {@link BackupParseOptions}）。
 * @returns `{ok:true, payload, warnings, pomodoro?}` 或 `{ok:false, problem, reason}`。
 * @throws 无。
 *
 * @example
 * ```ts
 * const r = parseAndValidateBackup(fileText);
 * if (!r.ok) showError(r.reason);
 * ```
 */
export function parseAndValidateBackup(raw: string, options: BackupParseOptions = {}): ValidateResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, problem: "json", reason: "文件不是有效的 JSON，可能已损坏或被截断" };
  }
  return validateBackup(parsed, options);
}

/** 序列化规范化备份文档（导出侧唯一的字符串出口）。 */
export function serializeBackupDocument(source: BackupDocumentSource): string {
  return JSON.stringify(buildBackupDocument(source), null, 2);
}

/**
 * 生成备份摘要文本（恢复前确认框用，告知将导入多少数据）。
 *
 * @param p - 校验通过的备份载荷。
 * @returns 形如 `"任务 12 · DDL 3 · 专注记录 240 · 设置项 86"` 的单行文本。
 */
export function describeBackup(p: BackupPayload): string {
  const parts = [
    t("任务 {n}", { n: p.tasks.length }),
    t("DDL {n}", { n: p.deadlines.length }),
    p.sessions !== undefined ? t("专注记录 {n}", { n: p.sessions.length }) : t("专注记录 保留现有"),
    t("设置项 {n}", { n: p.settings.length })
  ];
  if (p.interruptions !== undefined) parts.push(t("中断记录 {n}", { n: p.interruptions.length }));
  if (p.taskExternalRefs !== undefined) parts.push(t("云端映射 {n}", { n: p.taskExternalRefs.length }));
  return parts.join(" · ");
}
