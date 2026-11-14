import { execSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * WebDriverIO 配置，面向 Tauri 2 + WebView2。
 *
 * 前置条件（一次性的环境准备，见 README.md）：
 *   1. `cargo install tauri-driver`（如果 cargo 使用代理源，先加 `--registry crates-io`）
 *   2. 下载与本地 WebView2 版本匹配的 msedgedriver，放到 PATH（或 `tauri-driver --native-driver <路径>`）
 *   3. 先构建二进制：`npm run tauri:build`（或 `-- --debug`）
 *   4. 退出本机常驻的 Vela（single-instance 会把新实例的参数转发给老实例后立刻退出）
 *
 * tauri-driver 负责把 WebView2 暴露为 WebDriver 会话（browserName "wry"），
 * 并通过 `tauri:options.application`（可执行文件路径）拉起应用。
 */

const here = dirname(fileURLToPath(import.meta.url));

/**
 * 应用二进制定位。tauri-driver 2.x 的 `TauriOptions` 只有 `application` / `args` /
 * `webview_options` 三个键；v1 时代的 `applicationId` 不被识别，反序列化失败被
 * 静默吞掉，于是不会生成 `ms:edgeOptions.binary`——msedgedriver 拉起的是 Edge
 * 浏览器本体而非 Vela，`switchWindow("Vela Widgets")` 永远等不到。
 * 优先 VELA_E2E_APP；否则按 release → debug 顺序找 `tauri build` 重命名后的
 * Vela.exe 与 cargo 原名 focus-desk.exe（productName "Vela"，package "focus-desk"）。
 */
function resolveApplication(): string {
  const fromEnv = process.env.VELA_E2E_APP;
  if (fromEnv) {
    const p = resolve(here, fromEnv);
    if (!existsSync(p)) throw new Error(`VELA_E2E_APP 指向的文件不存在：${p}`);
    return p;
  }
  const candidates = [
    "../src-tauri/target/release/Vela.exe",
    "../src-tauri/target/release/focus-desk.exe",
    "../src-tauri/target/debug/Vela.exe",
    "../src-tauri/target/debug/focus-desk.exe"
  ].map((rel) => resolve(here, rel));
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      "未找到应用二进制。先在仓库根执行 `npm run tauri:build`（或 `-- --debug`），" +
        `或用 VELA_E2E_APP 指定路径。已尝试：\n${candidates.join("\n")}`
    );
  }
  return found;
}

/**
 * 单实例守卫。应用启用 tauri-plugin-single-instance：若本机已有 Vela 常驻（托盘
 * 常驻、关设置窗只是隐藏），tauri-driver 拉起的实例会把参数转发给老实例后立即
 * 退出，会话要么连不上要么连到错误实例——症状是挂起而非报错。默认发现即快速
 * 失败并给出指引；设 VELA_E2E_KILL=1 才自动结束它（会丢未落盘的防抖状态）。
 */
function guardRunningInstance(): void {
  if (process.platform !== "win32") return;
  for (const image of ["Vela.exe", "focus-desk.exe"]) {
    const out = execSync(`tasklist /FI "IMAGENAME eq ${image}" /NH`, { encoding: "utf8" });
    if (!out.toLowerCase().includes(image.toLowerCase())) continue;
    if (process.env.VELA_E2E_KILL === "1") {
      execSync(`taskkill /IM ${image} /F`, { stdio: "ignore" });
      continue;
    }
    throw new Error(`检测到正在运行的 ${image}：请先退出 Vela（托盘 → 退出），或设 VELA_E2E_KILL=1 让测试自动结束它。`);
  }
}

/**
 * 数据目录沙盒（FL-05，2026-10-24 全局审查）。
 *
 * 问题：测试实例与本机安装版共用 identifier（`com.cleanroom.focusdesk`），
 * 于是共用 `%APPDATA%\<ident>`（SQLite / backups / clip / gallery）与
 * `%LOCALAPPDATA%\<ident>\EBWebView`（WebView2 profile + localStorage）。跑一次
 * e2e 会改开发者自己的小组件布局与主题，README 只能写「别在有重要数据的机器上跑」。
 *
 * 为什么不用环境变量重定向：Tauri 的 `app_data_dir()` 走 Windows Known Folder
 * API（不读 %APPDATA% 环境变量），改 Rust 才能真换目录；本批次不动 Rust，
 * 因此改用**整目录换出/换入**：开跑前把真实目录改名成 `<dir>.e2e-backup`
 * 并建一个空目录给应用用，跑完把 e2e 产生的目录整个删掉、再把备份改回来。
 *
 * 崩溃恢复：若上次异常退出残留 `.e2e-backup`，下一次 onPrepare 先「回滚」
 * （删掉可能残缺的新目录 → 备份改回原名），再重新换出——真实数据永远不会
 * 被 e2e 覆盖，最坏情况是多跑一次回滚。
 *
 * 关闭开关：`VELA_E2E_NO_SANDBOX=1`（仅调试沙盒本身时用，会重新污染本机数据）。
 */
const DATA_DIRS = ["com.cleanroom.focusdesk", "com.cleanroom.focusdesk-dev"];

/** 沙盒覆盖的目录（不存在则跳过；两个根分别对应 DB/备份 与 WebView2 profile）。 */
function sandboxTargets(): string[] {
  if (process.platform !== "win32") return [];
  const roots = [process.env.APPDATA, process.env.LOCALAPPDATA].filter((r): r is string => Boolean(r));
  const out: string[] = [];
  for (const root of roots) for (const name of DATA_DIRS) out.push(join(root, name));
  return out;
}

