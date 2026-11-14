/**
 * FE-14（第九轮审查）：更新页无签名清单的自动安装入口阻断——
 * GitHub 302 兜底直链与 Insider Releases API 清单天然无 sha256/sig，
 * 主按钮「下载并安装」点击后必被 Rust download_update fail-closed 拒绝
 * （system_integration.rs）。修复后该场景改渲染「打开下载页」主按钮 +
 * autoInstallBlockReason 的阻断文案；带签名清单（sha256+sig 成对且验签
 * 通过）仍走原「下载并安装」入口，Rust 侧二次把关不动。
 *
 * 浏览器态断言不了按钮区（isTauri=false 只渲染占位），此处按
 * GeneralPage.test.tsx 的 vi.hoisted 共享态模式把 isTauri/invoke 打桩成
 * 桌面态，经「打开页面自动检查」effect 走真实 check() 链路。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

/* UpdatePage 依赖链里有模块在顶层调用 isTauri()（先于测试体执行），
   mock 工厂共享态必须走 vi.hoisted，避免 TDZ。 */
const h = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null),
  tauriOn: false
}));

vi.mock("../../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => h.tauriOn,
    invoke: (cmd: string, args?: unknown) => h.invokeMock(cmd, args)
  };
});

import { UpdatePage } from "./UpdatePage";
import { useSettingsStore } from "../../../store/settings-store";
import { UNSIGNED_INSTALL_BLOCKED } from "../../../lib/update-flow";

/** 更新源清单 JSON（extra 覆盖 sha256/sig 即带签名形态）。 */
const manifestJson = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: "0.2.0",
    notes: "修复若干问题",
    url: "https://example.com/Vela-win-Setup.exe",
    ...extra
  });

/** 桌面态 invoke 分发：当前版本 0.1.0，更新源返回 0.2.0 清单。 */
const stubDesktop = (manifest: string) => {
  h.tauriOn = true;
  h.invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === "get_update_info") return { current_version: "0.1.0" };
    if (cmd === "fetch_url_text") return manifest;
    if (cmd === "verify_update_manifest") return true;
    return null;
  });
};

beforeEach(() => {
  localStorage.clear();
  h.invokeMock.mockReset();
  h.tauriOn = false;
  useSettingsStore.setState((s) => ({
    extra: { ...s.extra, updateEndpoint: "https://example.com/vela-latest.json", updateSkipVersion: "" }
  }));
});

describe("UpdatePage · FE-14 无签名清单阻断自动安装入口", () => {
  it("无签名清单：不渲染「下载并安装」主按钮，改渲染「打开下载页」+ 阻断原因", async () => {
    stubDesktop(manifestJson());
    render(<UpdatePage />);
    // 自动检查完成后出现新版本操作区。
    await waitFor(() => expect(screen.getByText("更新源版本")).toBeInTheDocument());
    expect(screen.getByText("v0.2.0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /下载并安装/ })).toBeNull();
    // 主操作改为外链下载页（manifest.url 走 openExternal 通道）。
    expect(screen.getByRole("button", { name: /打开下载页/ })).toBeInTheDocument();
    // 阻断原因 = update-flow 的 UNSIGNED_INSTALL_BLOCKED 同口径文案。
    expect(screen.getByTestId("update-unsigned-reason")).toHaveTextContent(UNSIGNED_INSTALL_BLOCKED);
    // 跳过此版本入口保留（阻断的是自动安装，不是版本管理）。
    expect(screen.getByRole("button", { name: /跳过此版本/ })).toBeInTheDocument();
  });

  it("带签名清单（sha256+sig 成对且验签通过）：仍渲染「下载并安装」主按钮", async () => {
    stubDesktop(manifestJson({ sha256: "a".repeat(64), sig: "test-sig==" }));
    render(<UpdatePage />);
    await waitFor(() => expect(screen.getByRole("button", { name: /下载并安装 v0\.2\.0/ })).toBeInTheDocument());
    expect(screen.queryByTestId("update-unsigned-reason")).toBeNull();
    expect(screen.getByRole("button", { name: /打开下载页/ })).toBeInTheDocument();
  });
});

/* F6-03：安装包文件名与「更新源地址」同口径——输入期只进草稿，失焦 / Enter
   才写 store；此前每键一次 setExtra（全量快照 + localStorage + SQLite IPC）。 */
describe("UpdatePage · 安装包文件名草稿（F6-03）", () => {
  const artifactInput = () => screen.getByLabelText("安装包文件名") as HTMLInputElement;

  it("逐键输入不写 store，失焦一次性提交并 trim", () => {
    stubDesktop(manifestJson());
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, updateArtifact: "Vela-win-Setup.exe" } }));
    render(<UpdatePage />);
    const input = artifactInput();
    fireEvent.change(input, { target: { value: "V" } });
    fireEvent.change(input, { target: { value: "Vela.exe " } });
    expect(input.value).toBe("Vela.exe ");
    // 输入期：持久值不动（此前每个按键都写一次）。
    expect(useSettingsStore.getState().extra.updateArtifact).toBe("Vela-win-Setup.exe");

    fireEvent.blur(input);
    expect(useSettingsStore.getState().extra.updateArtifact).toBe("Vela.exe");
  });

  it("Enter 提交且不重复写：值未变时不再 setExtra", () => {
    stubDesktop(manifestJson());
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, updateArtifact: "Vela-win-Setup.exe" } }));
    render(<UpdatePage />);
    const input = artifactInput();
    fireEvent.change(input, { target: { value: "Vela-win-Setup.exe" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useSettingsStore.getState().extra.updateArtifact).toBe("Vela-win-Setup.exe");
  });
});

