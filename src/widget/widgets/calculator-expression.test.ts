import { describe, expect, it } from "vitest";
import {
  KNOWN_IDS,
  evaluateExpression,
  formatResult,
  isSafeExpression,
  normalizeExpression,
  resultText
} from "./calculator-expression";

/**
 * 计算器表达式语言（calculator-expression）回归：这层原先是 CalculatorWidget.tsx
 * 里的私有函数，语义只能经 UI（输入框 → 预览文案）间接断言。抽成纯模块后逐条
 * 钉死语法与数值口径：
 *  - 优先级/结合性（含「-2**2 = -4」这条与 JS 语法的有意差异）；
 *  - 函数/常量、deg/rad、科学计数、取余与百分比口径；
 *  - 非法标识符与除零/Infinity 的失败分支（`{ ok: false }`，不在模块里折成 0）；
 *  - 变量替换与符号归一（×÷−^√πe）；
 *  - 结果文本（12 位有效数字/科学计数）与展示格式（千分位，locale 注入）。
 *
 * 浮点敏感的值走展示文本或 toBeCloseTo（sin(30) 在 deg 下是 0.49999999999999994，
 * 与界面一致地显示成 0.5）。
 */

/** 求值 → 展示文本（等同界面 .calc-result 的文案）；失败回「错误」。 */
function show(src: string, trig: "deg" | "rad" = "deg"): string {
  const r = evaluateExpression(src, { trig });
  return r.ok ? formatResult(r.value, "zh-CN") : "错误";
}

/** 求值 → 精确数值；失败回 null。 */
function value(src: string, trig: "deg" | "rad" = "deg"): number | null {
  const r = evaluateExpression(src, { trig });
  return r.ok ? r.value : null;
}

describe("优先级与结合性", () => {
  const cases: [string, number][] = [
    ["5", 5],
    ["+5", 5],
    [" 1 + 2 ", 3],
    ["1+2*3", 7],
    ["(1+2)*3", 9],
    ["1-2*3", -5],
    ["10-2-3", 5], // 减法左结合
    ["8/4/2", 1], // 除法左结合
    ["7%3", 1], // % 是取余，不是百分比
    ["2+3*4%5", 4], // * 与 % 同级左结合：(3*4)%5 = 2
    ["2^3^2", 512], // 幂右结合：2**(3**2)
    ["-2^2", -4], // 有意差异：JS 里 -2**2 是 SyntaxError，这里按 -(2**2)
    ["(-2)^2", 4],
    ["2^-3", 0.125], // 指数可带一元负号
    ["2**-3**2", 0.001953125], // -(3**2) = -9，故 2**-9
    ["2^0.5", Math.SQRT2],
    ["((1+2)*(3+4))/7", 3]
  ];

  it.each(cases)("%s = %d", (src, expected) => {
    expect(value(src)).toBe(expected);
  });

  it("一元符号可连写（本求值器比 JS 宽松，属既有行为）", () => {
    // JS 里 --3 / 2--3 都是语法错误；这里 unary := ('+'|'-') unary 递归接受。
    expect(value("--3")).toBe(3);
    expect(value("-+-3")).toBe(3);
    expect(value("2--3")).toBe(5);
  });

  it("语法不完整一律失败，不抛异常", () => {
    for (const bad of ["", "2**", "(1+2", "1+2)", "2+", "*2", "1 2"]) {
      expect(evaluateExpression(bad).ok).toBe(false);
    }
  });
});

describe("百分比口径", () => {
  it("组件把 % 键改写成 (expr)/100，求值侧看到的就是除以 100", () => {
    expect(show("(50)/100")).toBe("0.5");
    expect(show("(2+3)/100")).toBe("0.05");
    expect(show("((2+3))/100")).toBe("0.05");
  });

  it("尾部 % 缺操作数是取余，判错（百分比不在语言层，属 UI 的算式改写）", () => {
    expect(evaluateExpression("50%").ok).toBe(false);
    expect(evaluateExpression("%").ok).toBe(false);
  });
});

