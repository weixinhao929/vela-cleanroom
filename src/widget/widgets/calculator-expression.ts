/**
 * 计算器表达式语言（纯模块：零 DOM、零 store、零 i18n 依赖）。
 *
 * 这层此前整块长在 CalculatorWidget.tsx 里（约 200 行：白名单断言、递归下降
 * 求值、结果文本、展示格式化），组件因此既是 UI 又是语言实现——改一条语法
 * 要在 790 行组件里翻，语义只能经「输入框 → 预览文案」间接断言。抽成模块后
 * 组件只剩「按键/输入框 → 调这里 → 显示」，语言规则可以表驱动地逐条钉住。
 *
 * 管线（顺序即语义）：
 *   {@link normalizeExpression} 符号归一（×÷−^√πe）+ 变量替换
 *   {@link isSafeExpression}    白名单断言（第二道闸：只放行数字/运算符/KNOWN_IDS）
 *   {@link evaluateExpression}  递归下降求值（第一道闸：求值器只认这套语法）
 *   {@link resultText}          结果文本（12 位有效数字/科学计数，历史与复制口径）
 *   {@link formatResult}        展示格式（千分位；locale 由调用方注入）
 *
 * 失败一律以 `{ ok: false, reason }` 返回，**本模块不把错误折叠成 "0"/"错误"**：
 * 实时预览显示 0、按 = 才落定「错误」是界面决策，留在组件层。
 *
 * 求值全程无 eval / new Function：正式包 CSP `script-src 'self'`（无
 * 'unsafe-eval'）下 WebView2 会拦截 eval 家族（FE-16）。
 */

/** 求值器保留字（函数名/常量），W-117 变量替换时跳过。 */
export const KNOWN_IDS: ReadonlySet<string> = new Set(["sin", "cos", "tan", "sqrt", "ln", "log", "PI", "E", "Math"]);

/** W-117 公式变量表：name → 可代入的数值表达式。 */
export type CalcVars = Record<string, string>;

/** W-112 三角函数入参口径。 */
export type AngleMode = "deg" | "rad";

/** {@link evaluateExpression} 的选项。 */
type EvaluateOptions = {
  /** 变量表：命中即按值代入（未经白名单的变量名替换见 {@link normalizeExpression}）。 */
  vars?: CalcVars;
  /** 三角函数入参：deg 下入参先 ×π/180；默认 deg（与实例配置默认值一致）。 */
  trig?: AngleMode;
};

/** 求值结果：ok 分支给精确数值，失败分支给可诊断原因（UI 再决定怎么显示）。 */
type EvaluateResult = { ok: true; value: number } | { ok: false; reason: string };

const EVAL_FUNCS = new Set(["sin", "cos", "tan", "sqrt", "ln", "log"]);

/**
 * 符号归一 + 变量替换：×÷− 回四则、`^` 回 `**`、`√(` 回 `sqrt(`、π→PI、
 * 独立 e→E，最后把非保留字标识符按变量表代入（加括号保优先级：a=1+2 时
 * `a*3` 必须是 `(1+2)*3`）。
 *
 * 顺序有讲究：科学计数的 `2e3` 里 e 不是常量（`\be\b` 要求词边界，数字与 e
 * 同属 \w 故不命中），常量 E 的替换又必须在变量替换之前（否则变量 e 会把
 * 常量抢走）。
 *
 * @param src - 用户输入的原始算式（可含 ×÷−^√π 等按钮符号）。
 * @param vars - 变量表（可选；未命中/未提供的标识符原样留下，交白名单判错）。
 * @returns 归一号的算式字符串。纯函数，不做合法性判断。
 */
