#!/usr/bin/env node
/**
 * 本地 CI 等价链（E-1）：与 .github/workflows/ci.yml 的 frontend + backend
 * 两个 job 逐步对齐的顺序执行器。仓库当前没有 git 远端——ci.yml 的
 * push/PR 触发从未真实运行过，「CI 绿灯」只是纸面能力；在配置远端并完成
 * 首次推送之前，提交前请跑 `npm run ci:local` 获得同等保证。
 *
 * 与 ci.yml 的对应关系：
 *  - frontend job 的步骤由 scripts/lib/lint-gates 的 PIPELINE_STEPS 单一描述
 *    （run-local-ci 执行同一份有序表；check-lint-manifest 断言 ci.yml 同序同量）
 *    · 棘轮基线核验在 CI 里的比较基准是「本次变更之前的提交」（PR = base 分支，
 *      push = github.event.before；checkout 用 fetch-depth: 0 保证它在本地），
 *      本地运行本脚本时基准默认 HEAD（见下方 diffBase）。
 *  - backend job 的 fmt/clippy/test/workspace crate/绑定漂移门 → --backend（默认开）
 *  - build（vite build）较慢且门禁价值与前述重复度高 → --build 显式开启
 *
 * 任一步骤失败立即以非零码退出（与 CI 的 fail-fast job 语义一致）。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { PIPELINE_STEPS } from "./lib/lint-gates.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const skipFrontend = argv.includes("--no-frontend");
const skipBackend = argv.includes("--no-backend");
const withBuild = argv.includes("--build");
/* P3-25：只跑棘轮基线核验就退出——ci.yml 用它做「基线只减不增」的独立步骤
   （PR 面与 push 面都跑：PR 面基准 = base 分支，push 面基准 = event.before；
   本地默认仍在全链开头跑同一函数，基准为 HEAD）。 */
const baselineOnly = argv.includes("--baseline-only");
/** 棘轮 diff 的比对基准。
 *  本地默认 `HEAD`（工作树相对最近一次提交）；CI 显式传 `--diff-base=`：
 *   - PR 面：base 分支（`origin/<base>` 或浅取后的 `FETCH_HEAD`）；
 *   - push 面：`github.event.before`（本次 push 前的分支 tip）——此前 push 面
 *     没有基准、退化为 HEAD，提交里放宽基线在 push 后无人发现，故与 ci.yml 同步
 *     改为按 before 比对；新分支的全零 SHA 由 ci.yml 忽略并按 HEAD 口径处理。
 *  基准不可用（rev 不存在 / 不是本仓库对象）时 `git diff` 失败 → 本函数
 *  fail-closed 报错，不会静默退回 HEAD。 */
const diffBase = (argv.find((a) => a.startsWith("--diff-base=")) ?? "--diff-base=HEAD").slice("--diff-base=".length);

/**
 * [步骤名, cwd, 命令行]；cwd 相对仓库根。
 * 前端步骤全部来自 scripts/lib/lint-gates 的 PIPELINE_STEPS——新增/重排步骤
 * 只改那一处，ci.yml 由 check-lint-manifest 断言同序同量。
 */
