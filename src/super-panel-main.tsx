/* eslint-disable react-refresh/only-export-components */
/**
 * 超级面板窗的独立精简入口（super-panel.html；C-10，对照 taskbar-net.html
 * 模式）。原走 index.html#super-panel 共用主入口——长按右键取词到面板可见
 * 的链路里塞进了 3.5 万行 CSS 大头 + 双 store 水合 + 全部全局 handler。
 *
 * 职责（对照 main.tsx 裁剪）：
 *  - 样式：字体/全局 token + SuperPanelView 自带的 super-panel.css；
 *  - 水合：只水合 settings-store（主题 token / 语言）；搜索引擎等面板选项
 *    由 SuperPanelView 直读 localStorage（loadSpotlightSettings）；
 *  - 同步：SettingsSync + useCrossWindowSettingsSync + useWallpaperTheme；
 *  - 渲染宿主：ToastHost + PromptDialogHost（面板动作的结果提示与「移入
 *    回收站」确认框的 resolve 都靠它们，P1-13）；
 *  - 不挂：托盘事件、番茄钟心跳、通知、跨窗 widgets/app 通道、layer-fade。
 * 窗口为 Rust 复用型（失焦 hide 不销毁），本入口常驻但零轮询。
 *
 * E1：widget-layer 类 / 可见性闸 / reload 协议 / 崩溃兜底 / StrictMode 挂载
 * 统一走 `lib/window-bootstrap`，本文件只留自己的 CSS 列表与渲染调用。
 */
import { SettingsSync } from "./app/SettingsSync";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { PromptDialogHost } from "./components/PromptDialog";
import { ToastHost } from "./components/ToastHost";
import { SuperPanelView } from "./features/super-panel/SuperPanelView";
import { bootstrapWindow, mountWindow, useWindowHydration } from "./lib/window-bootstrap";
import "./styles/fonts.css";
import "./styles/global.css";
/* N-6/N-20（审查第二轮）：动效令牌面（--ease-* / --dur-* 派生链）定义在
   feature-animations.css，vite 多入口不共享 CSS——不加载则本窗动效时长
   恒吃回退字面量、速度三档失效。规则限定在本窗不存在的类名/fx 闸下，
   无视觉泄漏。 */
import "./styles/feature-animations.css";

/* 首帧即透明（面板底色由 super-panel.css 自绘）+ 可见性闸 + reload 协议 +
   崩溃兜底——共享序言。 */
bootstrapWindow({ source: "super-panel" });

function Root() {
  // 面板是复用型瞬时窗：默认主题先上，DB 值到达后重应用；就绪握手
  // （show）由 SuperPanelView 在补拉载荷完成后自己掌握。
  useWindowHydration("super-panel");
  return (
    <>
      <SettingsSync />
      {/* P1-13（2026-10-26 全局审查）：面板动作面（palette-payload 的
          buildPayloadCommands）会 pushAppToast / await confirmDialog，两者的
          渲染宿主此前只挂在主窗（App.tsx）与 launcher/snip 精简入口——本窗
          一条都没挂，于是「移入回收站」的确认框 Promise 永不 settle（连
          delete_to_recycle_bin 都走不到），toast 全部落进无监听的队列。
          样式随组件走（ToastHost → feature-toast.css），不额外背整份 widget
          样式；PromptDialog 用 global.css 的 fd-prompt-* 既有样式。 */}
      <ToastHost />
      <PromptDialogHost />
      <ErrorBoundary>
        {/* localStoresReady=false（P1-14 / Wave 2）：本入口不水合 app-store，
            任务表在本窗是空表——addTask 在 localStorage 后端会以空表整表覆盖
            用户数据，SQLite 后端的 `add_task` 又被 `require_trusted` 拒（本窗
            不在该名单）。动作层据此改为明确提示而不是静默失败。「加入快捷方式
            组件」已不再依赖水合：palette-payload 从跨窗共享的布局键只读解析
            目标实例（无水合 = 无整表回填风险）。 */}
        <SuperPanelView localStoresReady={false} />
      </ErrorBoundary>
    </>
  );
}

mountWindow(Root);
