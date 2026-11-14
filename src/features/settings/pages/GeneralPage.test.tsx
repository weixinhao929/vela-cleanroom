/**
 * 设置页「通用」（GeneralPage）行为测试：
 *  - 热键唤醒黑名单（P2-3 草稿语义）：逐键输入不落库（此前每键 setGeneral
 *    整快照落盘 + 跨窗广播），blur / Enter 提交才写入（normalizeBlacklist
 *    小写化 + 去重后入 store 与持久化快照）；
 *  - 卸载兜底（F4 unmount commit）：输入后不 blur 直接卸载（切页/关窗），
 *    store 仍收到一次提交；
 *  - 系统副作用开关（S4）：开机启动 / 桌面图标显隐在此页只写 store——下发
 *    （挂载对账 / 串行 / 失败回标）已收敛到 preference-actuator，页面不再
 *    直连 set_autostart / set_desktop_icons（断言见 lib/preference-actuator.test）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/* GeneralPage 的依赖链里有模块在顶层调用 isTauri()（先于测试体执行），
   mock 工厂共享态必须走 vi.hoisted，避免 TDZ。 */
const h = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null),
  tauriOn: false,
  /* 重置流程（P3 闸门兜底）用到的替身：Tauri 事件层 / 确认框 / 持久化闸门 / toast。 */
  emitMock: vi.fn(async (_event: string, _payload?: unknown): Promise<unknown> => undefined),
  confirmMock: vi.fn(async (_opts: unknown): Promise<boolean> => true),
  pauseMock: vi.fn((_timeoutMs?: number) => undefined),
  pauseThrows: false,
  releaseSpy: vi.fn(),
  toastMock: vi.fn((_msg: string) => undefined)
}));

vi.mock("../../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => h.tauriOn,
    invoke: (cmd: string, args?: unknown) => h.invokeMock(cmd, args)
  };
});
const { invokeMock } = h;
const setTauri = (v: boolean) => {
  h.tauriOn = v;
};

/* P3（重置闸门兜底）：resetVela 现在会 await 广播、失败时 release + 补发
   sync:persist-resume + 提示。四个外部依赖整体替换为可断言的替身（保留真身
   其余导出，避免同模块其它符号空悬）。 */
vi.mock("../../../lib/persist-gate", () => ({
  suspendPersistence: () => undefined,
  resumePersistence: () => undefined,
  isPersistSuspended: () => false,
  pauseOtherWindowsPersistence: (timeoutMs?: number) => {
    h.pauseMock(timeoutMs);
    if (h.pauseThrows) return Promise.reject(new Error("handshake failed"));
    return Promise.resolve(() => h.releaseSpy());
  }
}));
vi.mock("../../../components/PromptDialog", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../components/PromptDialog")>();
  return { ...mod, confirmDialog: (opts: unknown) => h.confirmMock(opts) };
});
vi.mock("../../../components/ToastHost", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../components/ToastHost")>();
  return { ...mod, showToast: (msg: string) => h.toastMock(msg) };
});
vi.mock("@tauri-apps/api/event", () => ({
  emit: (event: string, payload?: unknown) => h.emitMock(event, payload),
  listen: async () => () => undefined
}));

import { GeneralPage } from "./GeneralPage";
import { useSettingsStore } from "../../../store/settings-store";

const SETTINGS_KEY = "focus-desk.settings.v1";
const general = () => useSettingsStore.getState().general;
const snapshot = () =>
  JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as { general?: { hotkeyBlacklist?: string[] } };

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async () => null);
  setTauri(false);
  useSettingsStore.setState((s) => ({ general: { ...s.general, hotkeyBlacklist: [], launchOnStartup: false } }));
});

