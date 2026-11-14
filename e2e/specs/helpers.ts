/**
 * e2e 共用编排（§3.16）：三个 spec 此前各抄一份窗口/侧栏/图库流程
 * （jscpd 报 49 行精确克隆）。这里只保留**流程**，每个 spec 自己的断言与
 * 领域选择器仍留在 spec 内——超时文案要说明「哪个用例在等什么」，不能被
 * 共享层吞掉。
 */

/** 「视图」分区里的折叠行（灵动岛行也复用 .tm-sidebar-view，须按分区标签收窄）。 */
export const VIEWS_SECTION =
  "//div[contains(@class,'tm-sidebar-section')][.//div[contains(@class,'tm-sidebar-label') and normalize-space(.)='视图']]";

/** 主窗口 URL（WebDriver 按 `#screen=` 定位桌面层窗口）。 */
export const WIDGETS_WINDOW = /index\.html#screen=/;
/** 设置窗的 URL 标识。 */
export const SETTINGS_WINDOW = /settings/;

/** 轮询布尔条件（候选探测用）：超时返回 false 而不抛错。
 *  关键状态一律用 browser.waitUntil + timeoutMsg，不在这里吞掉。 */
export async function poll(cond: () => Promise<boolean>, timeout: number): Promise<boolean> {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() >= deadline) return false;
    await browser.pause(150);
  }
}

/** 空沙盒首启会弹新手引导遮罩（aria-modal），它盖住侧栏、拦截点击。 */
export async function skipOnboarding(): Promise<void> {
  const skip = await $(".tm-onb-skip");
  if (!(await skip.isExisting())) return;
  await skip.click();
  await browser.waitUntil(async () => !(await $(".tm-onb").isDisplayed()), {
    timeout: 5000,
    timeoutMsg: "点「跳过引导」后新手引导遮罩未关闭（.tm-onb 仍可见）"
  });
}

/** 切到设置窗并等它渲染（含跳过新手引导）。 */
export async function openSettingsWindow(): Promise<void> {
  await browser.switchWindow(SETTINGS_WINDOW);
  await $(".tm-settings-window").waitForDisplayed({
    timeout: 10_000,
    timeoutMsg: "设置窗口（.tm-settings-window）未渲染"
  });
  await skipOnboarding();
}

/**
 * 等设置窗侧栏「认出」画面实例（`state:layout` 已到达设置窗）。
 *
 * 跳过「灵动岛」行：它的 `.tm-sidebar-count` 是磁贴数（空沙盒默认 3），拿它
 * 当「视图已同步」的证据会在画面还没投影时误判通过。
 */
export async function waitSidebarInstanceCounts(): Promise<void> {
  await browser.waitUntil(
    async () => {
      const rows = await $$(`${VIEWS_SECTION}//div[contains(@class,'tm-sidebar-view')]`);
      for (const row of rows) {
        const title = (await row.$(".tm-sidebar-item-title").getText()).trim();
        if (title.includes("灵动岛")) continue;
        const count = await row.$(".tm-sidebar-count");
        const n = Number.parseInt((await count.getText()).trim(), 10);
        if (Number.isFinite(n) && n > 0) return true;
      }
      return false;
    },
    {
      timeout: 8000,
      interval: 200,
      timeoutMsg:
        "设置窗侧栏里没有任何非空视图（.tm-sidebar-count 全为 0）：桌面播种的布局还没经 state:layout 到达设置窗"
    }
  );
}

/**
 * 在某个侧栏折叠行的成员子项里找指定文本的实例。
 *
 * 先等该行的子列表真正展开（`.tm-sidebar-sub-wrap.open`）：子列表是常驻挂载 +
 * grid-rows 过渡，收起时只是 aria-hidden/inert，`isDisplayed()` 仍可能为真，
 * 直接找子项会点到看不见的隐藏按钮。编组节点行不是实例，跳过。
 */
