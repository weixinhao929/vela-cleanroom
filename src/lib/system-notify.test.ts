/**
 * lib/system-notify · 留档领导者口径（P2-32）。
 *
 * 背景：`isRecorder()` 此前只认 `"widget-0"`。槽位映射按显示器设备名持久化，
 * `monitor.rs::assign_slots` 对已保存槽位不做压缩——拔掉 slot 0 那块屏后重启
 * 只剩 `widget-1`，此时系统通知镜像不落历史，`push:received` 连 OS toast 都
 * 不弹（两道判定都是 `isRecorder()` 先 return），用户完全无感知。
 *
 * 这里把口径钉成断言：是否留档/弹 toast 只取决于 lib/tauri 的
 * `isPrimaryWidgetWindow()`（与 boot-profile 的 P3-27 同一事实源）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const handlers = new Map<string, (e: { payload: unknown }) => void>();
  return {
    handlers,
    primary: { value: true },
    recordHistory: vi.fn(),
    notifyUser: vi.fn()
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, cb: (e: { payload: unknown }) => void) => {
    h.handlers.set(name, cb);
    return () => {};
  }
}));

vi.mock("./tauri", () => ({
  isTauri: () => true,
  isPrimaryWidgetWindow: () => h.primary.value
}));

vi.mock("./notifications", () => ({
  recordHistory: h.recordHistory,
  notifyUser: h.notifyUser
}));

vi.mock("./dnd", () => ({ dndSuppressing: () => false }));

vi.mock("../store/settings-store", () => ({
  useSettingsStore: {
    getState: () => ({ notifications: { systemListener: true, pushEnabled: true } })
  }
}));

/** 装监听并等到动态 import 链把 handler 注册好（ensureSystemNotifyListeners 幂等）。 */
async function install() {
  const mod = await import("./system-notify");
  mod.ensureSystemNotifyListeners();
  await vi.waitFor(() => {
    if (!h.handlers.has("push:received")) throw new Error("listeners not installed yet");
  });
}

describe("system-notify · 留档领导者（P2-32）", () => {
  beforeEach(() => {
    h.handlers.clear();
    h.recordHistory.mockClear();
    h.notifyUser.mockClear();
    h.primary.value = true;
    vi.resetModules();
  });

  it("无 slot 0 的主小组件窗（widget-N）仍落历史并弹 OS toast", async () => {
    await install();
    h.handlers.get("push:received")!({
      payload: { title: "构建完成", body: "全部用例通过", source: "ci" }
    });
    expect(h.recordHistory).toHaveBeenCalledWith("ci", "构建完成", "全部用例通过", "info");
    expect(h.notifyUser).toHaveBeenCalledWith("构建完成", "全部用例通过", { source: "app" });
  });

  it("非主小组件窗不落历史、不弹 toast（避免多屏各记一份 / ×N 打扰）", async () => {
    h.primary.value = false;
    await install();
    h.handlers.get("push:received")!({
      payload: { title: "构建完成", body: "全部用例通过", source: "ci" }
    });
    expect(h.recordHistory).not.toHaveBeenCalled();
    expect(h.notifyUser).not.toHaveBeenCalled();
  });

  it("系统通知镜像（sysnotify:captured）同样只由主小组件窗留档", async () => {
    await install();
    h.handlers.get("sysnotify:captured")!({
      payload: { id: 1, appName: "微信", title: "消息", body: "你好", aumid: "wechat" }
    });
    expect(h.recordHistory).toHaveBeenCalledWith("system", "微信：消息", "你好", "info");
  });
});