describe("GeneralPage · 热键唤醒黑名单（P2-3 草稿语义 + F4 卸载兜底）", () => {
  it("逐键输入只进草稿不落库；blur 提交落库（小写化）；Enter 提交同样落库", async () => {
    const user = userEvent.setup();
    render(<GeneralPage />);
    const input = screen.getByPlaceholderText("game.exe, player.exe") as HTMLInputElement;
    await user.type(input, "A.EXE");
    // 键入期间 store 从未收到半成品草稿。
    expect(general().hotkeyBlacklist).toEqual([]);
    // blur（点走焦点）提交：normalizeBlacklist 小写化后入库。
    await user.tab();
    expect(general().hotkeyBlacklist).toEqual(["a.exe"]);
    expect(snapshot().general?.hotkeyBlacklist).toEqual(["a.exe"]);

    // Enter 提交：输入框承载整份逗号分隔列表，追加第二条后提交，去重与小写化同口径。
    await user.type(input, ", b.exe{enter}");
    expect(general().hotkeyBlacklist).toEqual(["a.exe", "b.exe"]);
    expect(snapshot().general?.hotkeyBlacklist).toEqual(["a.exe", "b.exe"]);

    // 整表替换语义 + 半角/全角分号与全角逗号、空白段切分，重复项去重。
    // （全角分号「；」曾不在分隔符表内，中文输入法整段会被当单条——已修，此处锁定。）
    await user.clear(input);
    await user.type(input, "a.exe, c.exe;d.exe；e.exe，  {enter}");
    expect(general().hotkeyBlacklist).toEqual(["a.exe", "c.exe", "d.exe", "e.exe"]);
  });

  it("卸载兜底（F4）：输入后不 blur 直接卸载 → store 仍收到提交并落库", async () => {
    const user = userEvent.setup();
    const view = render(<GeneralPage />);
    const input = screen.getByPlaceholderText("game.exe, player.exe");
    await user.type(input, "game.exe");
    expect(general().hotkeyBlacklist).toEqual([]);
    // 切页 / 关窗：不触发 blur，卸载 effect 补一次提交。
    view.unmount();
    expect(general().hotkeyBlacklist).toEqual(["game.exe"]);
    expect(snapshot().general?.hotkeyBlacklist).toEqual(["game.exe"]);
  });

  it("草稿与库同值时卸载不产生多余写入（值未变不写）", async () => {
    useSettingsStore.setState((s) => ({ general: { ...s.general, hotkeyBlacklist: ["x.exe"] } }));
    const view = render(<GeneralPage />);
    // 不动输入框（草稿 == 持久值），直接卸载：commitBlacklist 比对后不写。
    view.unmount();
    expect(general().hotkeyBlacklist).toEqual(["x.exe"]);
  });
});

describe("GeneralPage · 系统副作用开关只写 store（S4）", () => {
  it("开机启动：拨开关写 store，页面不再直连 set_autostart / get_autostart", async () => {
    setTauri(true);
    render(<GeneralPage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("switch", { name: "开机启动" }));
    // 即时视觉反馈来自 store 订阅；下发在 SystemPrefsSync（执行器）那条线上。
    expect(general().launchOnStartup).toBe(true);
    const cmds = invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(cmds).not.toContain("set_autostart");
    expect(cmds).not.toContain("get_autostart");
  });

  it("桌面图标：拨开关只写 store，页面不再直连 set_desktop_icons / get_desktop_icons", async () => {
    setTauri(true);
    useSettingsStore.setState((s) => ({ general: { ...s.general, showDesktopIcons: true } }));
    render(<GeneralPage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("switch", { name: "显示桌面图标" }));
    expect(general().showDesktopIcons).toBe(false);
    const cmds = invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(cmds).not.toContain("set_desktop_icons");
    expect(cmds).not.toContain("get_desktop_icons");
  });
});

/* P3（重置闸门兜底）：resetVela 此前 `void emit("app:reload-all")` 不 await、
   也不捕获 pause-ack 的 release——事件一旦丢失，其他窗口永久停在
   persist-suspended（防抖落盘全被丢弃）直到手动重启。修复口径：await 广播
   （1.2s 超时 + 1 次重试）；失败时 release + 补发 sync:persist-resume + 用户
   可见提示；成功路径仍保持闸门到 reload（不 release）。 */
