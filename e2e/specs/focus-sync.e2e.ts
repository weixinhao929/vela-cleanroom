import { expect } from "@wdio/globals";
import { openWidgetConfigPage } from "./helpers";

/**
 * E2E-2（M6 收尾）：focus `state:focus` 跨窗投影。
 *
 * 真实用户路径（真 WebView2 + tauri-driver，不 mock IPC、不加测试专用生产代码）：
 *
 *  1. 主窗口存在播种的番茄钟卡片（`DEFAULT_SEED` 含 pomodoro）。
 *  2. 设置窗 → 「视图」分区折叠行 → 番茄钟实例子项 → 实例配置页。
 *  3. 「专注时长」行的滑条：点一下拿焦点（WakeSlider 按指针位置直接给值），
 *     再用 `ArrowRight` 键盘步进（ADR-0015：键盘步进结束即提交一次）。
 *     以「点击后读到的值 V」为基准，断言步进后是 V+1。
 *  4. 切回主窗口：`.focus-timer-target` 的「目标 N 分钟」与 `.focus-timer-time`
 *     的剩余时间收敛到 V+1（设置窗写 → SQLite `app:pomodoro-config:v1`
 *     → Rust 广播 `state:focus` → 桌面层只读投影，异步收敛，用 waitUntil）。
 *  5. 收尾：`ArrowLeft` 步回 V 并断言桌面层跟回（空沙盒每次重建，环境无需复位到 25）。
 *
 * 数据前提：空沙盒首启会播种默认布局（含 pomodoro）与默认配置（focusMinutes=25）。
 * 用例不假设指针点击落在哪个值，只做相对断言。
 *
 * 刻意不做容错：找不到卡片 / 配置行 / 滑条都直接失败并给出中文 timeoutMsg。
 * 这条链是 M6.1 的退出证据，空转通过比失败更糟。
 */

/** 画布上的番茄钟卡片（WidgetCard 根节点带 data-widget-type）。 */
const POMODORO_CARD = '.widget-card[data-widget-type="pomodoro"]';
/** 表盘下方的「目标 N 分钟」行（PomodoroPanel 的 .focus-timer-target）。 */
const TARGET_LINE = `${POMODORO_CARD} .focus-timer-target`;
/** 逐位渲染的剩余时间串（getText 会把各数位 span 拼回 "MM:SS"）。 */
const TIME_TEXT = `${POMODORO_CARD} .focus-timer-time`;
/**
 * 设置页「专注时长」行里的滑条（WakeSlider：button[role=slider]）。
 * 用 XPath 收窄到标题为「专注时长」的设置行——同一页还有其它滑条（音量 / 阶段门等）。
 */
const FOCUS_SLIDER =
  "//div[contains(@class,'tm-setting-row')][.//span[contains(@class,'tm-setting-title') and normalize-space(.)='专注时长']]//button[@role='slider']";

/** 主窗口：等番茄钟卡片与表盘渲染出来（首屏播种是异步的）。 */
async function waitPomodoroCard(): Promise<void> {
  await browser.switchWindow(/index\.html#screen=/);
  await $(POMODORO_CARD).waitForDisplayed({
    timeout: 10_000,
    timeoutMsg: "主窗口没有番茄钟卡片（.widget-card[data-widget-type=pomodoro]）：默认播种未落地或卡片被编组隐藏"
  });
  await $(TARGET_LINE).waitForDisplayed({
    timeout: 8000,
    timeoutMsg: "番茄钟卡片里没有「目标 N 分钟」行（.focus-timer-target）"
  });
}

/** 读桌面层「目标 N 分钟」的 N；读不到返回 null。 */
async function readDesktopTargetMinutes(): Promise<number | null> {
  const line = await $(TARGET_LINE);
  if (!(await line.isExisting())) return null;
  const text = (await line.getText()).trim();
  const m = text.match(/目标\s*(\d+)\s*分钟/);
  return m ? Number.parseInt(m[1], 10) : null;
}

/** 读桌面层剩余时间串（已去掉空白与逐位 span 的换行）。 */
async function readDesktopTime(): Promise<string> {
  return (await $(TIME_TEXT).getText()).replace(/\s+/g, "");
}

/** 等「专注时长」行的滑条出现在配置页，返回其当前 aria-valuenow。 */
async function readSliderValue(timeout = 8000): Promise<number> {
  const slider = await $(FOCUS_SLIDER);
  await slider.waitForDisplayed({
    timeout,
    timeoutMsg: "番茄钟配置页没有「专注时长」滑条（.tm-setting-row 内的 button[role=slider]）：可能没落到实例配置页"
  });
  const raw = await slider.getAttribute("aria-valuenow");
  const v = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(v)) throw new Error(`滑条 aria-valuenow 不可读：${raw}`);
  return v;
}

