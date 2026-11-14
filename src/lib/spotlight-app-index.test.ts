/**
 * `loadAppIndex` 的缓存与并发语义。
 *
 * 守六件事（都是本轮为「打开启动台要立刻有内容」引入的行为）：
 *  1. 首次：经典列表先行、UWP 合并后再回调一次；
 *  2. 新鲜缓存：直接回缓存，一条 IPC 都不发；
 *  3. 过期缓存：**先回旧值**，再后台重扫并回新值（stale-while-revalidate）；
 *  4. 并发调用共享同一轮扫描——启动台与命令面板同时打开不会起两份 PowerShell；
 *  5. 扫描失败也回调一次：调用方的 `scanning` 只在回调里落回 false，
 *     不回调就会永久停在「正在扫描已安装应用…」；
 *  6. 磁盘缓存：Vela 退出再启动（模块状态全清）后仍然立刻有清单、不重扫。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("./tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: invokeMock,
    /* FF-03：扫描改走带超时的包装器（它内部引用模块内原始 invoke，替不掉）。
       这里按真实语义复刻：超时 reject，IPC 先 settle 则清掉定时器。 */
    invokeWithTimeout: <T>(cmd: string, args?: Record<string, unknown>, timeoutMs = 8000): Promise<T> => {
      const call = Promise.resolve(invokeMock(cmd, args) as T);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return call;
      return new Promise<T>((resolve, reject) => {
        const timer = window.setTimeout(
          () => reject(new Error(`[Vela] Tauri command "${cmd}" timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
        call.then(
          (value) => {
            window.clearTimeout(timer);
            resolve(value);
          },
          (err: unknown) => {
            window.clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        );
      });
    }
  };
});

const app = (name: string) => ({ name, path: `C:\\Apps\\${name}.exe` });

/** 时间手控：`cacheApps` 用 `Date.now()` 定 TTL 起点。 */
let now = 1_000_000;

/** 每个用例重建模块状态（缓存与在途扫描都是模块级单例）。 */
async function loadModule() {
  vi.resetModules();
  return await import("./spotlight");
}

beforeEach(() => {
  now = 1_000_000;
  invokeMock.mockReset();
  /* 磁盘缓存跨用例存活（vi.resetModules 只清模块状态，不清 localStorage）：
     不清理的话上一例落的清单会被下一例当成「冷启动读到的旧表」。 */
  localStorage.clear();
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("loadAppIndex · 缓存与并发", () => {
  it("首次：经典列表先行，UWP 合并后再回调一次", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_apps") return [app("A")];
      if (cmd === "list_uwp_apps") return [app("B")];
      return null;
    });
    const { loadAppIndex } = await loadModule();

    const seen: string[][] = [];
    loadAppIndex((apps) => seen.push(apps.map((a) => a.name)));

    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[0]).toEqual(["A"]);
    expect(seen[1]).toEqual(["A", "B"]);
  });

  it("新鲜缓存：直接回缓存，不发 IPC", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "list_apps" ? [app("A")] : cmd === "list_uwp_apps" ? [] : null
    );
    const { loadAppIndex } = await loadModule();

    let first: string[] = [];
    loadAppIndex((apps) => (first = apps.map((a) => a.name)));
    await vi.waitFor(() => expect(first).toEqual(["A"]));
    invokeMock.mockClear();

    /* TTL 内（180s）再调一次：命中缓存，零 IPC。 */
    now += 60_000;
    let second: string[] = [];
    loadAppIndex((apps) => (second = apps.map((a) => a.name)));
    expect(second).toEqual(["A"]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("过期缓存：先回旧值再后台刷新（stale-while-revalidate）", async () => {
    let classic = [app("Old")];
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "list_apps" ? classic : cmd === "list_uwp_apps" ? [] : null
    );
    const { loadAppIndex } = await loadModule();

    let current: string[] = [];
    loadAppIndex((apps) => (current = apps.map((a) => a.name)));
    await vi.waitFor(() => expect(current).toEqual(["Old"]));

    /* 超过新鲜窗口（6h）且后端内容已变：调用方应**立即**拿到旧表，随后被新表替换。 */
    now += 6 * 60 * 60 * 1000 + 1_000;
    classic = [app("New")];
    const seen: string[][] = [];
    loadAppIndex((apps) => seen.push(apps.map((a) => a.name)));

    /* 同步回填：不等扫描就有内容（本次修复的核心）。 */
    expect(seen[0]).toEqual(["Old"]);
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(["New"]));
  });

  it("并发调用共享同一轮扫描：只打一份 list_apps", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_apps") {
        await new Promise((r) => setTimeout(r, 5));
        return [app("A")];
      }
      return [];
    });
    const { loadAppIndex } = await loadModule();

    loadAppIndex(() => {});
    loadAppIndex(() => {});
    loadAppIndex(() => {});

    await vi.waitFor(() => expect(invokeMock.mock.calls.some(([c]) => c === "list_apps")).toBe(true));
    const listCalls = invokeMock.mock.calls.filter(([c]) => c === "list_apps");
    expect(listCalls).toHaveLength(1);
  });

  it("扫描失败也回调一次（避免 scanning 永久卡在 true）", async () => {
    /* 失败会落一条 console.warn（排查用），用例里静音保持输出干净。 */
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    invokeMock.mockRejectedValue(new Error("ipc down"));
    const { loadAppIndex } = await loadModule();

    const seen: number[] = [];
    loadAppIndex((apps) => seen.push(apps.length));

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toBe(0);
    warn.mockRestore();
  });

  it("force 跳过缓存回填：只回扫描结果", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "list_apps" ? [app("A")] : cmd === "list_uwp_apps" ? [] : null
    );
    const { loadAppIndex } = await loadModule();

    loadAppIndex(() => {});
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalled());

    const seen: string[][] = [];
    loadAppIndex((apps) => seen.push(apps.map((a) => a.name)), true);
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen[0]).toEqual(["A"]);
  });
});

/**
 * FF-03：一次 IPC 永不 settle 时，模块级在途锁必须自愈。
 *
 * 此前 `scanInflight` 只在 `finally` 复位，而 `list_apps` / `list_uwp_apps`
 * （PowerShell 子进程）没有超时——一次挂起就让之后所有 `loadAppIndex()` 只排队，
 * 启动台与命令面板的应用搜索整体失效，直到重启应用。
 */
describe("loadAppIndex · 超时自愈（FF-03）", () => {
  it("IPC 永不 settle：超时后回调一次、复位在途锁，下一次调用重新开扫", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      /* list_apps 挂死：既不 resolve 也不 reject。 */
      invokeMock.mockImplementation((cmd: string) =>
        cmd === "list_apps" ? new Promise(() => {}) : Promise.resolve([])
      );
      const { loadAppIndex, APP_SCAN_TIMEOUT_MS } = await loadModule();

      const seen: number[] = [];
      loadAppIndex((apps) => seen.push(apps.length), true);
      await vi.advanceTimersByTimeAsync(APP_SCAN_TIMEOUT_MS + 50);

      /* 超时按失败处理：调用方仍收到一次回调（scanning 才能落回 false）。 */
      expect(seen).toEqual([0]);

      /* 在途锁已复位：再调一次会重新发 IPC，并被正常回填。 */
      invokeMock.mockImplementation(async (cmd: string) => (cmd === "list_apps" ? [app("Recovered")] : []));
      let got: string[] = [];
      loadAppIndex((apps) => (got = apps.map((a) => a.name)), true);
      await vi.advanceTimersByTimeAsync(100);
      expect(got).toEqual(["Recovered"]);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("loadAppIndex · 磁盘缓存（退出 Vela 再进来不重扫）", () => {
  it("冷启动：从磁盘回清单，且不发 IPC", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "list_apps" ? [app("Disk")] : cmd === "list_uwp_apps" ? [] : null
    );
    /* 第一轮：真扫一次，把结果落盘。 */
    const first = await loadModule();
    await new Promise<void>((resolve) => first.loadAppIndex(() => resolve()));
    expect(localStorage.getItem(first.APP_INDEX_DISK_KEY)).toBeTruthy();

    /* 第二轮 = 重启进程：模块状态全清，只剩磁盘。 */
    invokeMock.mockClear();
    now += 60_000;
    const second = await loadModule();
    let got: string[] = [];
    second.loadAppIndex((apps) => (got = apps.map((a) => a.name)));

    /* 同步回填：不需要等任何 IPC。 */
    expect(got).toEqual(["Disk"]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("磁盘缓存超过 6 小时：先回旧表，再后台重扫", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "list_apps" ? [app("Old")] : cmd === "list_uwp_apps" ? [] : null
    );
    const first = await loadModule();
    await new Promise<void>((resolve) => first.loadAppIndex(() => resolve()));

    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "list_apps" ? [app("New")] : cmd === "list_uwp_apps" ? [] : null
    );
    now += 7 * 60 * 60 * 1000;
    const second = await loadModule();
    const seen: string[][] = [];
    second.loadAppIndex((apps) => seen.push(apps.map((a) => a.name)));

    expect(seen[0]).toEqual(["Old"]);
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(["New"]));
  });

  it("坏的磁盘缓存（结构不符 / 空表）不被采信", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "list_apps" ? [app("Fresh")] : cmd === "list_uwp_apps" ? [] : null
    );
    localStorage.setItem("focus-desk.app-index.v1", JSON.stringify({ at: 1_000_000, apps: ["oops", { name: "" }] }));
    const mod = await loadModule();
    const seen: string[][] = [];
    mod.loadAppIndex((apps) => seen.push(apps.map((a) => a.name)));

    /* 没有可用的旧表 → 第一发就是扫描结果（而不是空表或坏数据）。 */
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(["Fresh"]));
  });
});