export function normalizeExpression(src: string, vars?: CalcVars): string {
  return src
    .replace(/×/g, "*")
    .replace(/÷/g, "/")
    .replace(/−/g, "-")
    .replace(/\^/g, "**")
    .replace(/√\(/g, "sqrt(")
    .replace(/π/g, "PI")
    .replace(/\be\b/g, "E")
    .replace(/\b([A-Za-z_]\w*)\b/g, (m) => {
      if (KNOWN_IDS.has(m)) return m;
      const v = vars?.[m];
      return v !== undefined ? `(${v})` : m;
    });
}

/**
 * 求值前的白名单断言：替换完成后只允许数字、空白、括号、四则/幂/取余运算符
 * 与 KNOWN_IDS 里的函数/常量名。任何其它标识符（alert、fetch、localStorage…）
 * 直接判错、绝不进求值器——白名单断言是求值器前的第二道闸（第一道是求值器
 * 本身只认这套语法）；而 addVar 又拿求值当校验器，未经断言等于把用户输入的
 * 任意表达式先跑一遍再决定要不要存。
 *
 * @param cleaned - **已归一**的算式（先过 {@link normalizeExpression}）。
 * @returns 是否落在白名单子集内。注意：通过断言不等于可求值（如 `2**`）。
 */
export function isSafeExpression(cleaned: string): boolean {
  let unknown = false;
  const rest = cleaned
    // 先摘掉数字字面量（含 2e3 / 1.5E-2 科学计数），否则指数里的 e 会被当成标识符。
    .replace(/\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?/g, "0")
    .replace(/[A-Za-z_]\w*/g, (m) => {
      if (!KNOWN_IDS.has(m)) unknown = true;
      return "";
    });
  return !unknown && /^[\d\s()+\-*/%.]*$/.test(rest);
}

/* FE-16（第九轮审查 P2）：手写递归下降求值器取代此前的 `new Function`——
   正式包 CSP `script-src 'self'`（无 'unsafe-eval'）下 WebView2 会拦截
   eval 家族（含 `new Function`），计算器在 release 包恒显「错误」；jsdom 测试（无
   CSP）与 dev 模式（Vite devUrl 不经 tauri protocol、无 CSP 响应头）都测
   不出该形态。文首「无 eval」的承诺自此兑现。
   语法（isSafeExpression 放行的白名单子集）：
     expr    := term (('+'|'-') term)*
     term    := unary (('*'|'/'|'%') unary)*
     unary   := ('+'|'-') unary | power
     power   := primary ('**' unary)?          // 右结合；指数可带一元负号（2**-3）
     primary := 数值 | PI | E | fn '(' expr ')' | '(' expr ')'
   算术沿用 JS number 语义（Infinity/NaN 传播由调用侧 isFinite 收口）。
   与旧 JS 求值的唯一有意差异：JS 语法禁止的「-2**2」按 -(2**2) = -4 求值
   （旧实现为 SyntaxError → 错误）。 */
function evalExpression(
  src: string,
  trig: { sin: (x: number) => number; cos: (x: number) => number; tan: (x: number) => number }
): number {
  let i = 0;
  const len = src.length;
  const skipSpace = () => {
    while (i < len && /\s/.test(src[i])) i++;
  };
  const parseExpr = (): number => {
    let v = parseTerm();
    for (;;) {
      skipSpace();
      const c = src[i];
      if (c === "+") {
        i++;
        v += parseTerm();
      } else if (c === "-") {
        i++;
        v -= parseTerm();
      } else return v;
    }
  };
  const parseTerm = (): number => {
    let v = parseUnary();
    for (;;) {
      skipSpace();
      const c = src[i];
      if (c === "*") {
        i++;
        v *= parseUnary();
      } else if (c === "/") {
        i++;
        v /= parseUnary();
      } else if (c === "%") {
        i++;
        v %= parseUnary();
      } else return v;
    }
  };
  const parseUnary = (): number => {
    skipSpace();
    const c = src[i];
    if (c === "-") {
      i++;
      return -parseUnary();
    }
    if (c === "+") {
      i++;
      return parseUnary();
    }
    return parsePower();
  };
  const parsePower = (): number => {
    const base = parsePrimary();
    skipSpace();
    if (src[i] === "*" && src[i + 1] === "*") {
      i += 2;
      return base ** parseUnary();
    }
    return base;
  };
  const parsePrimary = (): number => {
    skipSpace();
    const c = src[i];
    if (c === undefined) throw new Error("unexpected end");
    if (c === "(") {
      i++;
      const v = parseExpr();
      skipSpace();
      if (src[i] !== ")") throw new Error("missing )");
      i++;
      return v;
    }
    if (/\d/.test(c) || c === ".") {
      const start = i;
      while (i < len && /\d/.test(src[i])) i++;
      if (src[i] === ".") {
        i++;
        while (i < len && /\d/.test(src[i])) i++;
      }
      // 指数部分仅在 [eE][+-]?数字 完整时并入数字；「2E」（数字后跟常量 E）
      // 回退到数字 2，由外层报「数字后紧跟标识符」的语法错误——与旧 JS 行为一致。
      if (src[i] === "e" || src[i] === "E") {
        const save = i;
        i++;
        if (src[i] === "+" || src[i] === "-") i++;
        if (i < len && /\d/.test(src[i])) {
          while (i < len && /\d/.test(src[i])) i++;
        } else {
          i = save;
        }
      }
      const n = Number(src.slice(start, i));
      if (!Number.isFinite(n)) throw new Error("bad number");
      return n;
    }
    if (/[A-Za-z_]/.test(c)) {
      const start = i;
      while (i < len && /\w/.test(src[i])) i++;
      const id = src.slice(start, i);
      if (id === "PI") return Math.PI;
      if (id === "E") return Math.E;
      if (EVAL_FUNCS.has(id)) {
        skipSpace();
        if (src[i] !== "(") throw new Error(`missing ( after ${id}`);
        i++;
        const v = parseExpr();
        skipSpace();
        if (src[i] !== ")") throw new Error("missing )");
        i++;
        if (id === "sin") return trig.sin(v);
        if (id === "cos") return trig.cos(v);
        if (id === "tan") return trig.tan(v);
        if (id === "sqrt") return Math.sqrt(v);
        if (id === "ln") return Math.log(v);
        return Math.log10(v);
      }
      throw new Error(`unknown identifier ${id}`);
    }
    throw new Error(`unexpected char ${c}`);
  };
  skipSpace();
  const v = parseExpr();
  skipSpace();
  if (i < len) throw new Error("trailing input");
  return v;
}

/**
 * 求值：{@link normalizeExpression} → {@link isSafeExpression} → 递归下降，
 * 非有限结果（1/0、0/0、1e400、sqrt(-1)…）与语法错误统一折算成失败分支。
 *
 * @param src - 用户输入的原始算式（可含按钮符号，未归一也可以）。
 * @param options - `vars` 变量表；`trig` 三角入参口径（默认 deg）。
 * @returns `{ ok: true, value }`（精确数值，未做显示舍入）或
 *          `{ ok: false, reason }`（reason 仅供诊断/测试，UI 显示「错误」）。
 */
export function evaluateExpression(src: string, options: EvaluateOptions = {}): EvaluateResult {
  const cleaned = normalizeExpression(src, options.vars);
  if (!isSafeExpression(cleaned)) return { ok: false, reason: "unsafe expression" };
  const conv = (options.trig ?? "deg") === "deg" ? Math.PI / 180 : 1;
  try {
    const value = evalExpression(cleaned, {
      sin: (x: number) => Math.sin(x * conv),
      cos: (x: number) => Math.cos(x * conv),
      tan: (x: number) => Math.tan(x * conv)
    });
    if (!Number.isFinite(value)) return { ok: false, reason: "non-finite result" };
    return { ok: true, value };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "evaluation failed" };
  }
}

