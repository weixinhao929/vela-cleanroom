import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useSettingsStore } from "./store/settings-store";
import { appLocale, ensureEnglishDict, setEnglishDictLoader, t, useT } from "./i18n-lite";

const setLang = (lang: string) => useSettingsStore.setState((s) => ({ general: { ...s.general, language: lang } }));

/** B9「跟随系统」档：存储值在读取点按 OS locale 解析成两档实际语言。 */
describe("i18n-lite · 跟随系统档", () => {
  beforeEach(() => {
    setLang("简体中文");
  });

  it("跟随系统：OS locale 为英文时按 English 处理（locale 解析立即生效）", () => {
    vi.stubGlobal("navigator", { language: "en-US" });
    setLang("跟随系统");
    // 英文词典 chunk 按需加载、迟到回退中文键——断言只锚定 locale 解析。
    expect(appLocale()).toBe("en-US");
    setLang("简体中文");
    expect(appLocale()).toBe("zh-CN");
    vi.unstubAllGlobals();
  });

  it("跟随系统：zh* locale 按简体中文处理", () => {
    vi.stubGlobal("navigator", { language: "zh-CN" });
    setLang("跟随系统");
    expect(appLocale()).toBe("zh-CN");
    vi.unstubAllGlobals();
  });

  it("显式 English 档不受 OS locale 影响；未知串清洗后同简体中文", () => {
    vi.stubGlobal("navigator", { language: "zh-CN" });
    setLang("English");
    expect(appLocale()).toBe("en-US");
    // 白名单外的串走 sanitize 会回默认，但直接读取点也应按中文兜底。
    setLang("Français");
    expect(appLocale()).toBe("zh-CN");
    expect(t("语言")).toBe("语言");
    vi.unstubAllGlobals();
  });
});

/**
 * FL-12（P3）：`ensureEnglishDict()` 此前失败只把 `loading` 置 null——只有
 * 「再切一次语言」才会重试，英文模式下界面永久退回中文且无自愈路径。
 * 现在改为带退避的自动重试（2s 起、指数增长、上限 60s、最多 6 次），
 * 成功后 `notify()` 让全部 `useT()` 订阅组件换词。
 */
describe("i18n-lite · 英文词典加载重试与响应式换词（FL-12）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    setLang("简体中文");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    // 恢复真实 chunk 加载器并清空缓存/预算，避免污染同文件后续用例。
    // （setEnglishDictLoader 会 notify() 仍挂载的订阅者，包一层 act 免 React 告警。）
    act(() => {
      setEnglishDictLoader(null);
      setLang("简体中文");
    });
  });

  it("首次加载失败回落中文，退避 2s 后自动重试成功并触发订阅组件换词", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let attempts = 0;
    setEnglishDictLoader(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("chunk down");
      return { ZH_TO_EN: { 重试: "Retry" } };
    });

    const { result } = renderHook(() => useT());
    expect(result.current("重试")).toBe("重试");

    act(() => setLang("English"));
    await act(async () => {
      await ensureEnglishDict();
      await Promise.resolve();
    });
    // 首次失败：不抛错、保持中文回退（英文模式不至于白屏）。
    expect(attempts).toBe(1);
    expect(result.current("重试")).toBe("重试");
    expect(warn).toHaveBeenCalled();

    // 退避窗口（2000ms）到点后自动重试；成功后字典就位。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attempts).toBe(2);
    // 无需再切语言：字典到达即通知订阅者重渲换词。
    expect(result.current("重试")).toBe("Retry");
    expect(t("重试")).toBe("Retry");
  });

  it("退避指数增长（2s → 4s）且同一时刻只排一个重试计时器", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stamps: number[] = [];
    let attempts = 0;
    setEnglishDictLoader(async () => {
      attempts += 1;
      stamps.push(Date.now());
      throw new Error("chunk down");
    });

    act(() => setLang("English"));
    await act(async () => {
      await ensureEnglishDict();
      await Promise.resolve();
    });
    expect(attempts).toBe(1);

    // 并发再调一次：loading 为 null 但计时器已排——不应叠加出第二个计时器。
    await act(async () => {
      await ensureEnglishDict();
      await Promise.resolve();
    });
    expect(attempts).toBe(1);

    const t0 = Date.now();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attempts).toBe(2);
    const firstGap = stamps[1] - t0;
    expect(firstGap).toBeGreaterThanOrEqual(2_000);
    expect(firstGap).toBeLessThan(3_000);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attempts).toBe(3);
  });

  it("切走英文后不再白拉词典 chunk（重试作废）", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let attempts = 0;
    setEnglishDictLoader(async () => {
      attempts += 1;
      throw new Error("chunk down");
    });

    act(() => setLang("English"));
    await act(async () => {
      await ensureEnglishDict();
      await Promise.resolve();
    });
    expect(attempts).toBe(1);

    act(() => setLang("简体中文"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await Promise.resolve();
    });
    expect(attempts).toBe(1);
  });

  it("语言切换即时重渲（useT 订阅存储值）", async () => {
    setEnglishDictLoader(async () => ({ ZH_TO_EN: { 重试: "Retry" } }));
    await ensureEnglishDict();

    const { result } = renderHook(() => useT());
    expect(result.current("重试")).toBe("重试");
    act(() => setLang("English"));
    expect(result.current("重试")).toBe("Retry");
    act(() => setLang("简体中文"));
    expect(result.current("重试")).toBe("重试");
  });
});
