/**
 * 命中区域契约（ADR-0014 决策 4）：选择器归小组件注册表一侧，`useClickThrough`
 * 只负责 DOM 扫描与上报，不再自己持有选择器字面量。
 *
 * 零依赖模块：useClickThrough 在每帧采集路径上引用它，不能连带 registry
 * （registry 依赖 store / 组件）造成循环。registry 以 `WIDGET_HIT_REGIONS`
 * 再导出，登记表与文档都从这里取同一份契约。
 */

/**
 * 小组件层在穿透模式下应上报的可交互元素。
 *
 * `.widget-card` / `.widget-group-body` 是两处「命中面」（整块内容区），与
 * 其内部控件同列：卡片本体必须整块可交互，否则卡内空白处的滚轮/滚动条/
 * hover 捷径条都拿不到输入。编组内的成员没有卡片根节点（内容直接渲染在
 * `.widget-group-body` 里），若只上报内部 button/[data-interactive]，成员
 * 内容区的空白与滚动条槽位就落在穿透区——实测「今日待办并入编组后滚动条
 * 拖不动、滚轮时灵时不灵」（指针在行内按钮上时窗口才被判为可交互）。
 * 组壳自身的空白（标签条以外）仍保持穿透（v1 的刻意设计）。
 */
const INTERACTIVE =
  "button, input, select, textarea, a, [data-interactive], [role=button], [contenteditable], label, .widget-card, .widget-group-body";

/**
 * 覆盖层显示期间（右键菜单 / 添加面板等）整个视口必须可交互，否则点击空白
 * 处会穿透到桌面，覆盖层无法通过点击外部关闭。
 *
 * widget-context-menu（快捷方式条目就地菜单）同语义：菜单容器与菜单项之间
 * 的间隙、以及菜单打开到下一轮穿透轮询之间的窗口期都不能退回穿透，否则实机
 * 上「右键 → 点菜单项」的首击会被吞掉。wcfg-popover（B1 就地配置弹层）同
 * 语义：打开期间外点用于关闭弹层。sfolder-popup（快捷方式文件夹弹层）同语义。
 * X-12（第五轮审查修复）：tm-dp-pop（DatePicker）/ wsel-pop（WidgetSelect）
 * portal 到 body——portal 弹层打开时其外的桌面空白必须仍落在窗口内（触发
 * 外点关闭），不能穿透直达桌面选中原桌面图标；此前漏登记导致弹层悬空。
 * widget-shelf.is-modal（悬浮文件夹，**仅未固定且已翻开**）：临时翻开的文件夹
 * 要能「点外面合上」——外面没有遮罩，那一次点击必须落在本窗里，否则会穿透
 * 到桌面、文件夹合不上。⚠ 固定的文件夹（`is-pinned`）**不能**进这个选择器：
 * 它不会响应外点合上，整视口可交互就等于把整个桌面盖死。合上态的文件夹
 * （`.widget-shelf` 不带 `is-modal`）同理不在此列。
 */
const OVERLAY =
  ".ctx-menu, .widget-menu, .widget-context-menu, .widget-gallery-overlay, .fd-prompt-overlay, .gal-viewer, .cmd-palette, .wcfg-popover, .folder-popup, .sfolder-popup, .tm-cheatsheet, .tm-dp-pop, .wsel-pop, .widget-shelf.is-modal";

/** 对外契约：命中面与覆盖层选择器（由 registry 再导出）。 */
export const WIDGET_HIT_REGIONS = {
  interactive: INTERACTIVE,
  overlay: OVERLAY
} as const;

export const INTERACTIVE_SELECTOR = WIDGET_HIT_REGIONS.interactive;
export const OVERLAY_SELECTOR = WIDGET_HIT_REGIONS.overlay;
