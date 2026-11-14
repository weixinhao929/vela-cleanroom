/**
 * 命令错误解析面回归：四种 reject 形状 + 未知值兜底。
 *
 * 重点钉住 `{ message }` 不能被当成普通对象 `String(e)`——那是 46 条
 * DbResult 命令的线上形状，旧写法会显示 `[object Object]`。
 */
import { describe, expect, it } from "vitest";
import { commandErrorMessage, parseCommandError } from "./command-error";

describe("parseCommandError", () => {
  it("db 形状 { message }", () => {
    expect(parseCommandError({ message: "db locked" })).toEqual({
      shape: "db",
      message: "db locked"
    });
  });

  it("裸串", () => {
    expect(parseCommandError("untrusted window")).toEqual({
      shape: "string",
      message: "untrusted window"
    });
  });

  it("前端 Error 优先于带 message 的对象", () => {
    const err = new Error("frontend boom");
    expect(parseCommandError(err)).toEqual({ shape: "frontend", message: "frontend boom" });
  });

  it("null / undefined -> unknown 空串", () => {
    expect(parseCommandError(null)).toEqual({ shape: "unknown", message: "" });
    expect(parseCommandError(undefined)).toEqual({ shape: "unknown", message: "" });
  });

  it("普通对象 / 数字 -> unknown，String 兜底", () => {
    expect(parseCommandError({ code: 1 })).toEqual({ shape: "unknown", message: "[object Object]" });
    expect(parseCommandError(42)).toEqual({ shape: "unknown", message: "42" });
  });

  it("commandErrorMessage 只取文案", () => {
    expect(commandErrorMessage({ message: "x" })).toBe("x");
    expect(commandErrorMessage("y")).toBe("y");
  });
});