describe("函数与常量", () => {
  it("deg 下三角入参 ×π/180（W-112）", () => {
    expect(value("sin(30)")).toBeCloseTo(0.5, 12);
    expect(show("sin(30)")).toBe("0.5");
    expect(show("cos(180)")).toBe("-1");
    expect(show("tan(45)")).toBe("1");
  });

  it("rad 口径与 deg 口径各自成立", () => {
    expect(show("sin(PI/2)", "rad")).toBe("1");
    expect(show("sin(90)", "rad")).toBe("0.8939966636");
    expect(value("sin(30)", "rad")).toBeCloseTo(Math.sin(30), 12);
  });

  it("sqrt / ln / log 与幂组合", () => {
    expect(show("√(9)")).toBe("3");
    expect(show("sqrt(2)^2")).toBe("2");
    expect(show("ln(E)")).toBe("1");
    expect(show("log(1000)")).toBe("3");
    expect(show("sqrt(2)")).toBe("1.4142135624");
  });

  it("常量 PI / E 的有效位文本", () => {
    expect(resultText(value("PI") as number)).toBe("3.14159265359");
    expect(resultText(value("E") as number)).toBe("2.71828182846");
    expect(show("2*PI")).toBe("6.2831853072");
  });

  it("函数缺括号判错", () => {
    for (const bad of ["sin30", "sin", "sin()", "sqrt()2"]) {
      expect(evaluateExpression(bad).ok).toBe(false);
    }
  });

  it("函数输出非有限值也走失败分支", () => {
    expect(evaluateExpression("sqrt(-1)")).toEqual({ ok: false, reason: "non-finite result" });
    expect(evaluateExpression("ln(0)")).toEqual({ ok: false, reason: "non-finite result" });
    expect(evaluateExpression("log(-1)")).toEqual({ ok: false, reason: "non-finite result" });
  });
});

describe("科学计数与数字字面量", () => {
  it("2e3 / 1.5E-2 / .5 按 JS 数字语义", () => {
    expect(value("2e3+1")).toBe(2001);
    expect(show("2e3+1")).toBe("2,001");
    expect(value("1.5E-2")).toBe(0.015);
    expect(value(".5")).toBe(0.5);
    expect(value("2E3")).toBe(2000);
    expect(value("1e3*1e-3")).toBe(1);
  });

  it("「2E」回退成数字 2 + 常量 E，缺运算符判错（与旧 JS 行为一致）", () => {
    expect(isSafeExpression(normalizeExpression("2E"))).toBe(true);
    expect(evaluateExpression("2E")).toEqual({ ok: false, reason: "trailing input" });
  });

  it("溢出字面量判错（bad number）", () => {
    expect(evaluateExpression("1e400")).toEqual({ ok: false, reason: "bad number" });
  });
});

describe("除零与 Infinity", () => {
  it("非有限结果不落到成功分支（界面按 = 才显示「错误」，预览显示 0）", () => {
    for (const bad of ["1/0", "0/0", "-1/0", "1e308*10"]) {
      expect(evaluateExpression(bad)).toEqual({ ok: false, reason: "non-finite result" });
    }
  });
});

describe("白名单：非法标识符与非白名单字符", () => {
  it("alert / fetch / localStorage / window 等一律拒绝", () => {
    for (const bad of [
      "alert(1)",
      "fetch('/x')",
      "localStorage.getItem('a')",
      "window.alert(1)",
      "eval('1')",
      "new Function('1')",
      "a+1",
      "x"
    ]) {
      expect(evaluateExpression(bad).ok).toBe(false);
      expect(evaluateExpression(bad)).toEqual({ ok: false, reason: "unsafe expression" });
    }
  });

  it("两道闸的分工：白名单放行的也可能不可求值", () => {
    // 2** 全是白名单字符，语法层才判错。
    expect(isSafeExpression("2**")).toBe(true);
    expect(evaluateExpression("2**")).toEqual({ ok: false, reason: "unexpected end" });
    // Math 是保留字（旧变量表用它挡名），但不是可求值标识符。
    expect(isSafeExpression("Math")).toBe(true);
    expect(evaluateExpression("Math")).toEqual({ ok: false, reason: "unknown identifier Math" });
    // 白名单只做字符级断言：Math.PI 全由「已知标识符 + .」组成，能过闸，求值器才拒。
    expect(isSafeExpression("Math.PI")).toBe(true);
    expect(evaluateExpression("Math.PI")).toEqual({ ok: false, reason: "unknown identifier Math" });
  });

  it("isSafeExpression 布尔表（入参须已归一）", () => {
    const safe = ["", "0", "1+2", " (1+2)*3 ", "2**3", "sin(30)", "PI*2", "1.5E-2*2", "5%3", "-2", "1e3"];
    const unsafe = ["a+1", "alert(1)", "fetch(1)", "1&&2", "1,2", "x", "1|2", "1;2", "sin30", "√(9)"];
    for (const src of safe) expect([src, isSafeExpression(src)]).toEqual([src, true]);
    // "√(9)" 未归一：√ 不在白名单字符集里（归一后才变 sqrt(9)）。
    for (const src of unsafe) expect([src, isSafeExpression(src)]).toEqual([src, false]);
  });
});

