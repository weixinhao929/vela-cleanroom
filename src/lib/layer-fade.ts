/**
 * 层显隐淡入淡出：配合 Rust 侧 windows.rs::toggle_widget_layer 的显隐编排。
 *
 * - 隐藏：Rust 先广播 `layer:fade-out`，本模块给根节点挂 `.layer-vanishing`，
 *   body 以 --dur-fx 淡出；Rust 延迟 max(240ms, --dur-fx+40ms) 后无条件 hide
 *   （时长由 theme-engine 随速度档上报，见 windows.rs LAYER_FADE_FX_MS）——本
 *   模块不需要回执，WebView 卡死/未响应时只是退化为瞬时隐藏，绝不会藏不掉。
 * - 显示：Rust show 之后再广播 `layer:fade-in`（此时窗口呈现的是隐藏前的
 *   透明末帧），本模块挂 `.layer-revealing` 播 keyframes 从 opacity 0 淡入，
 *   播完停在基态；超时兜底摘类。
 *
 * 仅桌面层窗口安装（main.tsx）；浏览器开发模式与设置/速记窗不生效。
 * reduce-motion 不需要专门处理：全局 0.001s 压缩已让淡入淡出不可感知。
 *
 * ## 隐藏态的自愈（F9-04 / R1-05）
 *
 * 事件式写入有个前提不成立：「本窗一定收到过这对事件」。事实上有三条建窗/
 * 重载路径会产生**新文档**（图层为隐藏态时热插拔新建窗口、校准重建、
 * `app:reload-all`）——新文档没有任何 fade-out 记忆，`layerHidden` 恒 false，
 * 于是 `coveredTickGate()` 恒 false，隐藏窗口继续产帧（R1-05）；反过来，一次
 * 丢失的 `layer:fade-in` 会让 `layerHidden` 永远卡在 true，时钟与点击采集
 * 永久停摆（F9-04）。两条都是「状态只由事件推导」的必然后果，故补三个自愈
 * 入口：
 *
 * 1. 安装即查询（R1-05）：向 Rust 要一次**期望可见性**（与建窗可见性同源的
 *    `layer_want_visible`），命令名见 {@link LAYER_VISIBLE_COMMAND}；
 * 2. 隐藏期定时复核（F9-04）：每 {@link RESYNC_INTERVAL_MS} 复核一次——窗口
 *    被 Win32 hide 后定时器被节流，代价可忽略；一旦拿到「其实可见」立即摘门
 *    并补播淡入；
 * 3. 指针兜底（Rust 命令未部署时）：Win32 hide 的窗口收不到指针事件，隐藏态
 *    下收到 pointerdown 本身就是「层可见」的证据（淡出编排期靠
 *    {@link POINTER_GRACE_MS} 宽限排除），直接摘门。
 */
import { isTauri, invoke } from "./tauri";
import { animDurations } from "./durations";
import { isLayerHidden, setLayerHidden } from "./occlusion";

/**
 * 与 Rust 侧约定的只读查询命令（C1/Rust 代理实现）：
 * `#[tauri::command] fn get_layer_visible(...) -> Result<bool, String>`，
 * 直接回 `windows::layer_want_visible()`（建窗可见性读的同一个原子位）。
 * 未注册时本模块自动降级（见文件头第 3 条），不影响显隐编排。
 */
const LAYER_VISIBLE_COMMAND = "get_layer_visible";

/** 隐藏期复核间隔：隐藏窗口的定时器被 Chromium 节流到 ~1 次/分钟，实测开销可忽略。 */
export const RESYNC_INTERVAL_MS = 15_000;

/** 淡出编排期（Rust 延迟 max(240ms, fx+40ms) 才 hide）的指针宽限：
 *  此窗口内窗口仍可见可点，pointerdown 不能当作「层其实可见」的证据。 */
export const POINTER_GRACE_MS = 1_000;

let installed = false;
let revealTimer = 0;
let resyncTimer = 0;
let hiddenAt = 0;
/** 查询命令未注册（旧版 Rust / 非桌面层命令面）：停止轮询，只留指针兜底。 */
let queryUnsupported = false;
let onPointerDown: (() => void) | null = null;
/**
 * 显隐态代际（单调递增）。
 *
 * 查询是异步的：`resync()` 发出后、响应回来前可能已经过去一次完整的
 * fade-out → fade-in（或一次指针兜底）。此时那份响应描述的是**旧**状态，
 * 直接落地会把刚 show 的层重新 `applyLayerHidden(true)`——挂上
 * `.layer-vanishing`（body opacity 0 + JS 节拍/点击采集暂停），而 Rust 侧
 * 并没有再广播 fade-in，窗口就停在「隐形但仍可交互」的坏态，最长等到下一次
 * 15s 复核才可能自愈（若隐藏期轮询已停则永远不自愈）。
 *
 * 约定：每次显隐落地（{@link applyLayerHidden}）与每次查询发起都推进代际；
 * 响应只在「发起时记下的代际 === 当前代际」时允许落地，过期即丢弃。
 */
let fadeEpoch = 0;

/** 推进代际并返回新值（显隐落地 / 查询发起共用）。 */
function bumpFadeEpoch(): number {
  fadeEpoch += 1;
  return fadeEpoch;
}

function clearRevealTimer(): void {
  if (revealTimer) {
    window.clearTimeout(revealTimer);
    revealTimer = 0;
  }
}