export async function findSubItem(
  view: WebdriverIO.Element,
  text: string,
  timeout = 3000
): Promise<WebdriverIO.Element | null> {
  const wrap = await view.$(".tm-sidebar-sub-wrap");
  if (!(await wrap.isExisting())) return null;
  const opened = await poll(
    async () => ((await wrap.getAttribute("class")) ?? "").split(/\s+/).includes("open"),
    timeout
  );
  if (!opened) return null;

  const items = await view.$$(".tm-sidebar-sub-item");
  for (const item of items) {
    if (await item.$(".tm-sidebar-sub-group-name").isExisting()) continue;
    if ((await item.getText()).trim().includes(text)) return item;
  }
  return null;
}

/**
 * 设置窗：进入某个小组件实例的配置页（按成员子项的显示文本匹配）。
 *
 * 「视图」分区第一个折叠行可能是「灵动岛」（磁贴列表，子项是纯图标、无文本），
 * 且 `state:layout` 到达设置窗的时间不定——按截止时间反复扫描：逐个展开
 * 非灵动岛的视图行，找到目标子项即进入。
 *
 * @param text 子项显示文本（如「番茄钟」/「时钟」）
 * @param notFound 找不到时的错误说明（由调用方写明环境前提）
 */
export async function openWidgetConfigPage(text: string, notFound: string, deadlineMs = 10_000): Promise<void> {
  await openSettingsWindow();
  await waitSidebarInstanceCounts();

  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const views = await $$(`${VIEWS_SECTION}//div[contains(@class,'tm-sidebar-view')]`);
    for (const view of views) {
      const row = await view.$(".tm-sidebar-item");
      if (!(await row.isExisting())) continue;
      /* 灵动岛行：子项是磁贴图标（无文本），点了只会落到 dock-tile 配置页。 */
      if ((await row.getText()).includes("灵动岛")) continue;
      await row.click();
      const hit = await findSubItem(view, text, 1200);
      if (hit) {
        await hit.click();
        return;
      }
    }
    if (Date.now() >= deadline) break;
    await browser.pause(400);
  }
  throw new Error(notFound);
}

/**
 * 确保画布上存在指定类型的小组件（无则经图库添加），返回是否新添加。
 *
 * 真实用户路径：画布空白右键 → 添加小组件 → 图库搜索 → 单击落卡 → Esc 收图库。
 * 坐标取左上角内侧：CDP 派发的合成事件不经过 OS 级穿透命中
 * （WS_EX_TRANSPARENT 只拦真实输入），但避开屏幕中心可以绕开可能压着的卡片。
 */
export async function ensureWidget(type: string, galleryName: string): Promise<boolean> {
  await browser.switchWindow(WIDGETS_WINDOW);
  const existing = await $(`.widget-card[data-widget-type="${type}"]`);
  if (await existing.isExisting()) return false;

  const canvas = await $(".widget-canvas");
  await canvas.waitForDisplayed({ timeout: 10_000, timeoutMsg: "主窗口画布（.widget-canvas）未渲染" });
  await canvas.click({ button: "right", x: 8, y: 8 });
  const addItem = await $(".ctx-item*=添加小组件");
  await addItem.waitForDisplayed({ timeout: 5000, timeoutMsg: `画布右键菜单没有「添加小组件」项（${type}）` });
  await addItem.click();

  const search = await $(".widget-gallery-search input");
  await search.waitForDisplayed({ timeout: 5000, timeoutMsg: "图库搜索框未出现（.widget-gallery-search input）" });
  await search.setValue(galleryName);
  const card = await $(`.widget-gallery-card*=${galleryName}`);
  await card.waitForDisplayed({ timeout: 5000, timeoutMsg: `图库里搜不到「${galleryName}」卡片` });
  await card.click();

  await $(`.widget-card[data-widget-type="${type}"]`).waitForDisplayed({
    timeout: 8000,
    timeoutMsg: `小组件实例 ${type} 未挂载`
  });
  // Esc 只收图库（单击添加不再自动关闭图库），不退出编辑模式。
  await browser.keys(["Escape"]);
  await browser.waitUntil(async () => !(await $(".widget-gallery-overlay").isDisplayed()), {
    timeout: 8000,
    timeoutMsg: "Esc 后图库未关闭（.widget-gallery-overlay 仍可见）"
  });
  return true;
}