const backupOf = (dir: string): string => `${dir}.e2e-backup`;

/** 删目录：Windows 上 WebView2 退出后仍可能短暂占用，带重试。 */
function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** 换出真实数据并建空目录；返回是否真的换出（未换出时 onComplete 不做换回）。
 *  导出是为了能脱离 WebDriver 单独试跑换出/换回（见 README「数据沙盒」）。 */
export function sandboxEnter(): boolean {
  if (process.env.VELA_E2E_NO_SANDBOX === "1") {
    console.warn("[e2e] VELA_E2E_NO_SANDBOX=1：跳过数据目录沙盒，本次运行会改动本机真实数据");
    return false;
  }
  const targets = sandboxTargets();
  if (targets.length === 0) return false;
  let touched = false;
  for (const dir of targets) {
    const backup = backupOf(dir);
    // 上次崩溃残留：真实数据在 backup 里，先回滚再重新换出。
    if (existsSync(backup)) {
      console.warn(`[e2e] 发现上次残留的备份，先回滚：${backup} → ${dir}`);
      removeDir(dir);
      renameSync(backup, dir);
    }
    if (!existsSync(dir)) continue;
    renameSync(dir, backup);
    mkdirSync(dir, { recursive: true });
    touched = true;
    console.log(`[e2e] 数据沙盒：${dir} → ${backup}（本次用空目录跑，结束后换回）`);
  }
  return touched;
}

/** 删除 e2e 产生的数据并换回真实数据（幂等，异常只告警不阻断收尾）。 */
export function sandboxExit(): void {
  for (const dir of sandboxTargets()) {
    const backup = backupOf(dir);
    if (!existsSync(backup)) continue; // 没换出过
    try {
      removeDir(dir);
      renameSync(backup, dir);
      console.log(`[e2e] 数据沙盒：已还原 ${dir}`);
    } catch (err) {
      console.error(
        `[e2e] 还原失败：${dir}（真实数据仍在 ${backup}，请手动把备份改回原名；下次运行也会自动回滚）：` +
          `${(err as Error).message}`
      );
    }
  }
}

// v9 的配置类型是全局命名空间 WebdriverIO.Config（@wdio/globals/types 声明）；
// 旧写法 Options.Testrunner 没有 capabilities 字段，tsc 直接报错。
export const config: WebdriverIO.Config = {
  runner: "local",
  /* 连 setup-webdriver.ps1 起的 tauri-driver（默认 4444）。不写 hostname/port
     时 WebdriverIO 会按 browserName "wry" 自己找驱动，直接报 Unknown browser
     name；显式指定后它只做纯 WebDriver 客户端，不管理驱动进程。 */
  hostname: "127.0.0.1",
  port: 4444,
  specs: ["./specs/**/*.e2e.ts"],
  exclude: [],
  /* 本地实测（2026-11-05，wdio 9.30.1）：只写这一项仍会按 spec 文件起多个
     worker，与单实例应用冲突；完整套件请用 `--spec` 逐个跑。单 spec 不受影响。 */
  maxInstances: 1,

  capabilities: [
    {
      // "tauri:options" 是 tauri-driver 的厂商扩展键，不在 WebdriverIO 的能力类型里，需断言。
      browserName: "wry",
      "tauri:options": {
        application: resolveApplication()
      }
    } as WebdriverIO.Capabilities
  ],

  logLevel: "info",
  outputDir: "./.wdio-logs",
  bail: 0,
  waitforTimeout: 10_000,
  connectionRetryTimeout: 120_000,
  connectionRetryCount: 3,

  framework: "mocha",
  mochaOpts: {
    ui: "bdd",
    timeout: 60_000
  },

  reporters: ["spec"],

  onPrepare: () => {
    // 顺序要紧：先确认没有常驻实例（否则它持有 DB/WebView2 文件，改名会失败），
    // 再做沙盒换出。
    guardRunningInstance();
    sandboxEnter();
  },

  onComplete: () => {
    sandboxExit();
  },

  // 每个用例前把焦点切回主 widget 层，避免上一个用例停留在设置窗口。
  // 注意：OS 窗口标题是 "Vela Widgets"（monitor.rs create_widget_window），但
  // WebDriver 的 switchWindow 按**文档标题 / URL / 窗口名**匹配，WebView 文档
  // 标题来自 index.html 的 `<title>Vela</title>` —— 两个窗口标题相同，只能靠
  // URL 区分（widget 层 `#screen=`，设置窗 `#/settings`）。按 OS 标题切换会一直
  // 等不到窗口。
  // 空沙盒首启的「新手引导」是模态遮罩，会拦截所有设置页点击；在回到 widget
  // 层之前统一跳过。已跳过时 `.tm-onb-skip` 不存在，无副作用。
  beforeTest: async function () {
    await browser.switchWindow(/settings/);
    const skip = await $(".tm-onb-skip");
    if (await skip.isExisting()) {
      await skip.click();
      await browser.waitUntil(async () => !(await $(".tm-onb").isDisplayed()), {
        timeout: 5000,
        timeoutMsg: "跳过新手引导后遮罩未关闭（.tm-onb 仍可见）"
      });
    }
    await browser.switchWindow(/index\.html#screen=/);
  }
};