/** 淡入：摘冻结类、强制 reflow 后重挂，保证连续 show 也能重播。 */
function reveal(): void {
  const root = document.documentElement;
  root.classList.remove("layer-vanishing");
  root.classList.remove("layer-revealing");
  void root.offsetWidth;
  root.classList.add("layer-revealing");
  clearRevealTimer();
  // P1：兜底摘类时长与淡入 keyframes 同源（--dur-fx 派生 + 40ms 余量），
  // 对齐 Rust 侧 layer_fade_hide_after_ms 的同源派生——此前写死 400ms，
  // 只因 --anim-dur 恰有 0.5s 封顶使 --dur-fx 最大恰为 400ms 才不掐尾。
  revealTimer = window.setTimeout(() => root.classList.remove("layer-revealing"), animDurations().fxMs + 40);
}

/** 显隐态落地（事件与查询两条入口共用，语义唯一）。
 *  每次落地都推进代际：在飞的旧查询响应据此判定为过期（见 {@link fadeEpoch}）。
 *  @returns 是否已播淡入（调用方可据此决定要不要补一次）。 */
function applyLayerHidden(hidden: boolean): boolean {
  bumpFadeEpoch();
  const root = document.documentElement;
  if (hidden) {
    clearRevealTimer();
    hiddenAt = Date.now();
    setLayerHidden(true);
    root.classList.remove("layer-revealing");
    root.classList.add("layer-vanishing");
    return false;
  }
  const wasVanishing = root.classList.contains("layer-vanishing");
  hiddenAt = 0;
  setLayerHidden(false);
  /* RW-02 同型：Rust 侧已经 show，若 DOM 还停在透明末帧就是「可见但吞点击」
     的隐形窗——查询回来的「可见」必须连类一起还原（是否播淡入取决于之前
     是否真的挂了冻结类）。 */
  if (!wasVanishing) return false;
  reveal();
  return true;
}

/** 查询一次权威可见性；失败按「命令未注册」降级（只打一条日志）。
 *  响应只在代际未变时落地：查询在飞期间若发生了任何显隐事件（或又一次查询），
 *  这份结果就是过期状态，落地会把刚 show 的层重新挂上冻结类（见 fadeEpoch）。 */
function resync(): void {
  if (queryUnsupported) return;
  const myEpoch = bumpFadeEpoch();
  void invoke<boolean | null>(LAYER_VISIBLE_COMMAND)
    .then((visible) => {
      if (typeof visible !== "boolean") return;
      if (myEpoch !== fadeEpoch) return; // 过期响应：期间发生过显隐落地/新查询
      if (visible === !isLayerHidden()) return;
      applyLayerHidden(!visible);
    })
    .catch((err: unknown) => {
      const msg = String((err as { message?: unknown })?.message ?? err);
      // 命令未注册 / 权限拒绝：不再轮询，指针兜底仍然保留。
      if (/not found|unknown command|denied/i.test(msg)) {
        queryUnsupported = true;
        if (resyncTimer) {
          window.clearInterval(resyncTimer);
          resyncTimer = 0;
        }
        console.warn("[layer-fade] layer visibility query unavailable, falling back to pointer heuristic:", msg);
        return;
      }
      console.error("[layer-fade] layer visibility resync failed", err);
    });
}

export function installLayerFade(): void {
  if (installed || !isTauri()) return;
  installed = true;

  /* P3-19（第三轮审查修复）：外层 import 链与内层每个 listen 都补 catch——
     注册失败只损失本窗的淡入淡出编排（Rust 侧有无条件 hide 兜底，见文件头），
     但裸 rejection 会污染控制台/崩溃上报。 */
  void import("@tauri-apps/api/event")
    .then(({ listen }) => {
      void listen("layer:fade-out", () => {
        /* 隐藏期与 presence covered 同权：CSS 动画与 JS 节拍一并挂起。
           淡出本身走 body opacity 过渡（transition 不受 animation-play-state
           影响），所以先挂门不影响这 180ms 的淡出观感。 */
        applyLayerHidden(true);
      }).catch((err: unknown) => console.error("[layer-fade] fade-out listen failed", err));
      void listen("layer:fade-in", () => {
        /* fade-in 事件语义就是「刚 show」：新文档从未挂过冻结类也照播淡入
           （show 的初帧是不可见内容），沿用原行为。 */
        if (!applyLayerHidden(false)) reveal();
      }).catch((err: unknown) => console.error("[layer-fade] fade-in listen failed", err));
    })
    .catch((err: unknown) => console.error("[layer-fade] listener setup failed", err));

  // R1-05：安装即对齐初始态（新建/校准重建/重载的文档没有 fade-out 记忆）。
  resync();
  // F9-04：隐藏期定时复核（丢失 fade-in 的自愈）。窗口可见时不发 IPC。
  resyncTimer = window.setInterval(() => {
    if (isLayerHidden()) resync();
  }, RESYNC_INTERVAL_MS);

  // F9-04 兜底：隐藏态下能收到指针事件 ⇒ 窗口其实可见（Win32 hide 的窗口
  // 收不到），直接摘门。淡出编排的宽限期内忽略。
  onPointerDown = () => {
    if (!isLayerHidden()) return;
    if (hiddenAt && Date.now() - hiddenAt < POINTER_GRACE_MS) return;
    applyLayerHidden(false);
  };
  window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
}

/** 测试专用：拆定时器/监听并复位幂等闸（生产路径随窗口销毁自然结束）。 */
export function __resetLayerFadeForTest(): void {
  clearRevealTimer();
  if (resyncTimer) {
    window.clearInterval(resyncTimer);
    resyncTimer = 0;
  }
  if (onPointerDown) {
    window.removeEventListener("pointerdown", onPointerDown, { capture: true });
    onPointerDown = null;
  }
  installed = false;
  hiddenAt = 0;
  queryUnsupported = false;
  fadeEpoch = 0;
}
