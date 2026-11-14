import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { CalculatorWidget } from "./CalculatorWidget";
import { __resetMirrorSyncStateForTests } from "../../lib/local-backup";

/**
 * 计算器「计算 / 编码 / 哈希」三页签（编码哈希并入计算器）：默认计算页、
 * 页签切换渲染对应页、当前页签持久化到实例配置、切回计算页键盘仍可用。
 */

vi.mock("../../lib/tauri", async (importOriginal) =>
  (await import("../../test/tauri-mock")).tauriModuleMock(importOriginal, { isTauri: false })
);

const ID = "calc-mode-test";
const key = `focus-desk.widget-config.${ID}.v1`;

beforeEach(() => localStorage.clear());
afterEach(() => __resetMirrorSyncStateForTests());

describe("CalculatorWidget 页签模式", () => {
  it("默认计算页：数字键盘在、编码输入框不在", () => {
    render(<CalculatorWidget instanceId={ID} />);
    expect(screen.getByRole("button", { name: "=" })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("输入要编码的文本")).not.toBeInTheDocument();
  });

  it("切到编码 / 哈希页渲染 ConverterPane，且页签持久化", () => {
    render(<CalculatorWidget instanceId={ID} />);
    fireEvent.click(screen.getByRole("button", { name: "编码" }));
    expect(screen.getByPlaceholderText("输入要编码的文本")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key) || "{}").mode).toBe("encode");

    fireEvent.click(screen.getByRole("button", { name: "哈希" }));
    expect(screen.getByPlaceholderText("输入要计算哈希的文本")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key) || "{}").mode).toBe("hash");

    fireEvent.click(screen.getByRole("button", { name: "计算" }));
    expect(screen.getByRole("button", { name: "=" })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("输入要计算哈希的文本")).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(key) || "{}").mode).toBe("calc");
  });

  it("带 mode 的既有配置按持久化页签打开", () => {
    localStorage.setItem(key, JSON.stringify({ mode: "hash" }));
    render(<CalculatorWidget instanceId={ID} />);
    expect(screen.getByPlaceholderText("输入要计算哈希的文本")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "=" })).not.toBeInTheDocument();
  });
});

/* FE-16（第九轮审查 P2）：new Function 求值器换手写递归下降后，把求值语义
   经 UI（表达式输入框 → 实时预览）锁定——release 包 CSP 拦 eval 家族的
   形态 jsdom 测不出，这里锁定的是「同一套白名单语法在新旧求值器下等价」。 */
describe("CalculatorWidget 求值器（FE-16）", () => {
  const previewOf = (expr: string) => {
    const { unmount } = render(<CalculatorWidget instanceId={ID} />);
    fireEvent.change(screen.getByLabelText("算式"), { target: { value: expr } });
    const text = document.querySelector(".calc-result")?.textContent ?? "";
    unmount();
    return text;
  };

  it("四则/优先级/取余/科学计数与 JS 语义一致", () => {
    expect(previewOf("1+2*3")).toBe("7");
    expect(previewOf("(1+2)*3")).toBe("9");
    expect(previewOf("7%3")).toBe("1");
    expect(previewOf("2e3+1")).toBe("2,001");
  });

  it("幂运算右结合、指数可带负号、负底数按 -(a**b) 求值", () => {
    expect(previewOf("2^3^2")).toBe("512");
    expect(previewOf("2^-3")).toBe("0.125");
    expect(previewOf("-2^2")).toBe("-4");
  });

  it("deg 模式三角、常量与函数（W-112 口径）", () => {
    expect(previewOf("sin(30)")).toBe("0.5");
    expect(previewOf("cos(180)")).toBe("-1");
    expect(previewOf("sqrt(2)^2")).toBe("2");
    expect(previewOf("ln(E)")).toBe("1");
    expect(previewOf("log(1000)")).toBe("3");
  });

  it("白名单外的语法仍判错（按 = 后显示「错误」）", () => {
    // 预览兜底把错误显示为 0；按 = 才落定错误文案——沿用真实用户路径断言。
    for (const bad of ["2**", "sin30", "1/0"]) {
      const { unmount } = render(<CalculatorWidget instanceId={ID} />);
      fireEvent.change(screen.getByLabelText("算式"), { target: { value: bad } });
      fireEvent.click(screen.getByRole("button", { name: "=" }));
      expect(document.querySelector(".calc-result")?.textContent).toBe("错误");
      unmount();
    }
  });
});

/* FW2-03（P2）：`%` 此前只改显示值、expr 原样不动——输入 50 → % 显示 0.5 →
   = 又按 50 求值退回 50（历史还写「50 = 50」）。现在 % 同步把算式改成
   (expr)/100，与 = 的求值口径一致。 */
describe("CalculatorWidget 百分比键（FW2-03）", () => {
  const resultText = () => document.querySelector(".calc-result")?.textContent;

  it("按钮：% 改写算式为 (50)/100，随后 = 仍是 0.5", () => {
    render(<CalculatorWidget instanceId={ID} />);
    fireEvent.change(screen.getByLabelText("算式"), { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "%" }));
    expect(screen.getByLabelText("算式")).toHaveValue("(50)/100");
    expect(resultText()).toBe("0.5");

    fireEvent.click(screen.getByRole("button", { name: "=" }));
    expect(resultText()).toBe("0.5");
    expect(screen.getByLabelText("算式")).toHaveValue("0.5");
  });

  it("键盘：% 与 = 同口径；复合算式按括号优先级整体除以 100", () => {
    render(<CalculatorWidget instanceId={ID} />);
    fireEvent.change(screen.getByLabelText("算式"), { target: { value: "2+3" } });
    fireEvent.keyDown(window, { key: "%" });
    expect(screen.getByLabelText("算式")).toHaveValue("(2+3)/100");
    expect(resultText()).toBe("0.05");

    fireEvent.keyDown(window, { key: "=" });
    expect(resultText()).toBe("0.05");
    // 历史记录写的是百分比后的算式，不再出现「原样 = 原样」。
    expect(document.body.textContent).toContain("(2+3)/100");
  });
});
