import { expect } from "@wdio/globals";
import { ensureWidget, openWidgetConfigPage } from "./helpers";

/**
 * E2E-1（docs/scan/09-expansion-tickets.md）：布局 `state:layout` 跨窗收敛。
 *
 * 真实用户路径（真 WebView2 + tauri-driver，不 mock IPC、不加测试专用生产代码）：
 *
 *  1. 主窗口（URL `#screen=`）确保画布上有一个时钟实例（无则右键画布空白 →
 *     添加小组件 → 搜「时钟」单击 → Esc 收图库）。
 *  2. 设置窗：点开侧栏视图行 → 在成员子项里进入该时钟的实例配置页。
 *  3. 配置页「名称」行 → 重命名弹窗填入唯一名「E2E 同步时钟」并确定。
 *  4. 切回主窗口（URL `#screen=`）进入编辑模式：时钟卡片的 aria-label 含新名字
 *     （改名经 store → 落盘 → `state:layout` 广播 → 桌面层应用，整链是异步的，
 *      故用 waitUntil 等 5-8s，不用固定等待）。
 *  5. 收尾：本次新增的实例走配置页删除（危险区按钮 + 确认弹窗）并等卡片消失；
 *     复用既有实例则把名称改回空（prompt allowEmpty = 恢复默认名）。
 *
 * 数据前提：用例只依赖空沙盒的正常路径（wdio.conf 的 onPrepare 会把 AppData /
 * LocalAppData 换成空目录）。首次启动会播种默认布局（WidgetCanvas 的
 * DEFAULT_SEED 含 clock），因此常走「复用已有实例 → 改名 → 恢复」分支。
 *
 * 刻意不做的容错：任何中间态找不到都直接失败并给出中文 timeoutMsg——
 * 「时钟被编进编组、配置子项不是直达按钮」这类环境态不静默跳过（ticket 验收
 * 要求用例真的失败，而不是空转通过）。
 */

/** 本次重命名使用的唯一显示名（≤ LABEL_MAX_CHARS 24 码点）。 */
const SYNC_NAME = "E2E 同步时钟";
/** 画布上的时钟卡片（WidgetCard 根节点带 data-widget-type）。 */
const CLOCK_CARD = '.widget-card[data-widget-type="clock"]';

/** 配置页「名称」行里的重命名按钮（InstanceBehaviorRows 的 tm-setting-row）。 */
async function clickRenameButton(): Promise<void> {
  // 配置页在设置窗里：第 4 步之后当前窗口是桌面层，先切回去。
  await browser.switchWindow(/settings/);
  const row = await $(".tm-setting-row*=名称");
  await row.waitForDisplayed({
    timeout: 8000,
    timeoutMsg: "实例配置页没有「名称」行（.tm-setting-row*=名称）：可能没落到 widget-config 页"
  });
  const btn = await row.$("button.tm-btn-secondary");
  await btn.waitForDisplayed({ timeout: 5000, timeoutMsg: "「名称」行里没有重命名按钮（button.tm-btn-secondary）" });
  await btn.click();
}

/**
 * 重命名弹窗（PromptDialog）填入 name 并确定。
 *
 * 走真实键序列而不是 Element Clear：弹窗打开时预填当前显示名并全选（R2/#B-2），
 * React 受控 input 对「协议级 clear」的状态回写不如真实按键可靠——Ctrl+A 后
 * 键入即整段覆盖，name 为空串时就是「留空恢复默认名」（prompt allowEmpty）。
 */
async function submitRenamePrompt(name: string): Promise<void> {
  const input = await $(".fd-prompt-input");
  await input.waitForDisplayed({ timeout: 5000, timeoutMsg: "重命名弹窗未出现（.fd-prompt-input）" });
  await input.click();
  await browser.keys(["Control", "a"]);
  if (name) await input.addValue(name);
  else await browser.keys(["Delete"]);

  const typed = String(await input.getValue());
  if (typed !== name) {
    throw new Error(`重命名输入框写入失败：期望「${name}」，实际「${typed}」（受控 input 未跟上按键）`);
  }
  const ok = await $(".fd-prompt-btn.primary");
  await ok.waitForDisplayed({ timeout: 5000, timeoutMsg: "重命名弹窗没有确定按钮（.fd-prompt-btn.primary）" });
  await ok.click();
  await browser.waitUntil(async () => !(await $(".fd-prompt-input").isDisplayed()), {
    timeout: 5000,
    timeoutMsg: "点确定后重命名弹窗未关闭"
  });
}

/** 删除当前配置页的小组件：危险区按钮 → 确认弹窗。 */
async function deleteViaConfigPage(): Promise<void> {
  // 同上：删除入口在设置窗的实例配置页，先切窗口再找按钮。
  await browser.switchWindow(/settings/);
  const danger = await $(".tm-config-danger button.tm-btn-danger");
  await danger.waitForDisplayed({
    timeout: 5000,
    timeoutMsg: "配置页没有删除按钮（.tm-config-danger button.tm-btn-danger）"
  });
  await danger.click();

  const confirm = await $(".fd-prompt-btn.primary");
  await confirm.waitForDisplayed({ timeout: 5000, timeoutMsg: "删除确认弹窗未出现（.fd-prompt-btn.primary）" });
  await confirm.click();
  await browser.waitUntil(async () => !(await $(".fd-prompt-input, .fd-prompt-overlay").isDisplayed()), {
    timeout: 5000,
    timeoutMsg: "删除确认弹窗未关闭"
  });
}

