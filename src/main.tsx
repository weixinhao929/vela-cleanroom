/* eslint-disable react-refresh/only-export-components */
/**
 * 应用启动入口（多窗口共用：小组件主窗 / 设置窗 #/settings / 速记窗）。
 *
 * 职责：① 按窗口 hash 分包加载样式（设置窗不背负小组件层 CSS）；
 * ② 标记主小组件窗（`resolvePrimaryWidget`，水合期需要的异步路径另行 await）；
 * ③ Root 组件并行水合（app-store → settings-store）并带 4s 安全网，
 *    防止慢/挂起的水合把界面永远卡在闪屏。
 *
 * R4-12：首帧透明层 / 可见性闸 / reload 协议 / layer-fade / 崩溃兜底 /
 * StrictMode+ErrorBoundary 挂载统一走 `lib/window-bootstrap`（与五个卫星入口
 * 同一份），差异（设置窗与速记窗不挂透明层）由 bootstrap 选项表达。
 */
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { App } from "./app/App";
import { invoke, isTauri, resolvePrimaryWidget } from "./lib/tauri";
import { hydrateApp } from "./store/app-store";
import { hydrateSettingsFromBackend } from "./store/settings-store";
import { markBoot } from "./lib/boot-profile";
import { bootstrapWindow, mountWindow } from "./lib/window-bootstrap";
import { useSafeTimeout } from "./lib/use-safe-timeout";
import { resolveWindowKind } from "./app/window-kind";
/* ── 样式分包：所有窗口共享的基础样式静态加载；窗口专属样式按上下文
   动态 import（Vite 会拆成独立 chunk）。设置窗口不再背负小组件层的
   feature-*.css，也不再加载 widget.css（290KB 组件样式，R4 分层后整块
   移进桌面层窗口）——设置窗首帧 CSS 载荷因此少约 342KB。
   rb.css（设置页动效）随 SettingsView chunk、command-palette.css 随命令
   面板 chunk 走，不再由所有窗口静态背负。另有组件附带范式（X-3/X-17，
   第五轮审查修复）：rb-spec.css 随 rb.tsx（两窗共享 Segmented）、
   mini-md.css 随 mini-md.tsx（设置窗更新页与桌面便签共用）、
   gallery-drift.css 随 GalleryWidget chunk。 */
import "./styles/fonts.css";
import "./styles/global.css";
import "./styles/feature-context-menu.css";
/* POLISH 打磨包（滑条 v2 / 曲线编辑器 / 快捷键速查表）：两窗共用，静态加载。
   R4：放在 effects 层之前——层序契约是 tokens → base → component → effects，
   与 feature-animations / feature-fx 无同属性声明（只共享 .tm-toggle-wrap 的
   互不相交属性），换序不影响渲染，但让「组件在动效前」这条契约可被门禁校验。 */
import "./styles/feature-polish.css";
import "./styles/feature-animations.css";
import "./styles/feature-fx.css";

// 按窗口按需加载的样式 chunk。此前 `void import(...)` 不等待：设置窗的
// SettingsView 懒 chunk 与 settings.css 并行到达，JS 先到即渲染出无样式首帧。
// 这里把加载 promise 交给 Root 的 ready 门控一并等待（4s 兜底仍在）。
// 桌面层窗口走单条清单 widget-window.css（@import 顺序即层叠；清单条数与
// 顺序的唯一真源是 scripts/check-css-layers.mjs 的 WINDOW_MANIFEST，此处不记条数）；
// 截图 / 取词 / 全屏等瞬时小窗不等 chunk（拖慢「按键到可见」），速记窗例外——
// 它整块样式在 widgets/panels.css 里（P1-12，见 WINDOW_CSS），必须等。
// T-1（第三轮审查修复）：feature-views.css 的 15 个类（tm-widget-list /
// widget-picker-overlay 等）只被设置窗的懒块消费（ViewPages / widget-configs），
// 此前挂在 widget 分支导致设置窗整块裸样式。随 settings.css 一并在设置窗加载。
/* FF-05：chunk 加载也属于「本入口初始化」，只在 bootstrap() 里发起——重定向
   入口不该为即将销毁的文档拉一份 widget-window.css。Root 读这个模块级变量。 */
let windowCssReady: Promise<unknown> = Promise.resolve();

