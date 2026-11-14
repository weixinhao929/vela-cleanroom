# Focus Desk E2E（WebDriver + WebView2）

对核心链路（应用启动渲染、设置窗口可达、跨窗口主题同步）与第二轮功能冒烟
做自动化回归。使用
[WebdriverIO](https://webdriver.io/) + [tauri-driver](https://tauri.app/develop/tests/webdriver/)
把 Tauri 的 WebView2 暴露为标准 WebDriver 会话。

> 穿透命中（click-through）是原生层（`src-tauri/src/widget.rs` 的低层鼠标钩子
> 与命中矩形）行为，WebDriver 无法代理 OS 级命中测试，故不在本套件覆盖。
> Rust 侧现状（E-1 纠正）：`widget.rs` 内联单测覆盖**命中矩形纯函数语义**
> （`replace_regions` 整表替换/按窗口键隔离/空数组清空 + `cursor_in_regions`
> 闭区间边界 + `widget_under_point` 置顶竞争）；钩子线程安装/卸载、WH_MOUSE_LL
> 回调与跨进程 FFI（ReadProcessMemory 桌面图标探测）仍是**无自动化覆盖**的
> 手工验证面——不要假设它们有单测守护。

## 前置条件（一次性）

1. **驱动链（tauri-driver + msedgedriver + :4444 服务）——一条命令**
   ```powershell
   # 仓库根：装/检查 tauri-driver、按本机 WebView2 Runtime 版本下载匹配的
   # msedgedriver（缓存到 %LOCALAPPDATA%\Vela-e2e\msedgedriver-<版本>）、
   # 启动 4444 服务并等待就绪。CI 的 e2e job 调用的就是这同一个脚本。
   powershell -NoProfile -ExecutionPolicy Bypass -File e2e/scripts/setup-webdriver.ps1

   # 只看解析结果（不装、不下载、不启动）
   powershell -NoProfile -ExecutionPolicy Bypass -File e2e/scripts/setup-webdriver.ps1 -DryRun
   ```
   脚本做的事与失败口径（`e2e/scripts/setup-webdriver.ps1` 是唯一实现，参数见文件头）：
   - 读 WebView2 Runtime 版本：注册表
     `HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}`
     的 `pv`（它是 Evergreen Runtime，`Get-AppxPackage` 查不到）。**版本必须与 msedgedriver
     同版本**，不匹配的症状是会话在连接阶段**挂起**而不是报错。
   - 缺 `tauri-driver` 时 `cargo install tauri-driver --locked`（`-SkipInstall` 可禁止自动装）。
   - 驱动从 `https://msedgedriver.microsoft.com/<版本>/edgedriver_win64.zip` 下载
     （azureedge 端点已弃用），解压后校验 `msedgedriver.exe` 存在。
   - 端口 4444 已有 WebDriver 服务则**复用**（先探 `/status`，确认不是随便谁占着）；
     否则后台启动并轮询就绪，启动即退出会给出「多半是驱动版本不匹配」的具体原因。
   - 端口是脚本里的参数默认值（`-Port`，默认 4444，与 WebdriverIO 默认一致），不再散落。
2. **构建应用**（tauri-driver 需要可执行二进制）：
   ```sh
   cd .. && npm run tauri:build          # 产出 src-tauri/target/release/Vela.exe
   # 调试期：npm run tauri:build -- --debug（更快；产出 target/debug/）
   ```
   `wdio.conf.ts` 按 release → debug 顺序自动定位 `Vela.exe` / `focus-desk.exe`；也可用
   环境变量 `VELA_E2E_APP=<exe 路径>` 指定（相对 `e2e/` 解析）。
3. **退出本机常驻的 Vela**。应用启用 single-instance：若已有实例在跑，tauri-driver 拉起的
   新实例会把参数转发给老实例后立刻退出，会话连不上或连到错误实例。配置会在启动前检查
   并快速失败；设 `VELA_E2E_KILL=1` 才允许自动结束常驻实例（会丢未落盘的防抖状态）。

## 运行

```sh
npm install                 # e2e/ 目录：安装 webdriverio 等
# 终端 1（仓库根）：驱动链一键就位（等价于上面第 1 条）
powershell -NoProfile -ExecutionPolicy Bypass -File e2e/scripts/setup-webdriver.ps1
npm run test                # 终端 2（e2e/ 目录）：运行 E2E（等价于仓库根 `npm run test:e2e`）
```

### 本机实跑备忘

- 驱动版本**不要手工挑**：脚本按注册表里的 WebView2 Runtime 版本下载，缓存目录形如
  `%LOCALAPPDATA%\Vela-e2e\msedgedriver-<版本>\`，并在同目录写 `version.txt` 作为复用戳。
  Runtime 升级后重跑脚本即自动换新驱动（旧目录可手工删）。
- `~/.cargo/bin` 里若留着过期版本的 `msedgedriver.exe`，不会影响本脚本（它把匹配目录
  **前置**到 PATH）；但手工起 `npx tauri-driver` 时仍会按 PATH 找到旧驱动 —— 优先用脚本。
- 跑之前先退出常驻 Vela（见上第 3 条；配置的常驻实例守卫会快速失败提醒）。

## 覆盖场景

| 用例                     | 说明                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 应用启动渲染主 widget 层 | 验证没有启动崩溃、`.widget-canvas` 节点存在                                                                                                                                                      |
| 设置窗口可达             | 验证 settings 窗口可作为独立 WebDriver 目标切换                                                                                                                                                  |
| 跨窗口同步               | 设置窗口先切「深色」再切「浅色」→ 主窗口 `data-theme` 依次为 `glass` / `light`；结束后恢复原值。双向切换 + 精确值，不依赖上次运行留下的持久化主题                                                |
| 布局跨窗收敛（E2E-1）    | 设置窗重命名时钟实例 → 桌面层编辑态卡片的 `aria-label` 跟随；新增实例删除、既有实例恢复默认名。覆盖 `layout_apply_instances` → `state:layout` 的落盘与跨窗投影路径（M3 起不再有 `sync:widgets`） |

**第二轮新增功能冒烟**（存在性容错，见下方「注意」）：

| 用例               | 说明                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| 回收站小组件空态   | 画布上有回收站实例时，`.recycle-empty` 可见                                                           |
| 今日概览可挂载     | `.today-overview` 存在时，日期标题区块可见                                                            |
| 课表导出入口       | `.tt-mini-btn[title*="xlsx"]` 存在时，title 含 `xlsx`（裸 `.tt-mini-btn` 取到的是「重命名方案」按钮） |
| 更新页下载安装入口 | 检测到新版本时，`.tm-update-dl` 文案含「下载并安装」                                                  |

**覆盖缺口（2026-10-24）**：应用 Dock 栏 / 组件环绕球 / 启动台目前由 Vitest（`AppDockShell` / `ShelfShell` / `LauncherView`）覆盖，任务栏折叠由 Rust 单测（`taskbar/autohide`）覆盖；E2E 尚无对应用例。新增这些入口或改动窗口 label 时，需同步本表与 `wdio.conf.ts` 的窗口匹配规则。

## 窗口定位

widget 窗口每显示器一个，label 为 `widget-{slot}`，**OS 窗口标题**是
`"Vela Widgets"`（`src-tauri/src/monitor.rs` `create_widget_window`）。但
`browser.switchWindow()` 匹配的是 WebDriver 看到的**文档标题 / URL / 窗口名**，
WebView 文档标题来自 `index.html` 的 `<title>Vela</title>`——两个窗口标题相同，
按 `"Vela Widgets"` 切换会一直等不到窗口。故用例与 `wdio.conf.ts` 的
`beforeTest` 一律按 URL 定位：

- widget 层：`/index\.html#screen=/`（多显示器时命中第一个匹配窗口）；
- 设置窗：`/settings/`（`index.html#/settings`）。

这条口径覆盖 `core-flows.e2e.ts`、`layout-sync.e2e.ts` 与 `beforeTest`；新增
spec 不要再按标题切换。

## 数据沙盒（FL-05）

测试实例与本机安装版共用 identifier（`com.cleanroom.focusdesk`），因此共用
`%APPDATA%\com.cleanroom.focusdesk`（SQLite / backups / clip / gallery）与
`%LOCALAPPDATA%\com.cleanroom.focusdesk\EBWebView`（WebView2 profile + localStorage）。
跑一次 e2e 会改掉自己的小组件布局与主题——这是 FL-05 记的「共用用户数据」。

`wdio.conf.ts` 现在在 `onPrepare` / `onComplete` 里做**整目录换出/换入**：

1. 先跑常驻实例守卫（实例在跑会占住 DB 与 profile，改名必失败）。
2. 把上面两个目录（含 `-dev` 变体）改名为 `<dir>.e2e-backup`，再建同名空目录。
3. 应用这次面对的是**全新空数据目录**（首启布局 + 空 WebView2 profile）。
4. 跑完删掉 e2e 产生的目录，把 `.e2e-backup` 改回原名——真实数据零改动。
5. 若上次异常退出留下 `.e2e-backup`，下一次 `onPrepare` 会先**自动回滚**
   （删掉残缺目录 → 备份改回原名）再重新换出。

为什么不用环境变量重定向：Tauri 的 `app_data_dir()` 走 Windows Known Folder API，
不读 `%APPDATA%` 环境变量，换目录需要改 Rust（本批次不动 Rust）。整目录换出与
「路径怎么算」无关，是本仓库能做的最小侵入方案。

逃生开关：`VELA_E2E_NO_SANDBOX=1 npm test` 会跳过沙盒（仅调试沙盒自身时用，
会重新污染本机数据）。

## 类型检查（FL-05）

`e2e/` 不在任何 `tsconfig` 的 include 里，`tsc -b` 完全看不到它——spec 的正确性
此前只能靠真跑（而真跑要 90 分钟的 release 构建）。

**顺序硬约束（P1-03，2026-10-25 复审）：本地必须先装 e2e 依赖再跑 typecheck。**
`tsconfig.json` 的 `types` 是 `["node", "@wdio/globals/types", "@wdio/mocha-framework"]`，
其中两项只存在于 `e2e/node_modules/@wdio/`；跳过安装直接跑会得到
`TS2688 Cannot find type definition file for '@wdio/globals/types'`
（本机「绿」只是因为历史遗留的 `e2e/node_modules`，fresh clone / CI runner 必红）。

```sh
# 仓库根（推荐，与 ci.yml 同序）
npm --prefix e2e ci --no-save   # 1. 只装 e2e 依赖拿 @wdio 类型（不跑 WebDriver）
npm run typecheck:e2e           # 2. tsc -p e2e/tsconfig.json --noEmit

# 或进 e2e/ 目录（等价；tsc 复用仓库根的 typescript——e2e 自身不装 typescript）
cd e2e && npm ci --no-save && npm run typecheck
```

注意：根 `npm run check` 现在**只做 `tsc -b`**（app + node references），不再包含
e2e 类型检查——所以它在干净 clone 上不依赖 `e2e/node_modules`，也就不会第一步就红。
e2e 的类型面由上面的独立入口、CI 与 `npm run ci:local` 覆盖。

CI 的 `frontend` job 在装完 e2e 依赖（`npm --prefix e2e ci --no-save`）之后才跑
`npm --prefix e2e run typecheck`，**PR 上阻断**（秒级，不需要二进制）；
`scripts/run-local-ci.mjs` 同序对齐（e2e deps → `npm run typecheck:e2e`）。
本批次接入时它立刻抓到一处真错误：`taskbar.e2e.ts` 里 `(await $$(...)).length`
在 wdio v9 的类型下是 `Promise<number>`，比较运算永远编译不过。

## 注意

- 用例依赖真实 Tauri 运行时（`isTauri()` 守卫），浏览器模式无法运行。
- 改动了设置页 DOM 选择器后，需同步更新 `specs/core-flows.e2e.ts` 里的选择器。
- **套件清单（2026-11-06）**：`core-flows` / `focus-sync` / `layout-sync` /
  `shared-api` / `taskbar` 五个 spec。`focus-sync.e2e.ts` 是 M6 的退出证据：
  设置窗改「专注时长」→ 桌面番茄钟的「目标 N 分钟」与剩余时间经 `state:focus`
  收敛；`layout-sync.e2e.ts` 对应 `state:layout`。
- **用 debug 二进制跑**：`npm run tauri:build -- --debug` 后设
  `VELA_E2E_APP=../src-tauri/target/debug/focus-desk.exe`。不设时
  `resolveApplication()` 会优先挑 `target/release` 里的旧 exe（很容易过期）；
  另外直接 `cargo build` 的 debug 包会按 `devUrl` 加载 `localhost:1420`，
  没起 vite 就是错误页——必须走 `tauri build --debug`（内嵌 `dist`）。
- **完整套件的本地并发限制（2026-11-05）**：wdio 9.30.1 在本地仍会按 spec 文件
  起多个 worker，而 Vela 是单实例应用，多个会话会抢同一个数据目录 / SQLite。
  完整套件请用 `npx wdio run ./wdio.conf.ts --spec ./specs/<name>.e2e.ts` 逐个跑；
  本轮 `layout-sync.e2e.ts` 已按此口径实跑通过。runner 串行化另立批次。
- **已接入 CI**（N-10，2026-10-07 接入；FL-05，2026-10-24 转硬门禁）：ci.yml 的
  e2e job 走 nightly 定时（UTC 20:00）+ workflow_dispatch 手动触发，job 内的驱动链
  前置只有一步——调用 `e2e/scripts/setup-webdriver.ps1`（tauri-driver → 按注册表读
  WebView2 Runtime 版本下载匹配 msedgedriver → 4444 服务），与本地手跑同源；
  脚本失败即 job 失败，不会退化成「连不上驱动」的测试噪音。`Run e2e` 步骤**已去掉
  continue-on-error**：失败即 job 失败。push/PR 不触发 e2e 本体（release 构建太重），
  但 PR 上有 e2e 类型检查阻断（见上节）。本地手跑入口不变：仓库根 `npm run test:e2e`。
- 数据面已隔离（见「数据沙盒」）：可以在有重要本地数据的机器上跑，真实数据会被
  换出并在结束后换回。
- **已知局限**：第二组 4 例用 `if (await el.isExisting())` 做存在性容错——画布上
  没有对应小组件实例时用例直接通过（空断言）。要让它们真正守护回归，需要在
  启动前预置含这些小组件的布局夹具（fixture），目前尚未落地（沙盒后的首启布局
  恰好让这类「存在性容错」更容易空跑，夹具更值得做）。
- 2026-09-14 修正了窗口 title（原 `"main"`，实际无此窗口）与画布选择器
  （原 `#widget-canvas`，实际为 className）。
- 2026-09-18 修正：`tauri:options` 由 v1 时代的 `applicationId` 改为 tauri-driver 2.x
  识别的 `application`（可执行文件路径）——旧键会被静默忽略，拉起的是 Edge 浏览器本体；
  主题用例改双向切换 + 精确值（旧写法第二次运行必然失败）；删除 v9 已不读取的
  `autoCompileOpts` 与打包会话无意义的 `baseUrl`；增加常驻实例守卫。本机无 tauri-driver
  与匹配的 msedgedriver，改动为静态核对，待人工实跑验证。
- 2026-09-27 复核（静态核对，未实跑）：套件仍仅 `specs/core-flows.e2e.ts` 一个 spec
  （`wdio.conf.ts` 以 `./specs/**/*.e2e.ts` 匹配）；`VELA_E2E_APP`（相对 `e2e/` 解析）、
  `VELA_E2E_KILL=1` 常驻实例守卫、release → debug 二进制定位、窗口 title/URL 定位、
  覆盖场景断言（含冒烟组 4 例的存在性容错写法）均与 `wdio.conf.ts` /
  `core-flows.e2e.ts` 当前实现一致；`.github/workflows/ci.yml` 的 e2e job
  （nightly + dispatch，N-10 批接入）尚未在真实 runner 上跑通首轮——驱动链
  步骤按本文档前置条件编写，待首次 nightly 验证。
- 2026-11-04 驱动链前置收敛为 `e2e/scripts/setup-webdriver.ps1`（本地与 CI 同源）。
  已在本机真实跑通：读取 WebView2 Runtime 156.0.4314.58 → 下载同版本 msedgedriver →
  启动 4444 并轮询 `/status` 就绪；重跑走「缓存复用 + 端口复用」两条分支；
  `-DryRun` 不产生任何副作用。**未实跑**的部分：GitHub runner 上的首次 nightly
  （本机无法复现 runner 的 clean 环境），以及整轮 `npm run test:e2e` 用例本体
  （需先 `npm run tauri:build` 出二进制，本次不改业务源码故未构建）。
