import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

/**
 * FW2-07（P3）：文件哈希没有代际守卫——先拖 2GB 再拖小文件时，小文件结果先
 * 出现、随后被大文件的旧结果覆盖，忙碌提示也提前消失。现在每次开算领一个
 * runSeq，所有 setState 前校验「我仍是当前代」，busy 只由当前代收尾。
 */
const mocks = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, invoke: mocks.invoke, isTauri: () => true };
});

import { ConverterPane } from "./ConverterPane";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const p = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { p, resolve, reject };
}

const bundle = (md5: string) => ({
  md5,
  sha1: `${md5}-sha1`,
  sha256: `${md5}-sha256`,
  sha512: `${md5}-sha512`,
  bytes: 1024
});

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset();
});

describe("ConverterPane 文件哈希代际（FW2-07）", () => {
  it("旧（大文件）结果迟到不覆盖新（小文件）结果，忙碌提示按代际收尾", async () => {
    const big = deferred<ReturnType<typeof bundle>>();
    const small = deferred<ReturnType<typeof bundle>>();
    mocks.invoke.mockReturnValueOnce(big.p).mockReturnValueOnce(small.p);

    const view = render(<ConverterPane tab="hash" dragOver={false} dropRequest={{ path: "big.iso", seq: 1 }} />);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByText("正在计算…")).toBeInTheDocument();

    // 第二代：又拖入一个小文件（大文件仍在算）。
    view.rerender(<ConverterPane tab="hash" dragOver={false} dropRequest={{ path: "small.txt", seq: 2 }} />);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(screen.getByText("正在计算…")).toBeInTheDocument();

    // 小文件先完成：结果上屏、忙碌提示收起。
    await act(async () => {
      small.resolve(bundle("md5-small"));
    });
    expect(screen.getByText("md5-small")).toBeInTheDocument();
    expect(screen.queryByText("正在计算…")).toBeNull();

    // 大文件旧结果迟到：必须被丢弃（不覆盖、不重新点起忙碌态）。
    await act(async () => {
      big.resolve(bundle("md5-big"));
    });
    expect(screen.getByText("md5-small")).toBeInTheDocument();
    expect(screen.queryByText("md5-big")).toBeNull();
    expect(screen.queryByText("正在计算…")).toBeNull();
    view.unmount();
  });

  it("旧代失败不污染新代结果（错误文案同样按代际丢弃）", async () => {
    const big = deferred<ReturnType<typeof bundle>>();
    const small = deferred<ReturnType<typeof bundle>>();
    mocks.invoke.mockReturnValueOnce(big.p).mockReturnValueOnce(small.p);

    const view = render(<ConverterPane tab="hash" dragOver={false} dropRequest={{ path: "big.iso", seq: 1 }} />);
    view.rerender(<ConverterPane tab="hash" dragOver={false} dropRequest={{ path: "small.txt", seq: 2 }} />);
    await act(async () => {
      small.resolve(bundle("md5-small"));
    });
    await act(async () => {
      big.reject(new Error("读文件失败"));
    });
    expect(screen.getByText("md5-small")).toBeInTheDocument();
    expect(screen.queryByText(/读文件失败/)).toBeNull();
    view.unmount();
  });
});
