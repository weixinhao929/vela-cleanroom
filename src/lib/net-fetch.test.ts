import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchText } from "./net-fetch";
import { HttpError, isAbortError, isTimeoutError, withRetry } from "./retry";

/**
 * FL-09（P3）：浏览器回退路径此前抛裸 `Error("HTTP …")`——`defaultIsRetryable`
 * 落到「其余一律可重试」，404/403 也会退避重试 3 次；且 fetch 既无 signal 也
 * 无超时，网络黑洞时 ICS/节假日拉取永久挂起。修复后：非 2xx 抛 HttpError、
 * 接受 AbortSignal、复用 fetchWithTimeout（超时抛 TimeoutError）。
 *
 * jsdom 下 `isTauri()` 为 false，fetchText 走浏览器回退分支。
 */
describe("fetchText 浏览器回退（FL-09）", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("404 抛 HttpError，且 withRetry 不重试 4xx", async () => {
    const spy = vi.fn(async () => new Response("nope", { status: 404 }));
    vi.stubGlobal("fetch", spy);
    await expect(fetchText("https://x.test/missing.json")).rejects.toBeInstanceOf(HttpError);
    await expect(fetchText("https://x.test/missing.json")).rejects.toMatchObject({ status: 404 });

    spy.mockClear();
    const p = withRetry(() => fetchText("https://x.test/missing.json"), { retries: 2, baseMs: 1 });
    await expect(p).rejects.toMatchObject({ name: "HttpError", status: 404 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("5xx 仍按统一策略重试（与既有 5xx/429 语义一致）", async () => {
    const spy = vi
      .fn()
      .mockResolvedValueOnce(new Response("boom", { status: 503 }))
      .mockResolvedValue(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", spy);
    const text = await withRetry(() => fetchText("https://x.test/a.ics"), { retries: 1, baseMs: 1 });
    expect(text).toBe("ok");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("超时抛 TimeoutError（不再永久挂起）", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      (_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        })
    );
    const p = fetchText("https://x.test/slow.ics", "calendar", { timeoutMs: 30 });
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(30);
    await expect(p).rejects.toSatisfy(isTimeoutError);
  });

  it("接受外部 AbortSignal：已取消时不发请求，在途时立即中止且不算超时", async () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    const aborted = new AbortController();
    aborted.abort();
    await expect(fetchText("https://x.test/a.ics", "calendar", { signal: aborted.signal })).rejects.toSatisfy(
      isAbortError
    );
    expect(spy).not.toHaveBeenCalled();

    // 在途取消：外部 signal 触发的中止仍是 AbortError（不可重试），
    // 不会因为「超时错误可重试」的新规则被误判成超时。
    vi.stubGlobal(
      "fetch",
      (_input: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        })
    );
    const ac = new AbortController();
    const p = fetchText("https://x.test/b.ics", "calendar", { signal: ac.signal, timeoutMs: 60_000 });
    ac.abort();
    await expect(p).rejects.toSatisfy(isAbortError);
  });
});