/**
 * 键盘步进滑条一次，返回步进后的值。
 *
 * 不用指针点击拿焦点：WakeSlider 按指针落点直接给值（会一次跳到 90+），
 * 断言就不再有稳定基准。这里用 `el.focus()` 只拿焦点，再按方向键——
 * ADR-0015 明确「键盘步进结束即提交一次」，就是这条路径。
 */
async function stepFocusSlider(direction: "ArrowRight" | "ArrowLeft"): Promise<number> {
  const slider = await $(FOCUS_SLIDER);
  await browser.execute((el: HTMLElement) => el.focus(), slider);
  const before = await readSliderValue(5000);
  await browser.keys([direction]);
  const want = before + (direction === "ArrowRight" ? 1 : -1);
  await browser.waitUntil(async () => (await readSliderValue(1000)) === want, {
    timeout: 5000,
    interval: 100,
    timeoutMsg: `键盘步进（${direction}）后滑条未从 ${before} 变成 ${want}：焦点可能不在滑条上`
  });
  return want;
}

/**
 * 桌面表盘的时间串（PomodoroPanel 的 `formatTime` 口径）：
 * <60 分钟是 `M:SS`，≥60 分钟是 `H:MM:SS`，小时不补零。
 */
function expectedTime(minutes: number): string {
  if (minutes < 60) return `${minutes}:00`;
  const h = Math.floor(minutes / 60);
  const mm = String(minutes % 60).padStart(2, "0");
  return `${h}:${mm}:00`;
}

/** 等桌面层「目标 N 分钟」与剩余时间一起收敛到期望分钟数（异步投影）。
 *
 *  自己轮询而不是 waitUntil：超时时要把实际观测到的值写进错误里，
 *  否则「投影没到 / 时间串不是 MM:00 / 计时器在跑」三种原因分不开。
 */
async function waitDesktopFollows(minutes: number): Promise<void> {
  await browser.switchWindow(/index\.html#screen=/);
  const want = expectedTime(minutes);
  const deadline = Date.now() + 8000;
  let target: number | null = null;
  let time = "";
  for (;;) {
    target = await readDesktopTargetMinutes();
    time = await readDesktopTime();
    if (target === minutes && time === want) return;
    if (Date.now() >= deadline) break;
    await browser.pause(200);
  }
  throw new Error(
    `桌面番茄钟未收敛到「目标 ${minutes} 分钟 / ${want}」，实际观测：目标 ${target ?? "未读到"} / 时间「${time}」` +
      "（state:focus 的 pomodoroConfig 切片未投影到桌面层；或计时器不在空闲态）"
  );
}

describe("focus state:focus 跨窗收敛（E2E-2）", () => {
  it("设置窗改专注时长 → 桌面番茄钟目标与剩余时间跟随，并恢复环境", async () => {
    await waitPomodoroCard();

    // 1. 设置窗：视图折叠行 → 番茄钟子项 → 实例配置页。
    await openWidgetConfigPage(
      "番茄钟",
      "设置侧栏的子项里找不到可直达的「番茄钟」实例（.tm-sidebar-sub-item 文本含「番茄钟」）。" +
        "若该实例已被编进编组，成员藏在编组节点下一级——请在空沙盒下重跑（首启播种的是独立实例）。"
    );

    // 2. 读滑条初始值 V（键盘路径不会改值，V 就是用户的当前「专注时长」）。
    const sliderEl = await $(FOCUS_SLIDER);
    await sliderEl.waitForDisplayed({
      timeout: 8000,
      timeoutMsg: "番茄钟配置页没有「专注时长」滑条（.tm-setting-row 内的 button[role=slider]）：可能没落到实例配置页"
    });
    const base = await readSliderValue(5000);

    // 3. 键盘步进一次 → V+1（ADR-0015：键盘步进结束即提交）。
    const next = await stepFocusSlider("ArrowRight");
    if (next !== base + 1) throw new Error(`ArrowRight 未按步长 1 递增：${base} → ${next}`);

    // 4. 桌面层投影收敛（目标行 + 剩余时间同口径）。
    await waitDesktopFollows(next);

    // 5. 收尾：步回 V，桌面层跟回。
    await browser.switchWindow(/settings/);
    const back = await stepFocusSlider("ArrowLeft");
    if (back !== base) throw new Error(`ArrowLeft 未回到基准值：期望 ${base}，实际 ${back}`);
    await waitDesktopFollows(base);
    await expect($(TIME_TEXT)).toHaveText(expectedTime(base));
  });
});
