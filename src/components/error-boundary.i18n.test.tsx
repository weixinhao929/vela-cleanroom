import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { ErrorBoundary } from "./ErrorBoundary";
import { WidgetErrorBoundary } from "../widget/WidgetErrorBoundary";
import { ensureEnglishDict, setEnglishDictLoader } from "../i18n-lite";
import { useSettingsStore } from "../store/settings-store";

/**
 * FL-12（P3）：两个错误边界是 class 组件，此前用非响应式 `t()` 渲染崩溃页/
 * 占位卡——常驻面上的文案在切语言后要等下一次无关重渲才换词（英文模式下
 * 可能一直残留中文）。修复后文案面拆成函数组件走 `useT()`，订阅语言与词典
 * 版本，切语言即时换词。
 */

vi.mock("../lib/crash-log", () => ({
  logCrash: () => {},
  toCrashFields: (err: unknown) => ({ message: String(err) })
}));

const setLang = (lang: string) => useSettingsStore.setState((s) => ({ general: { ...s.general, language: lang } }));

/** 假词典：只覆盖本文件断言用到的 4 个键（避免加载整本 i18n chunk）。 */
const FAKE_DICT = {
  应用遇到问题: "Something went wrong",
  重试: "Retry",
  重新加载窗口: "Reload window",
  此小组件出现问题: "This widget hit a problem"
};

function Boom(): never {
  throw new Error("boom");
}

beforeEach(async () => {
  localStorage.clear();
  // 崩溃边界的 React 错误日志会打到 console.error，测试里静音。
  vi.spyOn(console, "error").mockImplementation(() => {});
  setEnglishDictLoader(async () => ({ ZH_TO_EN: FAKE_DICT }));
  await ensureEnglishDict();
  act(() => setLang("简体中文"));
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => {
    setEnglishDictLoader(null);
    setLang("简体中文");
  });
});

describe("错误边界崩溃面跟随语言切换（FL-12）", () => {
  it("根错误边界：中文 → English 立即换词（无需重挂载）", () => {
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>
    );
    expect(screen.getByText("应用遇到问题")).toBeTruthy();
    expect(screen.getByText("重试")).toBeTruthy();
    expect(screen.getByText("重新加载窗口")).toBeTruthy();

    act(() => setLang("English"));
    expect(screen.getByText("Something went wrong")).toBeTruthy();
    expect(screen.getByText("Retry")).toBeTruthy();
    expect(screen.getByText("Reload window")).toBeTruthy();
    expect(screen.queryByText("应用遇到问题")).toBeNull();

    act(() => setLang("简体中文"));
    expect(screen.getByText("应用遇到问题")).toBeTruthy();
  });

  it("小组件错误边界默认占位卡：中文 → English 立即换词（title 同步）", () => {
    render(
      <WidgetErrorBoundary instanceId="w1" type="clock">
        <Boom />
      </WidgetErrorBoundary>
    );
    expect(screen.getByText("此小组件出现问题")).toBeTruthy();
    expect(screen.getByTitle("重试")).toBeTruthy();

    act(() => setLang("English"));
    expect(screen.getByText("This widget hit a problem")).toBeTruthy();
    expect(screen.getByTitle("Retry")).toBeTruthy();
    expect(screen.queryByText("此小组件出现问题")).toBeNull();
  });
});
