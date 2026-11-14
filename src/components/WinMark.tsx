/**
 * Windows 徽标（四格）。启动台品牌位与 Dock 栏「开始」按钮共用。
 *
 * 用内联 SVG 而不是 lucide 的方块图标：开始按钮的识别度来自「四格之间
 * 有缝隙、整块随文字色」这个形态，lucide 的 LayoutGrid 带外框线，缩小到
 * 18px 后更像普通网格按钮。
 */
export function WinMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="win-mark">
      <rect x="2.4" y="2.4" width="8.6" height="8.6" rx="1.5" fill="currentColor" />
      <rect x="13" y="2.4" width="8.6" height="8.6" rx="1.5" fill="currentColor" opacity="0.92" />
      <rect x="2.4" y="13" width="8.6" height="8.6" rx="1.5" fill="currentColor" opacity="0.92" />
      <rect x="13" y="13" width="8.6" height="8.6" rx="1.5" fill="currentColor" opacity="0.84" />
    </svg>
  );
}
