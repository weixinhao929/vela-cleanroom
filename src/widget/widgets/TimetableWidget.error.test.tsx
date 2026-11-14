/**
 * ERR-1：课表导入的命令错误解析（组件级，seam = invoke 拒绝值 × 错误条文案）。
 *
 * Rust 的 db 形状拒绝是 `{ message }`（序列化 DbError），不是前端 Error。
 * 基线 `e instanceof Error ? e.message : tr("读取文件失败")` 会把它判成
 * 「非 Error」，错误条只剩兜底文案；未知值经 String() 还会变成 [object Object]。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const invokeMock = vi.fn();
const openMock = vi.fn();

vi.mock("@tauri-apps/api/core", async () =>
  (await import("../../test/tauri-mock")).coreMock((...args: unknown[]) => invokeMock(...args))
);
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => openMock(...args)
}));
vi.mock("@tauri-apps/api/event", async () => (await import("../../test/tauri-mock")).eventMock());

import { TimetableWidget } from "./TimetableWidget";

const ID = "tt-err";

describe("ERR-1 课表导入错误条显示命令错误文案", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    openMock.mockResolvedValue("C:/x.xlsx");
  });

  it("read_excel_sheet 拒绝 { message: '文件损坏' }：错误条含「文件损坏」，不含 [object Object]", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "read_excel_sheet") throw { message: "文件损坏" };
      return null;
    });
    const user = userEvent.setup();
    render(<TimetableWidget instanceId={ID} />);

    await user.click(screen.getByRole("button", { name: /导入课表/ }));

    const bar = await screen.findByText(/文件损坏/);
    expect(bar.closest(".tt-error")?.textContent).toContain("文件损坏");
    expect(document.querySelector(".tt-error")?.textContent ?? "").not.toContain("[object Object]");
  });

  it("read_excel_sheet 以裸串拒绝：错误条原样显示该串（既有语义不变）", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "read_excel_sheet") throw "权限不足";
      return null;
    });
    const user = userEvent.setup();
    render(<TimetableWidget instanceId={ID} />);

    await user.click(screen.getByRole("button", { name: /导入课表/ }));

    expect(await screen.findByText(/权限不足/)).toBeInTheDocument();
  });

  it("read_excel_sheet 以空值拒绝：仍回退「读取文件失败」", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "read_excel_sheet") throw null;
      return null;
    });
    const user = userEvent.setup();
    render(<TimetableWidget instanceId={ID} />);

    await user.click(screen.getByRole("button", { name: /导入课表/ }));

    expect(await screen.findByText(/读取文件失败/)).toBeInTheDocument();
  });
});
