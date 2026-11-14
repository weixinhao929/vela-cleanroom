/* eslint-disable react-refresh/only-export-components */
/**
 * 全屏展示窗的独立精简入口（fullscreen.html#fullscreen&kind=xx；C-10，对照
 * taskbar-net.html 模式）。原走 index.html#fullscreen 共用主入口——投影大字
 * 钟的「按键到可见」链路里塞进了 3.5 万行 CSS 大头 + 双 store 水合 + 全部
 * 全局 handler。
 *
 * 职责（对照 main.tsx 裁剪）：
 *  - 样式：字体/全局 token + FullscreenView 自带的 fullscreen.css；
 *  - 水合：只水合 settings-store（主题 token / 语言）；时钟走 useNow、
 *    倒计时扫 localStorage、番茄钟吃 state:focus 的 pomodoroControl 快照，全不需要
 *    app-store 水合；
 *  - 同步：SettingsSync + useCrossWindowSettingsSync + useWallpaperTheme；
 *  - 不挂：托盘事件、番茄钟心跳（本窗只读展示）、通知、跨窗 widgets/app
 *    通道、layer-fade（Rust 只对 widget-N 标签广播）。
 *
 * E1：widget-layer 类 / 可见性闸 / reload 协议 / 崩溃兜底 / StrictMode 挂载
 * 统一走 `lib/window-bootstrap`，本文件只留自己的 CSS 列表与渲染调用。
 */
import { SettingsSync } from "./app/SettingsSync";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { FullscreenView } from "./features/fullscreen/FullscreenView";
import { bootstrapWindow, mountWindow, useWindowHydration } from "./lib/window-bootstrap";
import "./styles/fonts.css";
import "./styles/global.css";
/* N-6/N-20（审查第二轮）：动效令牌面（--ease-* 两族 + --dur-* 派生链）定义
   在 feature-animations.css，vite 多入口不共享 CSS——本窗此前的
   var(--ease-out) 无定义致整条 animation 简写 unset（入场/退场/爆闪全静默
   失效），--dur-fx 也恒吃回退字面量。该文件规则全部限定在 .widget-* 等本窗
   不存在的类名 / fx 闸下，加载无视觉泄漏。 */
import "./styles/feature-animations.css";

/* 首帧即透明（投影底色由 fullscreen.css 自绘）+ 可见性闸 + reload 协议 +
   崩溃兜底——共享序言。 */
bootstrapWindow({ source: "fullscreen" });

function Root() {
  // 不设 ready 门：默认主题先上，DB 值到达后重应用；就绪握手（show）
  // 由 FullscreenView 首帧后自己掌握。
  useWindowHydration("fullscreen");
  return (
    <>
      <SettingsSync />
      <ErrorBoundary>
        <FullscreenView />
      </ErrorBoundary>
    </>
  );
}

mountWindow(Root);