const steps = [];
if (!skipFrontend) {
  for (const step of PIPELINE_STEPS) {
    if (step.buildOnly && !withBuild) continue;
    steps.push([step.label, ".", step.args]);
  }
}
if (!skipBackend) {
  const cargo = process.platform === "win32" ? "cargo.exe" : "cargo";
  if (!existsSync(path.join(root, "src-tauri", "Cargo.toml"))) {
    console.error("[ci:local] src-tauri/Cargo.toml 不存在，跳过 backend（用 --no-backend 显式关闭）");
  } else {
    steps.push(
      ["cargo fmt --check", "src-tauri", [cargo, "fmt", "--check"]],
      ["cargo build release hosts (resources)", "src-tauri", [cargo, "build", "--release", "-p", "vela-hosts"]],
      ["cargo clippy (root)", "src-tauri", [cargo, "clippy", "--all-targets", "--", "-D", "warnings"]],
      [
        "cargo clippy (workspace crates)",
        "src-tauri",
        [
          cargo,
          "clippy",
          "--all-targets",
          "-p",
          "velatap",
          "-p",
          "taskbar_common",
          "-p",
          "vela-symbolize",
          "-p",
          "host_protocol",
          "-p",
          "vela-hosts",
          "--",
          "-D",
          "warnings"
        ]
      ],
      ["cargo test (root)", "src-tauri", [cargo, "test", "--lib"]],
      [
        "cargo test (workspace crates)",
        "src-tauri",
        [
          cargo,
          "test",
          "--lib",
          "-p",
          "velatap",
          "-p",
          "taskbar_common",
          "-p",
          "vela-symbolize",
          "-p",
          "host_protocol",
          "-p",
          "vela-hosts"
        ]
      ]
    );
  }
}

if (steps.length === 0 && !baselineOnly) {
  console.error("[ci:local] 没有可执行步骤（frontend/backend 均被关闭）");
  process.exit(1);
}

/* P3-25（2026-10-25 复审第二轮）：棘轮基线「只减不增」的 diff 校验。
   各脚本内的 `--init-baseline` 后门已在源头堵死（基线文件存在即拒绝，含
   `--force`），这里再加一道：**手工编辑/新建基线文件**也不能把棘轮放宽。
   口径 = `git diff --numstat <base>` 的新增行数不得多于删除行数（JSON 数组/对象
   一条一行，行增减即条数增减）。未跟踪的基线文件只告警——首次 init 本来就
   要单独评审。与绑定漂移门同口径：git 不可用即 fail-closed。
   P3（2026-10-27）：`<base>` 由调用方决定（本地 HEAD / CI 的 PR base 分支 /
   push 的 event.before），本函数对基准只做「取不到就报错」，不做任何
   退化到 HEAD 的兜底——退化正是「提交里放宽基线看不出来」的成因。 */
const BASELINE_FILES = [
  "scripts/anim-token-baseline.json",
  "scripts/css-dead-decl-baseline.json",
  "scripts/check-silent-failures-baseline.json"
];

function checkBaselinesOnlyShrink() {
  const diff = spawnSync("git", ["diff", "--numstat", diffBase, "--", ...BASELINE_FILES], {
    cwd: root,
    encoding: "utf8"
  });
  if (diff.error) {
    return `[ci:local] 基线棘轮：git 不可用（${diff.error.message}），无法核验基线是否只减不增`;
  }
  if (diff.status !== 0) {
    return `[ci:local] 基线棘轮：git diff ${diffBase} 失败（${(diff.stderr ?? "").trim() || `exit ${diff.status}`}）——基准不可用即无法核验`;
  }
  const grown = [];
  for (const line of (diff.stdout ?? "").trim().split("\n")) {
    if (!line) continue;
    const [add, del, file] = line.split("\t");
    const a = Number(add);
    const d = Number(del);
    if (!Number.isFinite(a) || !Number.isFinite(d)) continue; // 二进制/不可计行
    if (a > d) grown.push(`${file}（+${a} / -${d}）`);
  }
  if (grown.length > 0) {
    return (
      "[ci:local] 基线棘轮被放宽：以下基线文件的新增行多于删除行（基线只减不增；" +
      "新增豁免必须走评审并手工编辑基线，不能靠重新初始化或手工加键转绿）：\n  " +
      grown.join("\n  ")
    );
  }
  const status = spawnSync("git", ["status", "--porcelain", "--", ...BASELINE_FILES], { cwd: root, encoding: "utf8" });
  if (status.error) {
    return `[ci:local] 基线棘轮：git 不可用（${status.error.message}），无法核验基线文件状态`;
  }
  const added = (status.stdout ?? "")
    .split("\n")
    .filter((l) => l.startsWith("??"))
    .map((l) => l.slice(3).trim());
  if (added.length > 0) {
    console.warn(`[ci:local] 基线棘轮：新建了基线文件（首次 init 需单独评审提交）：\n  ${added.join("\n  ")}`);
  }
  /* 删除基线在 numstat 里是「0 新增 / N 删除」，不会触发放宽判定；必须单列失败，
     否则 git rm scripts/anim-token-baseline.json 就能让裸时长/裸 ease 棘轮静默消失。 */
  const deleted = (status.stdout ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^D\s/.test(l))
    .map((l) => l.slice(1).trim());
  if (deleted.length > 0) {
    return `[ci:local] 基线棘轮：以下基线文件被删除（基线不得删除，只能收紧或走评审重建）：\n  ${deleted.join("\n  ")}`;
  }
  return null;
}

