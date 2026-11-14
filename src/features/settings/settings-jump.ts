/**
 * 设置搜索的行级跳转信道（侧栏搜索 / 命令面板共用）：词条命中此前只做
 * 页面级导航，「搜主色跳过去还要自己找哪一行」。本模块衔接「跳到页」与
 * 「落到行」：请求方写入 pending（page + 词条标题 + 行身份）并广播同窗事件；
 * SettingsView 在页面落地后定位对应行，滚动居中并短暂脉冲强调。
 *
 * 定位顺序（**身份优先、标题兜底**）：
 * 1. `data-setting-id="<rowId>"`——设置行自己声明的稳定身份（`<page>.<slug>`）。
 *    与标题文案、界面语言都无关：改行标题、同页同名行都不会静默失效。
 * 2. 标题文本（原文或译文）——实例配置页词条（行标题由运行时实例决定，静态
 *    索引表达不了）与还没登记身份的旧行仍走这条。匹配范围含 `.tm-setting-title`
 *    （三段式行）、`.tm-setting-label`（旧两段式行）与 `.tm-section-title`
 *    （分区级目标）。
 * 3. 都落空时安静放弃（页面是 React.lazy，行渲染时机不定，执行器短轮询重试，
 *    上限约 2.4s）并调用一次 `onMiss`：用户至少能看到「没定位到该行」的提示，
 *    而不是被静默丢在一个页面上（FSet-02）。
 */
type SettingsJump = {
  page: string;
  /** 词条标题（展示用 + 标题兜底定位）。 */
  title: string;
  /** 目标行的稳定身份（`data-setting-id`）；缺省则只按标题兜底。 */
  rowId?: string;
};

/** 同窗广播事件名（页面未变时的同页跳转触发器）。 */
export const SETTINGS_JUMP_EVENT = "vela:settings-jump";

let pending: SettingsJump | null = null;

/** 发起一次行级跳转：写入 pending 并同步广播（无 title 则清除挂起跳转）。 */
export function requestSettingsJump(page: string, title?: string, rowId?: string): void {
  pending = title ? { page, title, rowId } : null;
  if (pending) window.dispatchEvent(new CustomEvent(SETTINGS_JUMP_EVENT));
}

/** 只读窥视（消费方校验 page 匹配后再取走）。 */
export function peekPendingSettingsJump(): SettingsJump | null {
  return pending;
}

/** 取走挂起跳转（一次性；消费即清除）。 */
export function takePendingSettingsJump(): SettingsJump | null {
  const p = pending;
  pending = null;
  return p;
}

/** 清除挂起跳转（导航到无词条目标时的卫生操作）。 */
export function clearPendingSettingsJump(): void {
  pending = null;
}

/**
 * 行级跳转执行器：按行身份（其次标题文本）找到设置行 → 滚动居中 → 挂
 * .tm-row-flash 脉冲 1.8s。懒加载页面未渲染完时每 120ms 重试，上限 20 次。
 *
 * 落空（重试耗尽）时调用一次 `onMiss`：词条与目标行脱节时用户至少能看到
 * 「没定位到该行」的提示，而不是被静默丢在一个页面上（FSet-02）。
 *
 * @returns 取消函数（停止重试并移除脉冲类）。
 */
export function flashSettingsRow(
  target: Pick<SettingsJump, "title" | "rowId">,
  translate: (s: string) => string,
  onMiss?: () => void
): () => void {
  const want = new Set([target.title.trim(), translate(target.title).trim()]);
  const rowId = target.rowId;
  let tries = 0;
  let timer = 0;
  let flashOff = 0;
  let row: HTMLElement | null = null;
  const stop = () => {
    window.clearTimeout(timer);
    if (row) {
      window.clearTimeout(flashOff);
      row.classList.remove("tm-row-flash");
    }
  };
  const flash = (hit: HTMLElement) => {
    row = hit;
    hit.scrollIntoView({ behavior: "smooth", block: "center" });
    hit.classList.add("tm-row-flash");
    flashOff = window.setTimeout(() => hit.classList.remove("tm-row-flash"), 1800);
  };
  /** 身份命中：命中的就是目标行本身（分区标题 / 面板根也登记身份，闪它自己）。 */
  const byId = (): HTMLElement | null =>
    rowId ? document.querySelector<HTMLElement>(`.tm-settings-window [data-setting-id="${rowId}"]`) : null;
  const attempt = () => {
    const hit = byId();
    if (hit) {
      flash(hit);
      return;
    }
    const titles = document.querySelectorAll<HTMLElement>(
      ".tm-settings-window .tm-setting-title, .tm-settings-window .tm-setting-label, .tm-settings-window .tm-section-title"
    );
    for (const t of titles) {
      if (!want.has((t.textContent ?? "").trim())) continue;
      /* 行内标题 → 闪整行；分区/标签标题没有 .tm-setting-row 祖先 → 闪它自己。 */
      flash(t.closest<HTMLElement>(".tm-setting-row") ?? t);
      return;
    }
    if (++tries < 20) timer = window.setTimeout(attempt, 120);
    else onMiss?.();
  };
  attempt();
  return stop;
}
