import { expect } from "@wdio/globals";

/**
 * 任务栏功能冒烟回归（审计修复后补的 e2e 零覆盖盲区）：
 *  1. 设置页「任务栏」页：七态卡 / 规则区 / 忽略列表渲染；
 *  2. 「连接」页：任务栏网速条开关存在（含 P2-10 的「仅主屏」说明）。
 *
 * 边界（刻意不覆盖）：注入 explorer 改外观 / 建贴靠小窗是机器级行为，CI 与
 * WebDriver 环境不宜触发真实注入——注入链路由 Rust 单测（taskbar/injector
 * 的 #[cfg(test)]）与人工验收覆盖；此处只验证 WebDriver 可触达的 UI 控制面。
 * 全部只读断言，不翻转任何开关（避免污染用户环境的任务栏/网速条状态）。
 */

/**
 * 空沙盒首启的「新手引导」是模态遮罩（aria-modal），会 intercept 侧栏点击。
 * wdio 的 beforeTest 只在每例开跑前试跳一次，引导可能在那之后才挂载。
 *
 * 用页面内 `click()` 而不是 WebDriver 元素点击：遮罩可能正在退场，
 * 「isExisting 为真 → 元素在派发前被卸载」会让 elementClick 直接报 not found。
 */
async function dismissOnboarding(): Promise<void> {
  await browser.switchWindow(/settings/);
  /* 空沙盒首启的引导是「迟挂载」的：首例开跑时它可能还没渲染出来，
     wdio 的 beforeTest 已经错过。这里在 3s 窗口内反复探测，出现即用页面内
     click 关掉（不依赖 WebDriver 元素点击，避开退场期的元素失效）。 */
  const deadline = Date.now() + 3000;
  for (;;) {
    const overlay = await $(".tm-onb");
    if ((await overlay.isExisting()) && (await overlay.isDisplayed())) {
      await browser.execute(() => {
        document.querySelector<HTMLElement>(".tm-onb-skip")?.click();
      });
      await browser.waitUntil(async () => !(await overlay.isDisplayed()), {
        timeout: 5000,
        timeoutMsg: "跳过新手引导后遮罩未关闭（.tm-onb 仍可见）"
      });
      return;
    }
    if (Date.now() >= deadline) return;
    await browser.pause(300);
  }
}

describe("任务栏功能冒烟", () => {
  it("设置页「任务栏」页渲染七态卡与规则 / 忽略区", async () => {
    await dismissOnboarding();
    await $(".tm-sidebar-item*=任务栏").click();
    // 状态卡：七态至少渲染「桌面 / 可见窗口」两张（group role 带 aria-label）。
    // FL-05：`$$()` 的 `.length` 是链式 Promise（v9 类型如此），`await` 整体取
    // 长度会编译失败——这里改用 `$().isExisting()` 轮询，语义相同且类型干净。
    await browser.waitUntil(async () => await $('[role="group"][aria-label="桌面"]').isExisting(), {
      timeout: 5000,
      timeoutMsg: "任务栏页未渲染「桌面」状态卡"
    });
    await expect($('[role="group"][aria-label="可见窗口"]')).toBeDisplayed();
    /* 规则区挂在「可见窗口」卡的 body 里，而 body 只在**该态启用时**渲染
       （StateCard：`{enabled && <div className="tm-tb-card-body">}`）。空沙盒
       默认只启用「桌面」，所以要先把「可见窗口」打开才看得到规则，断言完
       再关回去——最终设置与开跑前一致，不污染环境。 */
    const visibleCard = await $('[role="group"][aria-label="可见窗口"]');
    const visibleToggle = await visibleCard.$('button[role="switch"]');
    await expect(visibleToggle).toHaveAttribute("aria-checked", "false");
    await visibleToggle.click();
    // 规则区：空态提示或规则列表的容器在。
    await browser.waitUntil(async () => await $(".tm-tb-sub-title*=窗口规则").isDisplayed(), {
      timeout: 5000,
      timeoutMsg: "启用「可见窗口」后规则区未出现（.tm-tb-sub-title 文本含「窗口规则」）"
    });
    // D3：顺序说明就位（规则从上到下、先命中生效——与状态卡语义相反的澄清）。
    await expect($(".tm-tb-note*=先命中的生效")).toBeDisplayed();
    // 忽略列表：三组 TagList 的输入框（aria-label 就是各自的标题）。
    for (const label of ["窗口类", "窗口标题", "进程名"]) {
      await expect($(`input[aria-label="${label}"]`)).toExist();
    }
    // 复原：关回「可见窗口」。
    await visibleToggle.click();
    await expect(visibleToggle).toHaveAttribute("aria-checked", "false");
  });

  it("「连接」页提供任务栏网速条开关与「仅主屏」说明（P2-10）", async () => {
    await dismissOnboarding();
    await $(".tm-sidebar-item*=连接").click();
    // NetToggleRow 的标题（i18n 键「任务栏网速条」）。
    const row = await $(".tm-setting-row*=任务栏网速条");
    await row.waitForDisplayed({ timeout: 5000, timeoutMsg: "连接页未见任务栏网速条开关" });
    await expect(row).toHaveText(expect.stringContaining("仅主屏"));
    // 开关本体存在（不点击——不污染任务栏状态）。
    await expect(row.$("button[role='switch'], .tm-toggle, input[type='checkbox']")).toExist();
  });
});