describe("符号归一与变量替换", () => {
  it("按钮符号 → 求值器符号", () => {
    expect(normalizeExpression("2×3")).toBe("2*3");
    expect(normalizeExpression("6÷2")).toBe("6/2");
    expect(normalizeExpression("5−2")).toBe("5-2");
    expect(normalizeExpression("2^3")).toBe("2**3");
    expect(normalizeExpression("√(9)")).toBe("sqrt(9)");
    expect(normalizeExpression("π")).toBe("PI");
    expect(normalizeExpression("sin(π/2)")).toBe("sin(PI/2)");
    expect(normalizeExpression("e")).toBe("E");
    // 科学计数里的 e 不是常量：数字与 e 同属 \w，无词边界。
    expect(normalizeExpression("2e3")).toBe("2e3");
    expect(normalizeExpression("1e-3")).toBe("1e-3");
  });

  it("归一后求值一致", () => {
    expect(value("2×π")).toBeCloseTo(2 * Math.PI, 12);
    expect(show("2×π")).toBe("6.2831853072");
    expect(show("√(9)+6÷3−1")).toBe("4");
    expect(show("2^3")).toBe("8");
  });

  it("变量按值加括号代入，保优先级", () => {
    expect(normalizeExpression("a*2", { a: "3" })).toBe("(3)*2");
    expect(value("a*2", "deg")).toBe(null); // 无变量表 → 未命中 → 白名单判错
    expect(evaluateExpression("a*2", { vars: { a: "3" } })).toEqual({ ok: true, value: 6 });
    expect(evaluateExpression("a+b*2", { vars: { a: "1+2", b: "5" } })).toEqual({ ok: true, value: 13 });
    expect(evaluateExpression("a+1", { vars: { a: "2*3" } })).toEqual({ ok: true, value: 7 });
    expect(evaluateExpression("a^2", { vars: { a: "3" } })).toEqual({ ok: true, value: 9 });
  });

  it("保留字不被变量覆盖；未命中标识符原样留给白名单", () => {
    expect(normalizeExpression("sin(1)", { sin: "9" })).toBe("sin(1)");
    expect(evaluateExpression("sin(1)", { vars: { sin: "9" } }).ok).toBe(true);
    expect(normalizeExpression("a+1")).toBe("a+1");
    // 变量名按整个标识符匹配：ab 不会命中 a。
    expect(normalizeExpression("ab+1", { a: "2" })).toBe("ab+1");
  });

  it("变量值里的按钮符号不被二次归一（旧实现同款限制）", () => {
    // 归一先跑完才代入变量值，因此值里的 × 留在括号内，被白名单挡下。
    expect(evaluateExpression("a", { vars: { a: "2×3" } })).toEqual({ ok: false, reason: "unsafe expression" });
    expect(evaluateExpression("a", { vars: { a: "2*3" } })).toEqual({ ok: true, value: 6 });
  });

  it("变量值本身不安全时不许存（addVar 的校验路径）", () => {
    for (const bad of ["alert(1)", "1/0", "2**", ""]) {
      expect(evaluateExpression(bad, { trig: "deg" }).ok).toBe(false);
    }
  });
});

describe("结果文本与展示格式", () => {
  it("resultText：12 位有效数字收敛（历史/复制口径）", () => {
    expect(resultText(1 / 3)).toBe("0.333333333333");
    expect(resultText(0.1 + 0.2)).toBe("0.3");
    expect(resultText(123456789)).toBe("123456789");
    expect(resultText(0)).toBe("0");
    expect(resultText(-0)).toBe("0");
  });

  it("resultText：极大/极小走科学计数（不溢出成 Infinity）", () => {
    expect(resultText(2e20)).toBe("2e+20");
    expect(resultText(1e15)).toBe("1e+15");
    expect(resultText(-1e-12)).toBe("-1e-12");
  });

  it("formatResult：千分位随 locale，极大/极小转科学计数", () => {
    expect(formatResult(1234.5, "zh-CN")).toBe("1,234.5");
    expect(formatResult(1234567.891, "en-US")).toBe("1,234,567.891");
    expect(formatResult(0)).toBe("0");
    expect(formatResult(-0.5)).toBe("-0.5");
    expect(formatResult(2e20)).toBe("2e+20");
    expect(formatResult(1e-12)).toBe("1e-12");
  });

  it("formatResult：非有限值原样转字符串（不交给 Intl 变「∞」）", () => {
    expect(formatResult(Infinity)).toBe("Infinity");
    expect(formatResult(-Infinity)).toBe("-Infinity");
    expect(formatResult(NaN)).toBe("NaN");
  });
});

describe("KNOWN_IDS", () => {
  it("保留字集合与求值器支持面一致", () => {
    expect([...KNOWN_IDS].sort()).toEqual(["E", "Math", "PI", "cos", "ln", "log", "sin", "sqrt", "tan"]);
  });
});
