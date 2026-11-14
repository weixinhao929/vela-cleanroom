/* eslint-disable react-refresh/only-export-components */
/**
 * 启动台窗的独立精简入口（launcher.html；对照 super-panel-main 模式）。
 *
 * 为什么不共用 index.html 主包：启动台的主路径是「点开始 → 面板立刻出现」，
 * 主包要解析整套桌面层 CSS + 双 store 水合 + 全部全局 handler，冷路径会从
 * 数百毫秒拉到一个可感知的等待。这里只保留：
 *  - 样式：字体 / 全局 token / 动效令牌 + LauncherView 自己的 launcher.css；
 *  - 水合：settings-store（语言 / 主题 / 壁纸取色）——应用清单与启动统计
 *    由 LauncherView 直读 spotlight 内核（模块级缓存 + localStorage）；
 *  - 同步：SettingsSync + 跨窗设置同步 + 壁纸主题；
 *  - 不挂：托盘事件、番茄钟心跳、通知、跨窗 widgets 通道。
 *
 * 窗口由 Rust 以 `visible(false)` 建出，本入口首帧画完再经 `launcher_ready`
 * 握手显示（同 super-panel / snip），避免透明空窗先闪一下。
 *
 * E1：widget-layer 类 / 可见性闸 / reload 协议 / 崩溃兜底 / StrictMode 挂载
 * 统一走 `lib/window-bootstrap`（五个卫星入口共用同一份序言），本文件只留
 * 自己的 CSS 列表与渲染调用。
 */
import { SettingsSync } from "./app/SettingsSync";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ToastHost } from "./components/ToastHost";
import { LauncherView } from "./features/launcher/LauncherView";
import { bootstrapWindow, mountWindow, useWindowHydration } from "./lib/window-bootstrap";
import "./styles/fonts.css";
import "./styles/global.css";
/* P3-26（2026-10-25 复审第二轮）：launcher.css 是 component 层（本窗自有盒模型 /
   表面），必须排在 effects 层之前——此前它排在 feature-animations/feature-fx
   之后，同权重选择器的胜负被层序反转（而入口层序门禁只扫 ./styles/ 下的
   import，看不见它）。 */
import "./features/launcher/launcher.css";
/* N-6/N-20（审查第二轮）：动效令牌面（--ease-* / --dur-* 派生链）定义在
   feature-animations.css，vite 多入口不共享 CSS——不加载则本窗动效时长
   恒吃回退字面量、速度三档失效。规则限定在本窗不存在的类名/fx 闸下，
   无视觉泄漏。 */
import "./styles/feature-animations.css";
import "./styles/feature-fx.css";

/* 首帧即透明（面板底色由 launcher.css 自绘）+ 可见性闸 + reload 协议 +
   崩溃兜底——共享序言，时序与逐条手写时一致（所有 import 求值之后、渲染之前）。 */
bootstrapWindow({ source: "launcher" });

function Root() {
  // 主题/语言先上默认值，DB 值到达后重应用；就绪握手由 LauncherView 掌握。
  useWindowHydration("launcher");
  return (
    <>
      <SettingsSync />
      {/* FF-13：启动失败要能看见——精简入口此前没挂 Host，pushAppToast 推了
          也没人渲染（截图入口特意挂了，这里补齐）。样式随组件走
          （ToastHost → feature-toast.css），不额外背整份 widget 样式。 */}
      <ToastHost />
      <ErrorBoundary>
        <LauncherView />
      </ErrorBoundary>
    </>
  );
}

mountWindow(Root);
