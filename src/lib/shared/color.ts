/**
 * HSL 换算内核：只做 sRGB → HSL 的数学，不做百分化、不做取整。
 *
 * 两套消费方的输入/输出形态不同（domain/palette-extract 取 `{r,g,b}` 返回
 * `{h,s,l}`；widget/color-shared 取三个数返回四舍五入整数数组），所以内核
 * 保持在「未定标」形态，由各自适配器定型：
 *  - `hue` 是色相在 6 个 60° 扇区上的位置（0–6，×60 即角度），
 *  - `sat` / `light` 是饱和度与亮度（0–1）。
 * 适配器保留各自的运算顺序，数值与取整结果与合并前逐位一致。
 */
interface HslParts {
  /** 色相扇区位置：0–6（×60 → 0–360°）。 */
  hue: number;
  /** 饱和度 0–1。 */
  sat: number;
  /** 亮度 0–1。 */
  light: number;
}

export function rgbToHslParts(r: number, g: number, b: number): HslParts {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const light = (max + min) / 2;
  let hue = 0;
  let sat = 0;
  if (max !== min) {
    const d = max - min;
    sat = light > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) hue = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) hue = (bn - rn) / d + 2;
    else hue = (rn - gn) / d + 4;
  }
  return { hue, sat, light };
}