describe("GeneralPage · 重置闸门兜底（P3）", () => {
  let reloadSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setTauri(true);
    h.emitMock.mockReset();
    h.emitMock.mockImplementation(async () => undefined);
    h.confirmMock.mockReset();
    h.confirmMock.mockResolvedValue(true);
    h.pauseMock.mockReset();
    h.releaseSpy.mockReset();
    h.toastMock.mockReset();
    // jsdom 的 location.reload 不可 spy（只读不可配置）：整体替换 location。
    reloadSpy = vi.fn();
    vi.stubGlobal("location", { reload: reloadSpy });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** 打开通用页并点「重置 Vela」（确认框替身恒返回 true）。 */
  async function clickReset() {
    const user = userEvent.setup();
    render(<GeneralPage />);
    const row = screen.getByText("重置 Vela").closest(".tm-setting-row") as HTMLElement;
    await user.click(row.querySelector("button") as HTMLButtonElement);
  }

  const reloadAllCalls = () => h.emitMock.mock.calls.filter(([event]) => event === "app:reload-all");

  it("广播成功：不 release 闸门、不发 resume、无提示，直接 reload", async () => {
    await clickReset();
    await waitFor(() => expect(reloadSpy).toHaveBeenCalled(), { timeout: 4000 });
    expect(reloadAllCalls()).toHaveLength(1);
    expect(h.releaseSpy).not.toHaveBeenCalled();
    expect(h.emitMock).not.toHaveBeenCalledWith("sync:persist-resume", expect.anything());
    expect(h.toastMock).not.toHaveBeenCalled();
  });

  it("广播失败：1 次重试后 release + 补发 sync:persist-resume + 用户提示，再 reload", async () => {
    h.emitMock.mockImplementation(async (event: string) => {
      if (event === "app:reload-all") throw new Error("event bus down");
      return undefined;
    });
    await clickReset();
    await waitFor(() => expect(reloadSpy).toHaveBeenCalled(), { timeout: 6000 });
    // 首发 + 1 次重试（此前只发一次且不 await，丢了没人知道）。
    expect(reloadAllCalls()).toHaveLength(2);
    // 只解除**其他**窗口的暂停：resume 载荷带发起方 label。
    expect(h.emitMock).toHaveBeenCalledWith("sync:persist-resume", expect.any(String));
    expect(h.releaseSpy).toHaveBeenCalledTimes(1);
    expect(h.toastMock).toHaveBeenCalledTimes(1);
  });
});

describe("GeneralPage · 重置广播失败 + 握手失败（P3 兜底仍补发 resume）", () => {
  it("pause 握手自身失败（无 release）时：广播失败仍补发 sync:persist-resume 并提示", async () => {
    setTauri(true);
    h.pauseThrows = true;
    h.emitMock.mockReset();
    h.emitMock.mockImplementation(async (event: string) => {
      if (event === "app:reload-all") throw new Error("event bus down");
      return undefined;
    });
    h.confirmMock.mockReset();
    h.confirmMock.mockResolvedValue(true);
    h.releaseSpy.mockReset();
    h.toastMock.mockReset();
    const reloadSpy = vi.fn();
    vi.stubGlobal("location", { reload: reloadSpy });
    try {
      const user = userEvent.setup();
      render(<GeneralPage />);
      const row = screen.getByText("重置 Vela").closest(".tm-setting-row") as HTMLElement;
      await user.click(row.querySelector("button") as HTMLButtonElement);
      await waitFor(() => expect(reloadSpy).toHaveBeenCalled(), { timeout: 6000 });
      // 握手失败前 pause 可能已送达对端——resume 必须补发（否则对端永久停摆）。
      expect(h.emitMock).toHaveBeenCalledWith("sync:persist-resume", expect.any(String));
      expect(h.toastMock).toHaveBeenCalledTimes(1);
      // 没有 release 可调（握手失败路径已自行复位本窗闸门）。
      expect(h.releaseSpy).not.toHaveBeenCalled();
    } finally {
      h.pauseThrows = false;
      vi.unstubAllGlobals();
    }
  });
});
