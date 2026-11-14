# 样式分层契约（R4）

> 门禁：`npm run lint:css-layers`（`scripts/check-css-layers.mjs`，已进 `ci:local` 与 `ci.yml`）。
> 配套门禁：`lint:tokens`（令牌/keyframes 按窗可达性 + 死声明）、`lint:anim`（动效长写 / fx 门禁 / 布局动画豁免）、`lint:sizes`（字号圆角零裸 px）。

## 1. 五层与加载面

| 层            | 归属                                                                                                              | 加载面                             | 只准写什么                                                    |
| ------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------- |
| **tokens**    | `fonts.css`、`global.css` 的 `:root` 段、`feature-animations.css` 的 token 段                                     | 全窗静态（五个入口）               | 设计令牌、`@font-face`、`@property`                           |
| **base**      | `global.css` 其余段                                                                                               | 全窗静态                           | 重置、桌面层根节点、通用排版、跨窗共用的空态/滚动条           |
| **component** | `settings.css`（设置窗）、`widget/*.css`（桌面层）、`feature-dock/clipboard/toast/...`（组件自带）、`mini-md.css` | 按窗 / 随组件 chunk                | 盒模型、表面、排版——**本组件的形状**                          |
| **effects**   | `widget-anim.css`、`feature-animations.css`（非 token 段）、`feature-fx.css`、`gallery-drift.css`                 | 桌面层 / 全窗静态（见下）          | `transition-*` / `animation-*` 长写、`@keyframes`、状态类动画 |
| **window**    | 每窗一份清单：`widget-window.css`；设置窗 = `settings.css` + `feature-views.css`                                  | 仅该窗型（`main.tsx` 动态 import） | 只做 `@import` 排序，不写规则                                 |

静态面顺序（`main.tsx`，**顺序即层叠**）：

```
fonts.css → global.css → feature-context-menu.css → feature-polish.css
          → feature-animations.css → feature-fx.css
```

> `feature-polish.css` 排在 effects 之前是 R4 的整理结果：它与
> `feature-animations` / `feature-fx` 只共享 `.tm-toggle-wrap` 且属性互不相交
> （前者写几何、后者写 transition），换序不改变渲染，但让「组件在动效前」这条
> 契约可以被脚本校验。**再调顺序前先确认没有同属性异值的交叉。**

## 2. 桌面层为什么有窗口清单

`widget.css` 是按组件切出来的聚合器（分片清单、顺序与每片行数上限都在
`scripts/check-css-layers.mjs` 的 `COMPONENT_PARTS` / `MAX_PART_LINES` 里，**本文档
不重复记条数**——写死过一次「8 片 / 13,325 行」，两次切分后就全错了）：

```
widget.css（component 聚合器）
  @import ./widget/<COMPONENT_PARTS 表列出的分片>.css（顺序即层叠）
widget-window.css（window 层清单）
  @import ./widget.css → ./widget-anim.css → WINDOW_MANIFEST 列出的 feature-*.css
```

用 `@import` 而不是「`main.tsx` 里逐条动态 import」：动态 import 的 CSS 由各自
chunk 的 `<link>` 注入，落盘顺序不保证与源码顺序一致，而同权重选择器的胜负
（`.widget-card` / `.widget-clock-time` 一族）恰好依赖它。`@import` 按声明顺序
参与层叠是 CSS 规范保证的；vite build 会把它们收进同一份 CSS 产物，运行时不多打请求。

## 3. 四条硬规则（门禁执行）

1. **静态层序**：`main.tsx` 的静态 CSS import 必须与脚本 `STATIC_ORDER` 完全一致。
2. **静态区隔离**：`settings.css` / `feature-views.css` / `widget-window.css` 不得静态 import。
3. **清单一致**：`widget.css` 的 `@import` 必须恰好是 `COMPONENT_PARTS`（顺序一致）；
   `widget-window.css` 必须恰好是 `WINDOW_MANIFEST`。新增分片要同时改聚合器、清单和脚本表。
   两表的条数与内容**只在脚本里**，文档不复述（复述必漂移）。
4. **effects 层不定义设计令牌**：颜色 / 表面 / 字体 / 圆角 / 间距族（`--ink` `--paper` `--line`
   `--surface` `--radius` `--fs` `--shadow` `--space` …）只准在 `global.css` / token 段定义；
   effects 层自带 `--ease-*` / `--dur-*` / `--anim-*` / `--fx-*` 这类动效令牌。

另外：**单个组件分片 ≤ 2500 行**（超了就按组件再切一刀）；`@keyframes` 归属 effects 层
是方向，组件层仍有存量（数量与分布看 `npm run lint:css-layers` 的 I1 报告——本文档
不记条数，存量逐次减少，新动画请直接写进 effects 层）。

## 4. 设置窗为什么不加载桌面层样式

R4 之前：设置窗静态背 `widget.css`（290 KB）+ `widget-anim.css`（52 KB），
只为用到其中几处共享样式。现在整块移进桌面层清单，设置窗首帧 CSS 载荷
**680 KB → 338 KB**（−342 KB，−50%）。共享的那部分各自归位：

| 曾在 `widget.css` 里                | 现在                                             |
| ----------------------------------- | ------------------------------------------------ |
| `.md-*`（Markdown 渲染元素）        | `mini-md.css`，随 `src/lib/mini-md.tsx` 加载     |
| `tw-widget-fade/scale`、`tw-view-*` | `feature-animations.css`（设置窗视图切换也在用） |
| `w-fade-in`、`w-item-out`           | 同上（`global.css` 的列表退场也在用）            |

## 5. 改样式前的自查

- 写新规则：先问「它属于哪一层」，再问「哪个窗/哪个组件需要它」——不要默认丢进 `global.css`。
- 改字号/圆角：只能引 `--fs-*` / `--rad-*` 令牌（`lint:sizes` 拦裸 px）。
- 改动效：`transition` / `animation` 一律长写；布局属性动画必须带 `/* layout-anim: ok 理由 */`。
- 加窗口专属样式：先在层里加文件，再改清单与 `scripts/check-css-layers.mjs` 的表，
  最后同步 `scripts/check-css-tokens.mjs` 的 `INDEX_WINDOW_BRANCHES`（两个脚本会互相揪出漂移）。
- 目视回归三处（历史教训，改动桌面层与 effects 层后必看）：`.mail-item` 的列表错落过渡、
  `.tm-gallery-card` 的悬停/按压几何、`.habit-streak` 的连续天数动画。
- **改前先确认自己没在改死声明**：同一个 `选择器 | 属性` 在多个文件里写了不同的值，
  先加载的那份大概率被后加载的整条压掉（`transition` / `margin` 这类简写尤其如此）。
  `npm run lint:tokens:dead-decls` 按**文件**打印当前全部跨文件异值清单（含双方的值与
  文件，行首 `!` 是基线外的新增分歧）。基线 `scripts/css-dead-decl-baseline.json`
  **只减不增**：`npm run lint:tokens:baseline` 只写 `current ∩ baseline` 的子集，
  新增分歧会被拒写；清理后不收缩基线同样会红（`stale` 阻断）。
