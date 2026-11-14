/**
 * 壳层崩溃降级 UI 与告警（WidgetCanvas / TopWidgetCanvas 共享）。
 *
 * R10-P3：从 WidgetCanvas.tsx 拆出——同一文件既导出组件又导出这些工具会破坏
 * react-refresh 的边界（eslint react-refresh/only-export-components，CI
 * max-warnings 0 会拦），拆出后两个画布窗口共用同一份降级形态。
 */
import type { CSSProperties } from "react";
import { RotateCcw, TriangleAlert } from "lucide-react";
import { pushAppToast } from "../components/ToastHost";
import { t, useT } from "../i18n-lite";

/* U-5：壳层（岛壳 / 岛配置面板）崩溃的一次性 toast 告警——此前 fallback=null
   崩溃即永久空白、无任何入口。「重试」再失败会在短窗内重复进边界，30s 去抖
   避免错误风暴刷屏（toast 计时经 U-11 后互不重置，不会叠加成永驻条）。
   FL-12：这里是事件时刻（崩溃回调）取词，`t()` 读到的一定是当下语言——不要
   改成 useT()：本函数不是 hook，且闭包里的 tr 反而可能是渲染期快照。 */
let shellErrToastAt = 0;
/** 壳层崩溃告警（30s 去重 toast）。 */
export function warnShellError(detail: string): void {
  const now = Date.now();
  if (now - shellErrToastAt < 30_000) return;
  shellErrToastAt = now;
  pushAppToast(t("小组件层组件加载失败"), detail, "error");
}

/** U-5：壳层崩溃恢复 UI（灵动岛 / 岛配置面板共用）：WidgetErrorBoundary
 *  函数式 fallback 渲染的迷你重试条——一次性 toast 已另行告警，这里给可点
 *  的「重试」入口（定位由调用方经 style 传入：岛壳贴屏底居中、面板占编辑
 *  弹层位）。复用 .widget-error 的图标 / .widget-error-retry 按钮语言。 */
export function ShellErrorRetry({
  label,
  onRetry,
  style
}: {
  label: string;
  onRetry: () => void;
  style?: CSSProperties;
}) {
  const tr = useT();
  return (
    <div className="widget-shell-error" style={style} role="alert">
      <TriangleAlert size={16} />
      <span className="widget-error-text">{label}</span>
      <button className="widget-error-retry" onClick={onRetry} title={tr("重试")} aria-label={tr("重试")}>
        <RotateCcw size={13} />
      </button>
    </div>
  );
}
