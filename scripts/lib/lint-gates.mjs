/**
 * lint 门清单（单一事实源）。
 *
 * 同一组门禁此前在三处各写一遍：package.json 的 `lint:*`、run-local-ci 的
 * steps、ci.yml 的 run 行。新增一道门要改三处，漏一处就会出现「本地绿、
 * CI 没跑」或相反。这里按执行顺序列出实际进链的门（别名脚本如
 * `lint:tokens:baseline` 不算门），run-local-ci 直接从本表生成步骤；
 * `check-lint-manifest.mjs` 校验 package.json 与 ci.yml 与表一致。
 */
export const LINT_GATES = [
  {
    npm: "lint:anim",
    file: "scripts/run-anim-checks.mjs",
    label: "动效（will-change / transition / fx / js / layout）"
  },
  { npm: "lint:tokens", file: "scripts/check-css-tokens.mjs", label: "CSS 令牌（裸值 / 死声明棘轮）" },
  { npm: "lint:i18n", file: "scripts/run-i18n-checks.mjs", label: "i18n（键 / 属性 / 同义词）" },
  { npm: "lint:ime", file: "scripts/check-ime-guards.mjs", label: "IME 组合期守卫" },
  { npm: "lint:api", file: "scripts/check-api-docs.mjs", label: "API.md 与 invoke 注册表" },
  { npm: "lint:shortcuts", file: "scripts/check-shortcut-registry.mjs", label: "快捷键 TS↔Rust 注册表" },
  { npm: "lint:events", file: "scripts/check-event-contracts.mjs", label: "事件契约" },
  { npm: "lint:storage-keys", file: "scripts/check-storage-keys.mjs", label: "存储键字面量（全量登记）" },
  { npm: "lint:widget-registry", file: "scripts/check-widget-registry.mjs", label: "Widget 注册表一致性" },
  { npm: "lint:bindings", file: "scripts/check-generated-bindings.mjs", label: "生成绑定消费（ts-rs 零导入）" },
  { npm: "lint:shared-api", file: "scripts/check-shared-api-usage.mjs", label: "共享 API 使用面" },
  {
    npm: "lint:exports",
    file: "scripts/check-export-surface.mjs",
    label: "导出面（零消费者导出棘轮）"
  },
  { npm: "lint:webview", file: "scripts/check-webview-hardening.mjs", label: "WebView 加固" },
  { npm: "lint:sizes", file: "scripts/check-size-tokens.mjs", label: "尺寸令牌" },
  { npm: "lint:layering", file: "scripts/check-layering.mjs", label: "分层边界" },
  {
    npm: "lint:layout-units",
    file: "scripts/check-layout-units.mjs",
    label: "坐标换算单源（视觉 px → 布局 px）"
  },
  {
    npm: "lint:contexts",
    file: "scripts/check-context-boundaries.mjs",
    label: "上下文边界（归属 / 跨上下文依赖）"
  },
  { npm: "lint:css-layers", file: "scripts/check-css-layers.mjs", label: "CSS 分层契约" },
  { npm: "lint:window-gates", file: "scripts/check-window-gates.mjs", label: "窗口闸门" },
  { npm: "lint:csp", file: "scripts/check-csp-lock.mjs", label: "CSP 形态锁" },
  { npm: "lint:hooks", file: "scripts/check-hook-suppressions.mjs", label: "exhaustive-deps 抑制理由" },
  { npm: "lint:silent", file: "scripts/check-silent-failures.mjs", label: "静默失败" }
];

/**
 * 完整前端流水线（唯一有序描述）。
 *
 * LINT_GATES 只描述门禁段；tsc、e2e 依赖与类型检查、prettier、发布清单测试、
 * 泄漏门、覆盖率与 build 此前在 run-local-ci 和 ci.yml 各写一遍，顺序已经
 * 漂移（e2e 依赖本地在 eslint 前、CI 在
 * lint 后）。这里给出唯一顺序：run-local-ci 直接执行，check-lint-manifest
 * 断言 ci.yml 的 run 行与它同序同量。
 */
export const PIPELINE_STEPS = [
  { id: "check", label: "tsc", args: ["npm", "run", "check"] },
  /* P1-03：e2e 的 typecheck 依赖 @wdio 类型，必须先装 e2e 依赖。 */
  { id: "e2e-deps", label: "e2e deps (npm ci)", args: ["npm", "--prefix", "e2e", "ci", "--no-save"] },
  { id: "e2e-typecheck", label: "typecheck:e2e", args: ["npm", "run", "typecheck:e2e"] },
  { id: "lint", label: "eslint", args: ["npm", "run", "lint"] },
  { id: "format", label: "prettier", args: ["npm", "run", "format:check"] },
  /* 发布清单行格式的跨语言行为测试（PowerShell sum/verify + JS 解析）。 */
  {
    id: "release-manifest",
    label: "release-manifest",
    args: ["node", "--test", "scripts/release/manifest.test.mjs"]
  },
  { id: "lint-manifest", label: "lint:manifest", args: ["npm", "run", "lint:manifest"] },
  ...LINT_GATES.map((gate) => ({ id: gate.npm, label: gate.npm, args: ["npm", "run", gate.npm] })),
  /* 工具链自身测试（scripts/lib/*.test.mjs：source / ratchet 等，此前无入口）。
     走显式 glob 而不是 `node --test scripts/lib`：Node 21+ 在 Windows 上把目录
     参数当文件执行（nodejs/node#64555），目录形式在这台机器上直接 MODULE_NOT_FOUND。
     非递归 glob 在 CI（POSIX shell 展开）与 Windows（Node 自带 glob）都能命中；
     测试文件平铺在 scripts/lib 下，新增一个 *.test.mjs 即自动纳入。 */
  { id: "test-scripts", label: "test:scripts", args: ["npm", "run", "test:scripts"] },
  /* T-17：带 coverage 跑，阈值只在 --coverage 下强制。 */
  { id: "vitest", label: "vitest+coverage", args: ["npm", "run", "test:coverage"] },
  { id: "build", label: "build", args: ["npm", "run", "build"], buildOnly: true }
];
