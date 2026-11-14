import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  tauri: true,
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
}));

vi.mock("./tauri", () => ({
  isTauri: () => hoisted.tauri,
  invoke: hoisted.invoke,
  invokeWithTimeout: hoisted.invoke
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: () => Promise.resolve(() => {}) }));

import {
  deleteEmail,
  fetchEmails,
  loadEmailAccounts,
  markEmailSeen,
  saveEmailAccounts,
  testEmailAccount
} from "./email";
import { cleanGalleryThumbs, deleteGalleryFile, importGalleryBytes, importGalleryFile } from "./gallery-api";
import { deleteSketchImage, readSketchImage, saveSketchImage } from "./sketch-api";
import {
  getAppDockCapabilities,
  launchAppDockItem,
  listRunningAppDock,
  resolveAppDockPaths,
  revealAppDockItem,
  setTaskbarAutohide
} from "./appdock-api";
import { getTaskbarNetEnabled, setTaskbarNetEnabled, setTaskbarNetWidth, taskbarNetHeartbeat } from "./taskbar-net";
import { listMonitors } from "./monitors";
import { downloadUpdate, getUpdateInfo, installUpdate } from "./update-flow";

const ACCOUNT = { server: "imap.example.com", port: 993, email: "a@b.c", password: "", use_tls: true };

beforeEach(() => {
  hoisted.tauri = true;
  hoisted.invoke.mockReset();
  hoisted.invoke.mockResolvedValue(null);
});

describe("域级 API · 命令映射", () => {
  it("邮件", async () => {
    await loadEmailAccounts();
    await saveEmailAccounts([ACCOUNT]);
    await testEmailAccount(ACCOUNT);
    await fetchEmails(ACCOUNT, 10);
    await markEmailSeen(ACCOUNT, "u1");
    await deleteEmail(ACCOUNT, "u1");
    expect(hoisted.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "load_email_accounts",
      "save_email_accounts",
      "test_email_account",
      "fetch_emails",
      "mark_email_seen",
      "delete_email"
    ]);
  });

  it("图库 / 涂鸦", async () => {
    await importGalleryFile("C:/a.png");
    await importGalleryBytes(new Uint8Array([1, 2]), "a.png");
    await deleteGalleryFile("C:/g/a.png");
    await cleanGalleryThumbs();
    await readSketchImage("w1");
    await saveSketchImage("w1", "data:image/png;base64,AAA");
    await deleteSketchImage("w1");
    expect(hoisted.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "gallery_import_file",
      "gallery_import_bytes",
      "gallery_delete_file",
      "gallery_clean_thumbs",
      "read_sketch_image",
      "save_sketch_image",
      "delete_sketch_image"
    ]);
    expect(hoisted.invoke.mock.calls[1]?.[1]).toEqual({ bytes: [1, 2], name: "a.png" });
  });

  it("AppDock", async () => {
    await getAppDockCapabilities();
    await resolveAppDockPaths(["C:/a.exe"]);
    await launchAppDockItem({ path: "C:/a.exe", kind: "app" });
    await revealAppDockItem("C:/a.exe");
    await listRunningAppDock();
    await setTaskbarAutohide(true);
    expect(hoisted.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "appdock_capabilities",
      "appdock_resolve",
      "appdock_launch",
      "appdock_reveal",
      "appdock_running",
      "taskbar_set_autohide"
    ]);
    expect(hoisted.invoke.mock.calls[2]?.[1]).toEqual({ path: "C:/a.exe", kind: "app", args: null });
  });

  it("任务栏网速条 / 显示器 / 更新", async () => {
    await getTaskbarNetEnabled();
    await setTaskbarNetEnabled(true);
    await taskbarNetHeartbeat();
    await setTaskbarNetWidth(123);
    await listMonitors();
    await getUpdateInfo();
    await downloadUpdate({ url: "https://x/y", expectedSha256: "abc" });
    await installUpdate("C:/dl/setup.exe");
    expect(hoisted.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "get_taskbar_net_enabled",
      "set_taskbar_net_enabled",
      "taskbar_net_heartbeat",
      "set_taskbar_net_width",
      "list_monitors",
      "get_update_info",
      "download_update",
      "install_update"
    ]);
  });

  it("浏览器模式：读接口降级，写接口不抛（fire-and-forget）", async () => {
    hoisted.tauri = false;
    await expect(loadEmailAccounts()).resolves.toEqual([]);
    await expect(fetchEmails(ACCOUNT)).resolves.toEqual([]);
    await expect(readSketchImage("w1")).resolves.toBeNull();
    await expect(getAppDockCapabilities()).resolves.toEqual({ snapshot: false });
    await expect(getTaskbarNetEnabled()).resolves.toBe(false);
    await expect(writeSketch()).resolves.toBeUndefined();
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });
});

function writeSketch(): Promise<void> {
  return saveSketchImage("w1", "data:image/png;base64,AAA");
}
