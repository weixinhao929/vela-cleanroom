import { fetchWithTimeout, withBodyTimeout } from "./network";
import { HttpError } from "./retry";
import { invoke, isTauri } from "./tauri";

/**
 * 代理拉取的用途分域（P1-11，与 Rust `check_fetch_target` 同一套口径）。
 *
 * - `public`：CSP 同源白名单（天气/歌词/汇率/IP/节假日/画廊 manifest）；
 * - `update`：额外允许用户配置的更新源域与 GitHub 家族；
 * - `calendar`：ICS 订阅源（用户自填，任意 https，但必须形如 `.ics` / `ical`）。
 *
 * Rust 侧缺省按 `public` 处理；这里显式传值是为了让「新增数据源必须同步
 * 白名单」这件事在调用点可见。
 */
type FetchPurpose = "public" | "update" | "calendar";

/** 浏览器回退的额外选项（桌面端走 Rust 代理，两者均不使用）。 */
type FetchTextOptions = {
  /** 取消信号（组件卸载 / 切换订阅源时中止在途请求）。 */
  signal?: AbortSignal;
  /** 显式超时毫秒数；缺省读「设置 → 连接 → 网络超时」。 */
  timeoutMs?: number;
};

/**
 * 通用文本拉取（W-016/W-018）。
 *
 * 桌面版走 Rust `fetch_url_text` 绕过 webview CORS（Google/Outlook 的 ICS
 * 与 GitHub Raw JSON 都能拉）；浏览器开发环境回退原生 fetch。
 *
 * FL-09：回退路径此前有三处与统一韧性策略不一致——裸 `Error("HTTP …")`
 * 让 `defaultIsRetryable` 落到「可重试」，404/403 也会退避重试；且既无
 * signal 也无超时，网络黑洞时 ICS/节假日拉取会永久挂起。现在改抛
 * {@link HttpError} 并复用 {@link fetchWithTimeout}（4xx 立即失败、超时抛
 * `TimeoutError`、外部 signal 可中止）。
 *
 * @param url - 目标资源地址（http/https）。
 * @param purpose - 用途分域，决定 Rust 侧的白名单（见 {@link FetchPurpose}）。
 * @param opts - 浏览器回退路径的取消信号与超时（桌面端忽略）。
 * @returns 响应正文文本（UTF-8 解码）。
 * @throws 桌面端：Rust 网络错误原样 reject；浏览器端：非 2xx 抛
 *         `HttpError`，超时抛 `TimeoutError`，外部中止抛 `AbortError`，
 *         其余网络失败抛 fetch 原生错误。
 *
 * @example
 * ```ts
 * const ics = await fetchText("https://calendar.google.com/calendar/ical/.../basic.ics", "calendar");
 * ```
 */
export async function fetchText(
  url: string,
  purpose: FetchPurpose = "public",
  opts?: FetchTextOptions
): Promise<string> {
  if (isTauri()) {
    return invoke<string>("fetch_url_text", { url, purpose });
  }
  const res = await fetchWithTimeout(url, { mode: "cors", signal: opts?.signal ?? null }, opts?.timeoutMs);
  if (!res.ok) throw new HttpError(res.status, url);
  // P2-31：响应体读取也要有 deadline（fetch resolve 只代表头部到达）。
  return await withBodyTimeout(res.text(), opts?.timeoutMs, url);
}
