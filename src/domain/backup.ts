import type { AppState, BackupDocumentData } from "../domain/schemas";
import { ValidationError } from "../domain/errors";
import { flags } from "../domain/flags";
import { t } from "../i18n-lite";
import { BACKUP_FLAG_KEY, BACKUP_SNAPSHOT_KEY } from "../lib/storage-keys";
import { parseAndValidateBackup, serializeBackupDocument, type BackupDocumentSource } from "../domain/backup-validate";

const BACKUP_KEY = BACKUP_SNAPSHOT_KEY;
const BACKUP_FLAG = BACKUP_FLAG_KEY;

/** 备份服务接口（策略模式）：JSON 快照的创建/导出/导入三操作。 */
interface BackupService {
  /** 滚动快照写入 localStorage（flag 门控，best-effort 不阻断主流程）。 */
  createBackup(state: AppState): AppState;
  /** 导出完整校验安全的 JSON 快照字符串。 */
  exportJson(source: BackupDocumentSource): string;
  /** 解析并经字段级契约校验后返回备份内容；失败抛 ValidationError。
      异步：zod/schemas 走动态 import（只在导入文件这条冷路径上需要，
      静态引入会把整个 zod 打进首屏主包）。 */
  importJson(raw: string): Promise<BackupDocumentData>;
}

/**
 * JSON 备份/导入导出实现（单一事实来源仍是 SQLite/localStorage，
 * 这里只做快照与校验）。
 *
 * B8 收敛：三条路径共用 `domain/backup-validate` 的形状层——导出走
 * `serializeBackupDocument`（→ `buildBackupDocument`），导入与恢复走同一个
 * `parseAndValidateBackup`。本文件只剩「落盘/读文本 + 字段级 zod 契约」，
 * 不再自带第二套结构判断（旧导出文件的兼容在解析器内部）。
 *
 * @example
 * ```ts
 * const state = await jsonBackupService.importJson(fileText);
 * ```
 */
export const jsonBackupService: BackupService = {
  createBackup(state) {
    if (!flags.autoBackup) return state;
    try {
      localStorage.setItem(BACKUP_KEY, JSON.stringify(state));
      localStorage.setItem(BACKUP_FLAG, Date.now().toString());
    } catch {
      // best-effort backup; never block the authoring flow
    }
    return state;
  },

  exportJson(source) {
    return serializeBackupDocument(source);
  },

  async importJson(raw) {
    /* 与恢复路径同一个解析入口，只是策略不同：核心数据导入允许零记录文档
       （是否清空由 Rust `import_inner` 的后端守卫按库中现状判决），恢复路径
       保持严格（整库覆盖，空文件 = 清空一切）。 */
    const check = parseAndValidateBackup(raw, { allowEmptyRecords: true });
    if (!check.ok) {
      /* 文案维持原有两档（不再新增用户可见 copy）：语法损坏 vs 结构不匹配。
         具体原因随 cause 带出，供日志与排障。 */
      if (check.problem === "json") {
        throw new ValidationError("import.invalid-json", t("导入内容不是有效的 JSON"), check.reason);
      }
      throw new ValidationError("import.schema", t("导入内容与数据结构不匹配"), check.reason);
    }
    /* 口径边界（B8）：本入口是「核心数据导入」（import_core_data_merge_history：
       tasks/deadlines 整表替换 + sessions/interruptions 并集），不承载设置键值
       与 Todoist 映射——这两域只有「恢复完整备份」那条路径会落库。带设置的文档
       （= Rust export_all 生成的 vela-*.json）在这里仍然判失败，与此前行为一致：
       宁可让用户改走恢复，也不做「看起来成功、其实设置没进来」的部分导入。 */
    if (check.payload.settings.length > 0 || (check.payload.taskExternalRefs?.length ?? 0) > 0) {
      throw new ValidationError("import.not-core-data", t("导入内容与数据结构不匹配"), check.payload);
    }
    const { BackupDocumentSchema } = await import("../domain/schemas");
    const result = BackupDocumentSchema.safeParse({
      tasks: check.payload.tasks,
      deadlines: check.payload.deadlines,
      pomodoro: check.pomodoro,
      sessions: check.payload.sessions,
      interruptions: check.payload.interruptions
    });
    if (!result.success) {
      throw new ValidationError("import.schema", t("导入内容与数据结构不匹配"), result.error);
    }
    return result.data;
  }
};