/* ── 窗口 → 动态样式清单（P1-12）──
   specifier 是相对本入口的路径；`CSS_LOADERS` 是「specifier → 静态可分析的
   import()」表（Vite 只认字面量 import，所以必须逐条列，不能拼路径）。
   拆成「清单 + 装载器」两层是为了让单测能断言落点（见 main.test.ts）：此前
   `#quick-note` 落在三元表达式的 else 分支（`Promise.resolve()`），速记窗
   整块 `.quick-note*` 样式（styles/widget/panels.css）不加载，窗口裸奔。
   不另拆 quick-note.css：styles/widget/ 下的分片必须进 check-css-layers 的
   COMPONENT_PARTS 与聚合器，为一个瞬时窗改门禁不划算（panels.css 本就是
   「桌面层组件分片」，速记窗按窗型单独取用即可）。 */
const WINDOW_CSS: Record<"settings" | "quick-note" | "widget", string[]> = {
  settings: ["./styles/settings.css", "./styles/feature-views.css"],
  "quick-note": ["./styles/widget/panels.css"],
  widget: ["./styles/widget-window.css"]
};

const CSS_LOADERS: Record<string, () => Promise<unknown>> = {
  "./styles/settings.css": () => import("./styles/settings.css"),
  "./styles/feature-views.css": () => import("./styles/feature-views.css"),
  "./styles/widget/panels.css": () => import("./styles/widget/panels.css"),
  "./styles/widget-window.css": () => import("./styles/widget-window.css")
};

/**
 * 当前窗口需要加载的样式 chunk（纯函数，便于单测固定落点）。
 *
 * @param hash - `window.location.hash`。
 * @returns 相对本入口的 CSS specifier 列表；空数组 = 瞬时小窗无需额外样式。
 */
export function windowCssSpecifiers(hash: string): string[] {
  if (hash === "#/settings") return WINDOW_CSS.settings;
  if (hash === "#quick-note") return WINDOW_CSS["quick-note"];
  return resolveWindowKind() === "widget" ? WINDOW_CSS.widget : [];
}

/**
 * 按窗型装载样式 chunk（清单里缺装载器 = 编码错误，返回 rejected promise 让
 * bootstrap 的 catch 留下证据，而不是静默少一份样式）。
 *
 * @param hash - `window.location.hash`。
 * @returns 全部 chunk 到位后 resolve。
 */
export function loadWindowCss(hash: string): Promise<unknown> {
  return Promise.all(
    windowCssSpecifiers(hash).map(
      (spec) => CSS_LOADERS[spec]?.() ?? Promise.reject(new Error(`[Vela] missing css loader: ${spec}`))
    )
  );
}

// 冷启动第一个打点：bundle 已下载并开始执行。此前的耗时（进程创建、
// WebView2 初始化、HTML/JS 下载与解析）都体现在这个数值本身里。
markBoot("script-eval");

/**
 * 旧 hash 入口的重定向目标（F8 双入口收敛 / C-10 卫星窗精简入口）。
 *
 * #taskbar-net / #snip / #super-panel / #fullscreen* 都已被 vite 多页的独立
 * html 取代（dev/build 均可达；Rust 建窗也直连新入口），这里兜住浏览器开发
 * 与旧链接。#fullscreen 的整段 hash（含 `kind=xx`）原样带过去，
 * FullscreenView 靠它解析模式。
 *
 * @param hash - `window.location.hash`。
 * @returns 目标 URL；`null` = 当前入口无需重定向。
 */
export function legacyEntryTarget(hash: string): string | null {
  if (hash === "#taskbar-net") return "taskbar-net.html";
  if (hash === "#snip") return "snip.html";
  if (hash === "#super-panel") return "super-panel.html";
  if (hash.startsWith("#fullscreen")) return `fullscreen.html${hash}`;
  return null;
}

/* FF-05：重定向必须在**任何水合 / 挂载之前**判定并短路。
   `location.replace` 只是排队导航——当前文档会继续执行到底。此前紧随其后的
   `resolvePrimaryWidget`、`installAppVisibilityGate`、layer-fade 动态导入与
   `createRoot().render` 全部照常跑，Root 的 effect 还会 hydrateApp /
   hydrateSettingsFromDb（含一次性迁移写）。也就是说：旧 hash 打开的精简窗会
   在**即将被销毁的文档里**跑一遍完整桌面层水合，迁移还可能被中断，然后目标
   入口再跑一遍。现在整段初始化都收进 bootstrap()，重定向后不再进入。 */