/* F6-04：定时检查频率回显严格匹配规范值（0 / 24 / 168）。此前按阈值分桶，
   导入得到的 48 显示「每天」而调度器按 48 小时执行。 */
describe("UpdatePage · 定时检查频率非规范值回显（F6-04）", () => {
  it("48 小时不再冒充「每天」：补一段据实的「每 48 小时」且不被选中", () => {
    stubDesktop(manifestJson());
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, updateCheckIntervalHours: 48 } }));
    render(<UpdatePage />);
    expect(screen.getByText("每 48 小时")).toBeInTheDocument();
    const daily = screen.getByRole("radio", { name: "每天" });
    expect(daily.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("radio", { name: "每 48 小时" }).getAttribute("aria-checked")).toBe("true");
  });

  it("规范值 168 显示「每周」选中；点「每天」写回 24", () => {
    stubDesktop(manifestJson());
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, updateCheckIntervalHours: 168 } }));
    render(<UpdatePage />);
    expect(screen.queryByText(/^每 \d+ 小时$/)).toBeNull();
    expect(screen.getByRole("radio", { name: "每周" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByRole("radio", { name: "每天" }));
    expect(useSettingsStore.getState().extra.updateCheckIntervalHours).toBe(24);
  });
});

/* P3（草稿丢失）：安装包名只在 blur / Enter 提交，焦点仍在输入框时关窗
   （pagehide）不触发 blur，草稿随文档销毁。pagehide 兜底提交一次。
   兼容性取舍：只监听 pagehide 不监听 beforeunload——后者在 WebView2 关窗
   路径上会参与「是否允许离开」的判定，可能弹出无意义的确认；pagehide 在
   关窗 / reload 都会触发，语义足够。 */
describe("UpdatePage · 安装包名 pagehide 兜底提交（P3）", () => {
  beforeEach(() => {
    /* 本组只关心草稿提交，关掉自动检查避免异步 check() 的 act 噪音。 */
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, autoCheckUpdates: false } }));
  });
  const artifactInput = () => screen.getByLabelText("安装包文件名") as HTMLInputElement;
  /* 包 act：pagehide 会经 setExtra 改动 store，触发 UpdatePage 重渲染。 */
  const firePageHide = () => act(() => window.dispatchEvent(new Event("pagehide")));

  it("输入后触发 pagehide：草稿被提交（焦点仍在输入框，blur 不会来）", () => {
    stubDesktop(manifestJson());
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, updateArtifact: "Vela-win-Setup.exe" } }));
    render(<UpdatePage />);
    const input = artifactInput();
    fireEvent.change(input, { target: { value: " Vela-2.exe " } });
    expect(input.value).toBe(" Vela-2.exe ");
    expect(useSettingsStore.getState().extra.updateArtifact).toBe("Vela-win-Setup.exe");
    // 关窗：只来 pagehide，没有 blur。
    firePageHide();
    expect(useSettingsStore.getState().extra.updateArtifact).toBe("Vela-2.exe");
  });

  it("pagehide 时草稿与持久值相同：不产生多余写入", () => {
    stubDesktop(manifestJson());
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, updateArtifact: "Vela-win-Setup.exe" } }));
    const spy = vi.spyOn(useSettingsStore.getState(), "setExtra");
    render(<UpdatePage />);
    fireEvent.change(artifactInput(), { target: { value: "Vela-win-Setup.exe" } });
    firePageHide();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("卸载后 pagehide 监听已移除：不再写 store", () => {
    stubDesktop(manifestJson());
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, updateArtifact: "Vela-win-Setup.exe" } }));
    const view = render(<UpdatePage />);
    fireEvent.change(artifactInput(), { target: { value: "Vela-3.exe" } });
    view.unmount();
    firePageHide();
    expect(useSettingsStore.getState().extra.updateArtifact).toBe("Vela-win-Setup.exe");
  });
});