/** 确保主窗口画布处于编辑模式（编辑模式下卡片根节点的 aria-label 才带显示名）。 */
async function ensureEditMode(): Promise<void> {
  await browser.switchWindow(/index\.html#screen=/);
  const canvas = await $(".widget-canvas");
  await canvas.waitForDisplayed({ timeout: 10_000, timeoutMsg: "主窗口画布（.widget-canvas）未渲染" });
  if (await $(".widget-card.editing").isExisting()) return;

  await canvas.click({ button: "right", x: 8, y: 8 });
  const editItem = await $(".ctx-item*=编辑布局");
  await editItem.waitForDisplayed({
    timeout: 5000,
    timeoutMsg: "画布右键菜单未出现「编辑布局」（已停在编辑态时该菜单项是「退出编辑」）"
  });
  await editItem.click();
  await browser.waitUntil(async () => await $(".widget-card.editing").isExisting(), {
    timeout: 8000,
    timeoutMsg: "点「编辑布局」后画布仍未进入编辑模式（.widget-card.editing 不出现）"
  });
}

/** 等桌面上时钟卡片的 aria-label 收敛到目标名（跨窗 state:layout 是异步的）。 */
async function waitCardAriaLabelContains(name: string, present: boolean): Promise<void> {
  // 断言对象是桌面层的卡片：调用点可能在设置窗（收尾改名后），先切过去。
  await browser.switchWindow(/index\.html#screen=/);
  await browser.waitUntil(
    async () => {
      const card = await $(CLOCK_CARD);
      // 卡片不存在时 getAttribute 会抛 no-such-element，绕过 timeoutMsg——
      // 先探存在性：删除后的「不含」判定直接成立。
      if (!(await card.isExisting())) return present === false;
      const aria = (await card.getAttribute("aria-label")) ?? "";
      return aria.includes(name) === present;
    },
    {
      timeout: 8000,
      interval: 200,
      timeoutMsg: present
        ? `时钟卡片的 aria-label 未同步出「${name}」（跨窗 state:layout 未收敛到桌面层）`
        : `时钟卡片的 aria-label 仍含「${name}」（恢复默认名未同步回桌面层）`
    }
  );
}

describe("布局 state:layout 跨窗收敛（E2E-1）", () => {
  it("设置窗重命名时钟 → 桌面层编辑态卡片 aria-label 跟随，并恢复环境", async () => {
    // 1. 主窗口有一个时钟实例（空沙盒首次启动会播种；缺失则走图库添加）。
    const added = await ensureWidget("clock", "时钟");

    // 2. 设置窗：视图折叠行 → 时钟成员子项 → 实例配置页。
    await openWidgetConfigPage(
      "时钟",
      "设置侧栏的子项里找不到可直达的「时钟」实例（.tm-sidebar-sub-item 文本含「时钟」）。" +
        "若该时钟已被编进编组，成员藏在编组节点下一级、不是直达配置子项——本用例不静默跳过，" +
        "请在空沙盒下重跑（清空布局后首次启动会播种独立的时钟实例）。"
    );

    // 3. 配置页重命名为唯一名。
    await clickRenameButton();
    await submitRenamePrompt(SYNC_NAME);

    // 4. 桌面层编辑模式：卡片 aria-label 含新名字（异步收敛，等 8s）。
    await ensureEditMode();
    await waitCardAriaLabelContains(SYNC_NAME, true);
    // 硬断言兜底：waitUntil 已过，这里再断言一次，防「轮询假通过」。
    await expect($(CLOCK_CARD)).toHaveAttribute("aria-label", expect.stringContaining(SYNC_NAME));

    // 5. 收尾：本次新增的实例删除；复用的既有实例把名称改回空（恢复默认名）。
    if (added) {
      await deleteViaConfigPage();
      // 卡片消失要在桌面层看：设置窗里根本没有 .widget-card。
      await browser.switchWindow(/index\.html#screen=/);
      await browser.waitUntil(async () => !(await $(CLOCK_CARD).isExisting()), {
        timeout: 10_000,
        timeoutMsg: "删除后时钟卡片仍在画布上（删除未落盘或未跨窗生效）"
      });
      await expect($(CLOCK_CARD)).not.toExist();
    } else {
      await clickRenameButton();
      await submitRenamePrompt("");
      await waitCardAriaLabelContains(SYNC_NAME, false);
    }

    // 不留编辑态：Esc 是编辑模式的兜底退出键（当前焦点在设置窗时为无操作）。
    await browser.switchWindow(/index\.html#screen=/);
    await browser.keys(["Escape"]);
  });
});