const legacyTarget = legacyEntryTarget(window.location.hash);
if (legacyTarget) window.location.replace(legacyTarget);

/**
 * 本入口的全部副作用初始化（FF-05 拆分出来，重定向入口不再进入）。
 *
 * 顺序即契约：样式 chunk 与 body 类（首帧透明）必须在 React 挂载之前。
 * 除「样式清单 / 主窗标记 / 水合门控」外，其余序言（透明层 / 可见性闸 /
 * reload 协议 / layer-fade / 崩溃兜底 / StrictMode 挂载）与五个卫星入口同走
 * `lib/window-bootstrap`（R4-12）；崩溃来源前缀因此从 `global` 改为 `widget`
 * （设置页诊断区不按 source 过滤，无需保留旧名）。
 */
function bootstrap(): void {
  /* P1-12：样式 chunk 按窗型选择（清单见 WINDOW_CSS）。速记窗（#quick-note）
     此前落到 else 分支 = 零样式：`.quick-note*` 全在 widgets/panels.css 里，
     而它只随 widget-window.css 进桌面层窗口。Root 的 ready 门控会 await 这个
     promise，所以速记窗的挂载仍然等到样式到位（4s 兜底不变）。CSS 清单必须
     留在入口：层序门禁（check-css-layers E1/E6 / check-css-tokens）读的就是
     本文件的静态 import 与逐窗映射。 */
  windowCssReady = loadWindowCss(window.location.hash);
  windowCssReady.catch((err) => console.error("[Vela] window css chunk failed", err));

  /* 主小组件窗标记：启动即向 Rust 取一次并缓存（口径 = 现存 widget-* 中槽位
     最小者）。前端各处 isPrimaryWidgetWindow() 同步读该缓存，React 侧经
     usePrimaryWidgetWindow() 订阅重渲。此前写死 "widget-0"，而槽位映射按
     显示器设备名持久化——没有显示器落在 slot 0 的机器只建 widget-N，整族
     单例职责（番茄钟主时钟 / 通知留档 / 托盘事件 / 外部日程落盘）静默停摆。
     与 React 挂载并行；水合期需要它的异步路径另行 await（见 app-store）。 */
  void resolvePrimaryWidget();

  /* 首帧透明层由 bootstrap 在 React 挂载前同步挂上：设置窗（hash `#/settings`）
     保留正常的不透明 app 底色，桌面覆盖窗必须从第一帧起透明，否则水合期会像
     一块实色面板盖住桌面。
     Q-33（第四轮审查修复）：速记窗（#quick-note）从两级类中一并排除——它是
     不透明固定窗（QuickNoteView 100vh 铺满 + paper-solid 实底），既不需要
     「桌面覆盖层」的透明/overflow:hidden 语义，也不该吃 body 级文字极性镜像
     token（theme-engine：设置窗/速记窗保持基准 token）。此前同步挂类后只在
     App effect 里摘 body 级（useEffect 首帧后），html 级终身残留 + 首帧短暂
     吃错 token 档闪色。
     同一条判据也决定装不装 layer-fade：Rust toggle_widget_layer 隐藏前发
     layer:fade-out、显示后发 layer:fade-in，只对 widget-N 标签广播。 */
  const desktopLayer = window.location.hash !== "#/settings" && window.location.hash !== "#quick-note";
  bootstrapWindow({
    source: "widget",
    layer: desktopLayer ? "widget" : "none",
    installLayerFade: desktopLayer
  });

  mountWindow(Root);

  // React 挂载调用已返回（渲染本身是异步的，此处衡量的是 bundle 到挂载的开销）。
  markBoot("react-mount");
}

/**
 * Adds the Tauri-only body class. The `data-theme` attribute is owned by
 * applySettings (settings-store) so the 7 presets stay the single source of
 * truth for theming.
 */
/**
 * 挂载 Tauri 专属 body 类（is-tauri）；data-theme 由 applySettings 独占
 * 管理（7 预设为主题唯一事实来源），此处不触碰。
 *
 * @returns null（纯副作用组件）。
 */
function ThemeSync() {
  useEffect(() => {
    if (isTauri()) document.body.classList.add("is-tauri");
  }, []);
  return null;
}

