/**
 * 快捷方式配置（ShortcutsConfig）·「文件夹点击预览」入口（FSet-08）
 * + 自动整理「整理所选」写前现读（F7-01）。
 *
 * `config.folderPreview` 默认 true，但完整设置页的 `ShortcutsConfig` 此前没有
 * 对应行——从「设置 → 快捷方式」进入的用户关不掉该功能，只能回桌面卡片点齿轮
 * 弹层（quick-config-fields 的 QUICK 表）才能改。这里钉住设置页行存在、
 * 读写口径与 schema（`!== false`）一致。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/* F7-01：扫描 / classify 走两段 IPC（scan_auto_organize → classify_path），
   mock 掉 Tauri 才能驱动「立即扫描 → 整理所选」。 */
const h = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null),
  /** classify_path 调用计数（用于在第一个异步窗内注入并发写入）。 */
  classifyCalls: 0
}));

vi.mock("../../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: (cmd: string, args?: unknown) => h.invokeMock(cmd, args)
  };
});

import { ShortcutsConfig } from "./shortcuts";
import { ROW_FOLDER_PREVIEW } from "../settings-rows";
import { loadCustomShortcuts, type CustomShortcut } from "../../../widget/shortcuts-shared";
import { loadWidgetConfig, saveWidgetConfig } from "../../../widget/widget-config";
import { defaultWidgetConfig, type WidgetConfigOf } from "../../../widget/config-schemas";

/** 设置页读到的配置一定过 schema（默认值单源）：夹具 = spec 默认值 + 本用例补丁。 */
const cfg = <T extends string>(type: T, patch: Record<string, unknown> = {}) =>
  ({ ...defaultWidgetConfig(type), ...patch }) as WidgetConfigOf<T>;

function mount(config: Record<string, unknown> = {}) {
  const update = vi.fn();
  const utils = render(<ShortcutsConfig config={cfg("shortcuts", config)} update={update} instanceId="sc-probe" />);
  return { ...utils, update };
}

beforeEach(() => {
  localStorage.clear();
  h.classifyCalls = 0;
  h.invokeMock.mockReset();
  h.invokeMock.mockImplementation(async () => null);
});

describe("ShortcutsConfig · 文件夹点击预览（FSet-08）", () => {
  it("设置页渲染出该行与开关，未设置时默认开启（与 schema 默认 true 一致）", () => {
    const { container } = mount();
    const titles = [...container.querySelectorAll(".tm-setting-title")].map((n) => n.textContent?.trim());
    expect(titles).toContain(ROW_FOLDER_PREVIEW);
    expect(screen.getByRole("switch", { name: ROW_FOLDER_PREVIEW })).toHaveAttribute("aria-checked", "true");
  });

  it("关闭开关写回 folderPreview:false", () => {
    const { update } = mount();
    fireEvent.click(screen.getByRole("switch", { name: ROW_FOLDER_PREVIEW }));
    expect(update).toHaveBeenCalledWith({ folderPreview: false });
  });

  it("已是 false 时呈现关闭态，点回开启写 folderPreview:true", () => {
    const { update } = mount({ folderPreview: false });
    const sw = screen.getByRole("switch", { name: ROW_FOLDER_PREVIEW });
    expect(sw).toHaveAttribute("aria-checked", "false");
    fireEvent.click(sw);
    expect(update).toHaveBeenCalledWith({ folderPreview: true });
  });
});

/**
 * F7-01：「整理所选」整表写 `customShortcuts` 的基底曾是 props 派生的陈旧快照，
 * 而 classify 是逐文件的异步 IPC 窗——期间桌面卡片侧并发入列（拖入 / 监视目录
 * 落地触发的 auto-organize:add-batch）的新条目会被整表写回静默抹掉。修复后
 * 写前现读权威配置 + 按 normShortcutPath 去重再合并。
 */
describe("AutoOrganizeEditor ·「整理所选」写前现读（F7-01）", () => {
  const ID = "sc-org";
  const CONCURRENT: CustomShortcut = {
    id: "c-concurrent",
    label: "并发入列",
    path: "C:\\watch\\concurrent.txt",
    kind: "file"
  };
  const SCANNED = ["C:\\watch\\a.txt", "C:\\watch\\b.txt", "C:\\watch\\c.txt"];

  it("classify 异步窗内并发新增的条目不被「整理所选」的整表写回抹掉", async () => {
    const user = userEvent.setup();
    saveWidgetConfig(ID, { customShortcuts: [] });
    h.invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "scan_auto_organize") return SCANNED;
      if (cmd === "classify_path") {
        h.classifyCalls += 1;
        /* 第一个文件还在 classify 时，桌面侧并发入列一条（旧实现此条必丢）。 */
        if (h.classifyCalls === 1) {
          saveWidgetConfig(ID, { ...loadWidgetConfig(ID), customShortcuts: [CONCURRENT] });
        }
        const path = (args as { path: string }).path;
        return { label: path, kind: "file", path };
      }
      return null;
    });
    // update 模拟真实页面：以权威存储为基底落盘。
    const update = vi.fn((patch: Record<string, unknown>) => {
      saveWidgetConfig(ID, { ...loadWidgetConfig(ID), ...patch });
    });
    render(
      <ShortcutsConfig
        config={cfg("shortcuts", { autoOrganize: { watchPath: "C:\\watch" } })}
        update={update}
        instanceId={ID}
      />
    );

    await user.click(screen.getByRole("button", { name: "立即扫描" }));
    await user.click(await screen.findByRole("button", { name: "整理所选" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ customShortcuts: expect.any(Array) }))
    );

    const saved = loadCustomShortcuts(loadWidgetConfig(ID)).map((s) => s.path);
    // 并发条目在首位（写前现读的权威基底），三条扫描结果全在，且无重复。
    expect(saved).toEqual([CONCURRENT.path, ...SCANNED]);
    expect(new Set(saved).size).toBe(saved.length);
  });
});
