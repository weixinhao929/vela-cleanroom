import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  tauri: true,
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
}));

vi.mock("./tauri", () => ({
  isTauri: () => hoisted.tauri,
  invoke: hoisted.invoke
}));

import {
  applyLiveFolders,
  cancelDeleteBatch,
  cancelTransfer,
  createEntry,
  deleteBatchWithUndo,
  deleteWithUndo,
  knownDirs,
  listDirectory,
  readImageDataUrl,
  readTextPreview,
  renamePath,
  transferIntoDir,
  undoDelete
} from "./file-api";

beforeEach(() => {
  hoisted.tauri = true;
  hoisted.invoke.mockReset();
  hoisted.invoke.mockResolvedValue(null);
});

describe("file-api", () => {
  it("列表 / 常用目录 / 预览参数映射", async () => {
    hoisted.invoke.mockResolvedValueOnce({ entries: [], truncated: false });
    await listDirectory("C:/", true);
    hoisted.invoke.mockResolvedValueOnce({ desktop: "C:/Desktop" });
    await knownDirs();
    await readImageDataUrl("C:/a.png");
    await readTextPreview("C:/a.txt", "C:/", 2048);
    expect(hoisted.invoke.mock.calls).toEqual([
      ["list_directory", { path: "C:/", showHidden: true }],
      ["known_dirs"],
      ["read_image_data_url", { path: "C:/a.png" }],
      ["read_text_preview", { path: "C:/a.txt", root: "C:/", maxBytes: 2048 }]
    ]);
  });

  it("创建 / 重命名 / 监视 / 删除 / 传输 / 取消映射", async () => {
    await createEntry("C:/", "a.txt", false);
    await renamePath("C:/a.txt", "C:/b.txt");
    await applyLiveFolders([{ instanceId: "w1", path: "C:/" }]);
    await deleteWithUndo("C:/a.txt");
    await deleteBatchWithUndo(["C:/a.txt"], "w1");
    await undoDelete("t1");
    await transferIntoDir(["C:/a.txt"], "C:/d", true, "w1");
    await cancelDeleteBatch("w1");
    await cancelTransfer("w1");
    expect(hoisted.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "create_entry",
      "rename_path",
      "apply_live_folders",
      "delete_with_undo",
      "delete_batch_with_undo",
      "undo_delete",
      "transfer_into_dir",
      "cancel_delete_batch",
      "cancel_transfer"
    ]);
  });

  it("浏览器模式：只读接口降级，写操作 reject", async () => {
    hoisted.tauri = false;
    await expect(listDirectory("C:/", false)).resolves.toEqual({ entries: [], truncated: false });
    await expect(knownDirs()).resolves.toEqual({});
    await expect(applyLiveFolders([])).resolves.toEqual([]);
    await expect(deleteWithUndo("C:/a")).rejects.toThrow("需要桌面版");
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });
});
