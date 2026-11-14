# scripts/ 目录说明

门禁（lint gate）清单的**单一事实源**是 [`lib/lint-gates.mjs`](./lib/lint-gates.mjs)：
`LINT_GATES` 按执行顺序列出进链的门，`PIPELINE_STEPS` 是整条前端流水线。
`npm run lint:manifest` 会断言 `package.json` / `.github/workflows/ci.yml` 与
这份清单同序同量——**新增门禁只改这份清单 + 两处登记**，不要在文档里另抄一份。

## 目录

| 路径               | 用途                                                                   |
| ------------------ | ---------------------------------------------------------------------- |
| `check-*.mjs`      | 门禁（含 `run-*.mjs` 聚合器），全部走 `lib/gate.mjs` 的退出码/基线协议 |
| `lib/`             | 门禁共用实现（源码读取 / 粒化 ratchet / lint 清单 / i18n 词典）        |
| `release/`         | 发布链（`sum.ps1` / `verify.ps1` / 清单格式测试）                      |
| `*.ps1`            | 真机与签名（`m5-matrix.ps1` / `sign-hosts.ps1`），不进 CI 主链         |
| `*.json` / `*.txt` | 棘轮基线（只允许变小；`--init-baseline` 拒绝重建）                     |
| `archive/`         | 手动诊断 / 一次性迁移工具（**不挂门禁**，见下）                        |
| `contexts.mjs`     | 十上下文归属与依赖规则（`lint:contexts` 的数据源）                     |

## archive/（历史工具，手动运行）

这些脚本是一次性迁移或巡检工具，不在 `ci:local` / CI 任何步骤里；保留是为了
回溯改动来源与再次审计，默认不要依赖它们判定「当前是否干净」。

| 脚本                      | 用途                                                                      |
| ------------------------- | ------------------------------------------------------------------------- |
| `codemod-anim-tokens.mjs` | 裸时长 / 裸缓动曲线 → `--dur-*` / `--ease-*` 令牌（幂等，可重跑）         |
| `codemod-size-tokens.mjs` | 字号 / 圆角裸 px → `--fs-*` / `--rad-*` 令牌（一次性迁移）                |
| `scan-i18n.mjs`           | 扫描源码里的疑似裸中文（`lint:i18n` 定稿前的人工巡检）                    |
| `scan-tpl.mjs`            | 扫描模板串里的疑似裸中文（同上，按模板串口径）                            |
| `scan-unused.mjs`         | 导出零引用巡检：**词法会清空模板串导致 comment-only 假阳性**，不能当门禁  |
| `dedupe-i18n.cjs`         | i18n 跨域重复键检查（只读；`src/i18n/keys.test.ts` 已在测试内守同一契约） |
| `fix-css-mojibake.py`     | 修复 CSS 注释里的 GBK 双重编码乱码（2026-09-26 审计：存量已无可还原项）   |

归档后路径变了：脚本里的 `../lib/*` 与「仓库根」相对路径已同步修正，但日常
工作不要把它们收回仓库根——门禁与手动工具的界线要一直清楚。
