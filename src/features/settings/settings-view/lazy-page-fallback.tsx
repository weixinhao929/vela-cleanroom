/** P2：懒页首进的轻量骨架——fallback=null 在冷启动 WebView 首拉 chunk 的
 *  一拍里右栏整块闪空。复用现有令牌与动画（tm-section 卡片 + tm-spinner +
 *  tm-content-swap 淡入），不引新样式文件/依赖。 */
import { useT } from "../../../i18n-lite";

export function LazyPageFallback() {
  const tr = useT();
  return (
    <section
      className="tm-section"
      style={{
        minHeight: 200,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        color: "var(--muted-2)",
        animation: "tm-content-swap var(--dur-fx-fast, 0.15s) var(--ease-out) backwards"
      }}
    >
      <span className="tm-spinner" aria-hidden="true" />
      <span className="tm-placeholder" style={{ padding: 0 }}>
        {tr("加载中…")}
      </span>
    </section>
  );
}