/**
 * Bootstraps the app. In the Tauri runtime this hydrates the store from SQLite
 * (running the one-time localStorage migration first); in browser dev mode it
 * loads from localStorage. A minimal loading gate avoids rendering an empty
 * dashboard before data is available.
 */
/**
 * 启动根组件：串行水合数据（SQLite 迁移→app-store→settings-store；浏览器
 * 模式读 localStorage），ready 后挂载 App；闪屏在就绪后播 200ms 淡出卸载
 * （#59 crossfade）。水合失败或超 4s 均放行渲染默认状态，绝不卡死启动。
 *
 * @returns 根节点（App + 启动闪屏）。
 */
function Root() {
  const [ready, setReady] = useState(false);
  /* #59 crossfade：ready 后画布先挂载，闪屏播 200ms 淡出再卸载。 */
  const [splashGone, setSplashGone] = useState(false);
  const safeTimeout = useSafeTimeout();

  // 首帧打点：ready 变 true 后的第一次绘制即真实界面出现的时刻。
  useEffect(() => {
    if (ready) markBoot("first-paint");
  }, [ready]);

  /* 窗口就绪握手（H1/H2）：设置窗与速记窗由 Rust 侧 visible(false) 创建，
     此前 build() 返回即 show()，WebView 未加载完先以一块空影出现，经历
     「空影 → 闪屏 → 内容」三段跳变。改为首帧真正绘制后由本窗自行显示
     （用户看到的第一眼就是设计过的闪屏/内容）；Rust 侧另有 3s 超时兜底
     （windows.rs spawn_show_fallback），前端崩溃时窗口也会强制显示。
     桌面层窗口不受影响（启动即全屏，由 lib.rs 直接显示）。 */
  useEffect(() => {
    if (!ready || !isTauri()) return;
    const hash = window.location.hash;
    if (hash !== "#/settings" && hash !== "#quick-note") return;
    const raf = requestAnimationFrame(() => {
      /* P2-14：速记窗的 allow-show / allow-set-focus 已从 capability 删除
         （窗口写权限按 label 定位，被注入的最低信任窗能借此弹/抢焦点于任意
         窗口），首帧自显改走 Rust 的 self_window_action——命令只作用于调用者
         本窗。设置窗仍走本窗 API（其 capability 未收缩）。 */
      if (hash === "#quick-note") {
        void invoke("self_window_action", { action: "show" }).catch((err: unknown) =>
          console.error("[Vela] quick-note self-show failed", err)
        );
        return;
      }
      const w = getCurrentWindow();
      void w.show().catch(() => {});
      void w.setFocus().catch(() => {});
    });
    return () => cancelAnimationFrame(raf);
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    safeTimeout(() => setSplashGone(true), 240);
  }, [ready, safeTimeout]);

  useEffect(() => {
    const cancelled = { value: false };
    markBoot("hydrate-start");
    // 两路水合互不依赖（app-store / settings-store 各自独立），此前串行
    // await 把 2 个 IPC 往返叠加进首帧；样式 chunk 等待与水合并行（仅挡
    // 极端情况下的无样式首帧，失败不阻塞）。
    Promise.all([
      hydrateApp().then(() => {
        markBoot("hydrate-db");
      }),
      hydrateSettingsFromBackend().then(() => {
        markBoot("hydrate-settings");
      }),
      windowCssReady.catch(() => undefined)
    ])
      .catch((err) => console.error("[Vela] hydration failed", err))
      .finally(() => {
        if (!cancelled.value) setReady(true);
      });
    // Safety net: never block the UI on a slow/hung hydration. Render the app
    // (with defaults) so the widget layer is never stuck on the boot splash.
    safeTimeout(() => {
      if (!cancelled.value) setReady(true);
    }, 4000);
    return () => {
      cancelled.value = true;
    };
  }, [safeTimeout]);

  return (
    <>
      <ThemeSync />
      {ready && <App />}
      {!splashGone && (
        <div className={`boot-splash${ready ? " is-out" : ""}`} aria-hidden="true">
          <div className="boot-splash-inner">
            <span className="boot-splash-logo">Vela</span>
            <span className="boot-splash-dots">
              <i />
              <i />
              <i />
            </span>
          </div>
        </div>
      )}
    </>
  );
}

/* FF-05：只有「本入口就是目标入口」时才初始化。旧 hash 入口在上面已经
   发起导航——不再水合、不再挂载、不再拉 chunk。 */
if (!legacyTarget) bootstrap();
