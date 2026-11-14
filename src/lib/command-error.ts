/**
 * Tauri 命令错误的统一解析面。
 *
 * 线上有四种形状（见 docs/API.md §1a）：`{ message }`（DbError）、裸串、
 * 前端自造 Error、以及 `test_email_account` 那种走**成功通道**的文本。
 * 前三种在 reject 里，统一从这里过；第四种是业务返回值，调用方必须显式判断
 * `"OK"`，不属于本模块。
 *
 * 不要再用 `e instanceof Error ? e.message : String(e)`：它会把
 * `{ message }` 解析成 `[object Object]`，而 db 形状在 46 条命令里出现。
 */

type CommandErrorShape = "db" | "string" | "frontend" | "unknown";

type ParsedCommandError = {
  shape: CommandErrorShape;
  message: string;
};

/**
 * 把任意 reject 值收敛成 `{ shape, message }`。
 *
 * 判定顺序：字符串 → `Error` → 带 string `message` 的对象 → 兜底。`Error`
 * 优先于对象，避免把前端 Error 误判成 db 形状。
 */
export function parseCommandError(error: unknown): ParsedCommandError {
  if (typeof error === "string") return { shape: "string", message: error };
  if (error instanceof Error) return { shape: "frontend", message: error.message };
  if (error !== null && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return { shape: "db", message: (error as { message: string }).message };
  }
  if (error === null || error === undefined) return { shape: "unknown", message: "" };
  return { shape: "unknown", message: String(error) };
}

/** 只取可展示文案的便捷入口；需要分支处理时用 `parseCommandError`。 */
export function commandErrorMessage(error: unknown): string {
  return parseCommandError(error).message;
}