if (baselineOnly) {
  const issue = checkBaselinesOnlyShrink();
  if (issue) {
    console.error(issue);
    process.exit(1);
  }
  console.log(`[ci:local] 棘轮基线核验通过（基线只减不增，比对基准 ${diffBase}）`);
  process.exit(0);
}

if (!skipFrontend) {
  const baselineIssue = checkBaselinesOnlyShrink();
  if (baselineIssue) {
    console.error(baselineIssue);
    process.exit(1);
  }
}

let failed = 0;
const started = Date.now();
for (const [name, cwd, cmd] of steps) {
  const t0 = Date.now();
  const label = `▶ ${name}`;
  console.log(`\n${"=".repeat(60)}\n${label}\n${"=".repeat(60)}`);
  const r = spawnSync(cmd[0], cmd.slice(1), {
    cwd: path.join(root, cwd),
    stdio: "inherit",
    shell: process.platform === "win32"
  });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (r.status !== 0) {
    failed = r.status ?? 1;
    console.error(`\n✗ ${name} 失败（exit ${failed}，${secs}s）——本地等价链中止`);
    break;
  }
  console.log(`✓ ${name}（${secs}s）`);
}

const total = ((Date.now() - started) / 1000).toFixed(1);
if (failed === 0) {
  console.log(`\n[ci:local] 全部 ${steps.length} 步通过（${total}s）`);
  // 与 ci.yml 的绑定漂移门对齐：ts-rs 导出若改写了 src/types/bindings 则视为漂移。
  if (!skipBackend) {
    const st = spawnSync("git", ["diff", "--stat", "--", "src/types/bindings"], { cwd: root, encoding: "utf8" });
    /* EN-10（第七轮审查）：git 不可用（ENOENT）时 stdout 为 undefined，两道
       漂移门会静默通过——显式 fail-closed（本链其余步骤本就依赖 git 仓库）。 */
    if (st.error) {
      console.error(`[ci:local] 绑定漂移：git 不可用（${st.error.message}），无法核验绑定漂移`);
      process.exit(1);
    }
    if (st.stdout && st.stdout.trim().length > 0) {
      console.error("[ci:local] 绑定漂移：cargo test 改写了 src/types/bindings，请提交 regenerated 绑定");
      process.exit(1);
    }
    /* ZE-4（第六轮终审）：git diff 只看已跟踪文件——models.rs 新增导出类型生成
       的是 untracked 新文件，忘提交绑定的 PR 在本地与 CI 都绿灯（fresh clone
       上同样只产生 untracked，永不触发）。补 status --porcelain 非空即 fail。 */
    const untracked = spawnSync("git", ["status", "--porcelain", "--", "src/types/bindings"], {
      cwd: root,
      encoding: "utf8"
    });
    if (untracked.error) {
      console.error(`[ci:local] 绑定漂移：git 不可用（${untracked.error.message}），无法核验 untracked 绑定`);
      process.exit(1);
    }
    if (untracked.stdout && untracked.stdout.trim().length > 0) {
      console.error("[ci:local] 绑定漂移：cargo test 生成了未跟踪的绑定文件，请 git add 后提交：");
      console.error(untracked.stdout.trim());
      process.exit(1);
    }
  }
  process.exit(0);
}
process.exit(failed);
