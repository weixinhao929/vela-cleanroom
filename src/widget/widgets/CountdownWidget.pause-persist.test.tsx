/**
 * F4-17：倒计时状态写盘节流（运行中最多 3s 一次）与「暂停」之间的空档。
 *
 * 旧行为：暂停只改 React state，不触发写盘——暂停后 ≤3s 内异常退出（断电 /
 * 强杀 / 崩溃）时盘上仍是 `running:true` + 旧 `endAt`，重载后按 endAt 续跑，
 * 暂停形同没按。现在停止边沿（暂停 / 结束 / 重置）强制写一次。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { CountdownWidget } from "./CountdownWidget";
import { __resetMirrorSyncStateForTests } from "../../lib/local-backup";

vi.mock("../../lib/tauri", async (importOriginal) =>
  (await import("../../test/tauri-mock")).tauriModuleMock(importOriginal, { isTauri: false })
);

const ID = "cd-pause-persist";
const stateKey = `focus-desk.countdown.state.${ID}`;

const persisted = () => JSON.parse(localStorage.getItem(stateKey) || "{}");

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  __resetMirrorSyncStateForTests();
});

describe("CountdownWidget 暂停立即落盘（F4-17）", () => {
  it("暂停后盘上 running 立刻变 false，无需等 3s 节流窗口", async () => {
    render(<CountdownWidget instanceId={ID} />);

    fireEvent.click(screen.getByRole("button", { name: "开始倒计时" }));
    // 跑一段：运行期写盘走 3s 节流，先落一次 running:true。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(persisted().running).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "暂停倒计时" }));
    // 不推进任何定时器：停止边沿必须已经写盘。
    expect(persisted().running).toBe(false);
    expect(persisted().left).toBeGreaterThan(0);
  });
});
