/* eslint-disable react-refresh/only-export-components */
/**
 * 任务栏网速条窗口的独立精简入口（taskbar-net.html；原走 index.html#taskbar-net
 * 共用主入口，为两个数字背走整套主包——stores 全家、画布、设置窗、i18n、动效）。
 *
 * 职责（对照 main.tsx 裁剪）：
 *  - 样式：只带字体/全局 token + 本窗样式（feature-taskbar-net.css）；
 *  - 水合：只水合 settings-store（网速显示选项与主题 token 所需）；不水合
 *    app-store/widget-store——本窗不渲染它们，跨窗同步里它们只作静默接收端；
 *  - 同步：SettingsSync（主题 CSS 变量）+ useCrossWindowSettingsSync（只收发
 *    state:prefs，设置窗改网速选项/主题即时生效；不再订阅 widgets/app 等
 *    整包通道）+ useWallpaperTheme（壁纸派生 token 跟随）；
 *  - 不挂：托盘事件、番茄钟心跳、通知、媒体偏好推送、双击桌面手势（均为
 *    桌面层/主窗职责）。
 *
 * E1：widget-layer 类 / 可见性闸 / reload 协议 / 崩溃兜底 / StrictMode 挂载
 * 统一走 `lib/window-bootstrap`，本文件只留自己的 CSS 列表、心跳与渲染调用。
 */
import { useEffect } from "react";
import { SettingsSync } from "./app/SettingsSync";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { TaskbarNetView } from "./features/taskbar-net/TaskbarNetView";
import { bootstrapWindow, mountWindow, useWindowHydration } from "./lib/window-bootstrap";
import { taskbarNetHeartbeat } from "./lib/taskbar-net";
import { isTauri } from "./lib/tauri";
import "./styles/fonts.css";
import "./styles/global.css";
/* P3-56：组件层必须排在 effects 之前（tokens → base → component → effects）。
   此前 feature-taskbar-net.css 写在 animations 之后，状态动画会被组件规则压住。 */
import "./styles/feature-taskbar-net.css";
/* N-6/N-20（审查第二轮）：动效令牌面（--ease-* / --dur-* 派生链）定义在
   feature-animations.css，vite 多入口不共享 CSS——不加载则本窗动效时长
   恒吃回退字面量、速度三档失效。规则限定在本窗不存在的类名/fx 闸下，
   无视觉泄漏。 */
import "./styles/feature-animations.css";

/* 首帧即透明（本窗不是设置窗，保持 widget-layer 形态）+ 可见性闸 +
   reload 协议 + 崩溃兜底——共享序言。 */
bootstrapWindow({ source: "taskbar-net" });

function Root() {
  /* 设置投影：只订阅 state:prefs（主题/网速选项）。此前挂完整
     useCrossWindowSync，为两个数字背走 app/habits/pomodoro 全通道接收 +
     三方合并。 */
  useWindowHydration("taskbar-net");
  /* P2-11 存活心跳：挂载即首跳 + 5s 周跳。Rust 贴靠线程据此区分「页面活着」
     与「白屏/脚本崩了」——后者关窗重建（有界），杜绝全透明空窗常态压在
     任务栏上。失败静默（非 Tauri/命令暂不可用时只是没有心跳）。 */
  useEffect(() => {
    if (!isTauri()) return;
    const beat = () => void taskbarNetHeartbeat().catch(() => {});
    beat();
    const id = window.setInterval(beat, 5_000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <>
      <SettingsSync />
      <ErrorBoundary>
        <TaskbarNetView />
      </ErrorBoundary>
    </>
  );
}

mountWindow(Root);