/**
 * 结果文本：历史记录、复制、回填与「= 后表达式」共用的口径（不是展示格式，
 * 展示走 {@link formatResult}）。
 *
 * P2 的实现约束：先判有限再舍入——|value| ≳1.8e298 时 ×1e10 会溢出成
 * Infinity（界面显示 "Infinity"），|value|<1e-11 被舍成 "0"。改为有效位
 * 格式化：大数/极小数走科学计数，其余收敛到 12 位有效数字。
 *
 * @param value - {@link evaluateExpression} 的 value。
 * @returns 12 位有效数字的十进制文本或 `2e+20` 形态的科学计数文本。
 */
export function resultText(value: number): string {
  const abs = Math.abs(value);
  if (abs !== 0 && (abs >= 1e15 || abs < 1e-9)) return value.toExponential(6).replace(/\.?0+e/, "e");
  return String(Number(value.toPrecision(12)));
}

/**
 * W-115 展示格式化：千分位分组（Intl.NumberFormat），极大/极小值转科学计数。
 *
 * locale 由调用方注入（组件传 `appLocale()`）——模块不 import i18n 单例，
 * 才能无 store 依赖地被单测与未来其它消费方直接使用。非有限值原样转字符串，
 * 不交给 Intl（Intl 会把 Infinity 格式化成 "∞"）。
 *
 * @param value - 要显示的数值。
 * @param locale - BCP-47 标签（如 "zh-CN"）；省略则随运行环境默认语言。
 * @returns 分组后的展示文本（最多 10 位小数）。
 */
export function formatResult(value: number, locale?: string): string {
  if (!Number.isFinite(value)) return String(value);
  if (value !== 0 && (Math.abs(value) >= 1e15 || Math.abs(value) < 1e-9)) {
    return value.toExponential(6).replace(/\.?0+e/, "e");
  }
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 10 }).format(value);
}
