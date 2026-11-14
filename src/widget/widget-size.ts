/**
 * 小组件卡片的尺寸档（空间自适应基座）。
 *
 * 背景：卡片的默认尺寸是"某一档最合适"的取值，而用户可以把同一张卡从
 * 最小尺寸（如快捷方式 180×160）拖到两三倍大。此前卡内留白恒为
 * `--spacing` 16px、组件内部字号与间距全是定值——小卡片上留白吃掉半屏、
 * 大卡片上内容缩在角落。
 *
 * 本模块把「几何 → 空间档」这一步收敛成纯函数，WidgetCard 在每次几何变化
 * （含缩放预览）时求值，写入卡片根节点的 `data-wsize` / `data-waxis` 与
 * `--wpad-x` / `--wpad-y` / `--wgap` 变量：
 *
 *  - `tier`：信息密度档（xs/sm/md/lg），CSS 用它隐藏次要信息、收紧行高；
 *  - `axis`：形状（wide 横条 / square 方块 / tall 竖条），CSS 用它把横排
 *    改成竖排（或反之）；
 *  - `padX` / `padY`：内边距，**两轴分别求值**——横条卡片（如正在播放
 *    320×90）真正紧张的是纵向，只看短边会让它跟着方块卡片一起被误判。
 *
 * 阈值按注册表里的 defaultSize / minSize 分布取：minSize 大多落在
 * 180–260（xs/sm 边界），defaultSize 大多落在 300–340（sm/md 边界），
 * 沉浸级大卡（课程表 420×460）落在 lg。
 */

/** 信息密度档：影响次要信息的显隐与行高。 */
export type WidgetSizeTier = "xs" | "sm" | "md" | "lg";

/** 卡片形状：宽扁 / 近方 / 竖长。 */
export type WidgetAxis = "wide" | "square" | "tall";

/** 一次几何求值的完整结果。 */
export type WidgetSizeProfile = {
  tier: WidgetSizeTier;
  axis: WidgetAxis;
  /** 水平内边距（px）。 */
  padX: number;
  /** 垂直内边距（px）。 */
  padY: number;
  /** 区块间距（px），用于 `--wgap`。 */
  gap: number;
  /** 是否为紧凑档（xs / sm）：CSS 侧常用，避免重复写两条选择器。 */
  compact: boolean;
};

/**
 * 水平内边距阶梯。
 *
 * 宽度决定左右留白：180 宽的小卡给 16px 两侧只剩 148px 内容区，
 * 图标 + 文字的两列布局会直接换行，因此窄卡降到 10px。
 */
function padXFor(w: number): number {
  if (w < 240) return 10;
  if (w < 320) return 12;
  if (w < 420) return 14;
  return 16;
}

/**
 * 垂直内边距阶梯。
 *
 * 高度决定上下留白：横条卡片（sysbar 60 高、正在播放 90 高）上下各
 * 16px 会直接吃掉三分之一可用高度，因此 140 以下压到 8px。
 */
function padYFor(h: number): number {
  if (h < 140) return 8;
  if (h < 200) return 10;
  if (h < 280) return 12;
  if (h < 380) return 14;
  return 16;
}

/** 区块间距：跟随垂直留白，保证内边距与内容节奏同涨同落。 */
function gapFor(h: number): number {
  if (h < 140) return 6;
  if (h < 200) return 8;
  if (h < 280) return 10;
  if (h < 380) return 12;
  return 12;
}

/**
 * 求某几何尺寸对应的空间档。
 *
 * @param w - 卡片宽度（布局单位，含边框）。
 * @param h - 卡片高度（布局单位，含边框）。
 * @returns 档位、形状、两轴内边距与间距。
 */
export function resolveWidgetSize(w: number, h: number): WidgetSizeProfile {
  const width = Number.isFinite(w) && w > 0 ? w : 320;
  const height = Number.isFinite(h) && h > 0 ? h : 320;
  const short = Math.min(width, height);

  let tier: WidgetSizeTier;
  if (short < 140) tier = "xs";
  else if (short < 220) tier = "sm";
  else if (short < 340) tier = "md";
  else tier = "lg";

  /* 形状按宽高比判定：1.6 倍以上算横条、0.74 以下算竖条（与 16:10 / 4:3
     两种常见桌面比例留出余量，避免默认尺寸在边界上抖动）。 */
  const ratio = width / height;
  const axis: WidgetAxis = ratio >= 1.6 ? "wide" : ratio <= 0.74 ? "tall" : "square";

  return {
    tier,
    axis,
    padX: padXFor(width),
    padY: padYFor(height),
    gap: gapFor(height),
    compact: tier === "xs" || tier === "sm"
  };
}

/**
 * 把档位结果转成卡片根节点的内联 CSS 变量。
 *
 * @param profile - resolveWidgetSize 的结果。
 * @returns 可直接展开进 style 的对象（键为自定义属性名）。
 */
export function widgetSizeVars(profile: WidgetSizeProfile): Record<string, string> {
  return {
    "--wpad-x": `${profile.padX}px`,
    "--wpad-y": `${profile.padY}px`,
    "--wgap": `${profile.gap}px`
  };
}
