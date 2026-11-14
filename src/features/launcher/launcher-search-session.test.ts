/**
 * 启动台搜索会话（L1）单测。
 *
 * 守四件事：
 *  - 超时用后端真实契约推导（两段 IPC 上限 ×2），不再是过时的孤立 6s；
 *  - 取消 / 重开后在途回调不得落表（轮次代号）；
 *  - 回车提交规则唯一实现（选中项 / 首项 / 空结果 / 不同源不复用旧下标）；
 *  - 重复回车幂等（提交闸：真启动一次，失败放开，成功保持到重新打开）。
 */
import { describe, expect, it, vi } from "vitest";

import { APP_SCAN_TIMEOUT_MS, type AppInfo } from "../../lib/spotlight";
import {
  LAUNCHER_SCAN_TIMEOUT_MS,
  createLauncherSearchSession,
  enterSelection,
  type LauncherSessionState
} from "./launcher-search-session";

const app = (name: string): AppInfo => ({ name, path: `C:\\Apps\\${name}.exe` });
const APPS = [app("Chrome"), app("微信")];

/** 手动定时器：不碰真时钟（会话把 setTimer/clearTimer 注入进来就是为这个）。 */
function makeTimers() {
  let seq = 0;
  let pending: Array<{ id: number; fn: () => void; ms: number }> = [];
  return {
    setTimer: (fn: () => void, ms: number) => {
      const id = ++seq;
      pending.push({ id, fn, ms });
      return id;
    },
    clearTimer: (id: number) => {
      pending = pending.filter((t) => t.id !== id);
    },
    /** 触发所有待发定时器。 */
    fire: () => {
      const due = pending;
      pending = [];
      for (const t of due) t.fn();
    },
    get count() {
      return pending.length;
    },
    get lastMs() {
      return pending.length ? pending[pending.length - 1].ms : 0;
    }
  };
}

describe("launcher-search-session · 扫描与超时", () => {
  it("首帧 start 进入 scanning，结果就绪后落表变 ready", () => {
    const timers = makeTimers();
    let cb: ((apps: AppInfo[]) => void) | null = null;
    const session = createLauncherSearchSession({
      load: (onUpdate) => {
        cb = onUpdate;
      },
      ...timers
    });
    const seen: LauncherSessionState[] = [];
    session.subscribe(() => seen.push(session.getState()));

    session.start();
    expect(session.getState().phase).toBe("scanning");
    expect(session.getState().apps).toEqual([]);

    cb!(APPS);
    expect(session.getState()).toMatchObject({ phase: "ready", apps: APPS });
    /* 结果到达即撤掉兜底定时器（不会再多拍一次 timeout）。 */
    expect(timers.count).toBe(0);
    expect(seen.map((s) => s.phase)).toEqual(["scanning", "ready"]);
  });

  it("超时用后端两段 IPC 上限推导（不再有过时的 6s）", () => {
    const timers = makeTimers();
    const session = createLauncherSearchSession({ load: () => {}, ...timers });
    session.start();
    expect(timers.lastMs).toBe(LAUNCHER_SCAN_TIMEOUT_MS);
    expect(LAUNCHER_SCAN_TIMEOUT_MS).toBe(APP_SCAN_TIMEOUT_MS * 2);
    expect(LAUNCHER_SCAN_TIMEOUT_MS).toBeGreaterThan(6000);
  });

  it("无回调时超时把面板从扫描中放出（空态 + 重试入口），迟到结果仍可落", () => {
    const timers = makeTimers();
    let cb: ((apps: AppInfo[]) => void) | null = null;
    const session = createLauncherSearchSession({
      load: (onUpdate) => {
        cb = onUpdate;
      },
      ...timers
    });
    session.start();
    timers.fire();
    expect(session.getState().phase).toBe("timeout");
    /* 空表 + 非扫描态 = 视图侧显示「没有找到已安装应用」+ 重新扫描。 */
    expect(session.getState().apps).toEqual([]);

    /* 超时只放开 UI，不放弃这一轮：慢扫描结果仍然落表。 */
    cb!(APPS);
    expect(session.getState()).toMatchObject({ phase: "ready", apps: APPS });
  });

  it("两阶段扫描：第二段整表替换", () => {
    const timers = makeTimers();
    let cb: ((apps: AppInfo[]) => void) | null = null;
    const session = createLauncherSearchSession({
      load: (onUpdate) => {
        cb = onUpdate;
      },
      ...timers
    });
    session.start();
    cb!([app("Chrome")]);
    cb!([app("Chrome"), app("微信")]);
    expect(session.getState().apps.map((a) => a.name)).toEqual(["Chrome", "微信"]);
    expect(session.getState().phase).toBe("ready");
  });

  it("重扫：force 透传，上一轮回调被丢弃", () => {
    const timers = makeTimers();
    const loads: Array<{ force: boolean; cb: (apps: AppInfo[]) => void }> = [];
    const session = createLauncherSearchSession({
      load: (onUpdate, force) => {
        loads.push({ force, cb: onUpdate });
      },
      ...timers
    });
    session.start();
    session.start(true);
    expect(loads.map((l) => l.force)).toEqual([false, true]);
    expect(timers.count).toBe(1); // 旧定时器已被撤掉

    loads[0].cb([app("旧表")]);
    expect(session.getState().apps).toEqual([]); // 旧轮次结果丢弃
    loads[1].cb(APPS);
    expect(session.getState().apps).toEqual(APPS);
  });
});

describe("launcher-search-session · 取消", () => {
  it("cancel 后迟到的扫描结果不落表", () => {
    const timers = makeTimers();
    let cb: ((apps: AppInfo[]) => void) | null = null;
    const session = createLauncherSearchSession({
      load: (onUpdate) => {
        cb = onUpdate;
      },
      ...timers
    });
    session.start();
    session.cancel();
    expect(timers.count).toBe(0);
    const before = session.getState();

    cb!(APPS);
    expect(session.getState()).toBe(before); // 引用不变：没有 emit，也没有落表
    expect(session.getState()).toMatchObject({ phase: "idle", apps: [] });
  });

  it("取消后超时定时器不再改状态", () => {
    const timers = makeTimers();
    const session = createLauncherSearchSession({ load: () => {}, ...timers });
    session.start();
    const timer = timers.lastMs;
    expect(timer).toBe(LAUNCHER_SCAN_TIMEOUT_MS);
    /* cancel 走 clearTimer：定时器已撤，fire 无事发生。 */
    session.cancel();
    timers.fire();
    expect(session.getState().phase).toBe("idle");
  });
});

describe("launcher-search-session · 回车提交", () => {
  const options = {
    query: "chr",
    deferredQuery: "chr",
    rendered: APPS,
    compute: vi.fn(() => APPS)
  };

  it("有高亮：取高亮项", () => {
    const sel = enterSelection({ ...options, activeIndex: 1 });
    expect(sel.sameSource).toBe(true);
    expect(sel.target?.name).toBe("微信");
  });

  it("无高亮（-1）：取首项", () => {
    expect(enterSelection({ ...options, activeIndex: -1 }).target?.name).toBe("Chrome");
  });

  it("空结果：不启动任何东西", () => {
    const compute = vi.fn(() => [] as AppInfo[]);
    expect(enterSelection({ ...options, rendered: [], compute, activeIndex: 0 }).target).toBeUndefined();
  });

  it("deferred 落后一拍：现算结果首项，不复用旧下标", () => {
    const fresh = [app("Chromium"), app("Chrome")];
    const compute = vi.fn(() => fresh);
    const sel = enterSelection({
      query: "chr",
      deferredQuery: "",
      rendered: [app("A"), app("B"), app("C")],
      compute,
      activeIndex: 2
    });
    expect(compute).toHaveBeenCalledWith("chr");
    expect(sel.sameSource).toBe(false);
    expect(sel.target?.name).toBe("Chromium");
    expect(sel.list).toBe(fresh);
  });

  it("重复回车幂等：提交闸只放行一次，失败放开、成功保持到 reset", () => {
    const timers = makeTimers();
    const session = createLauncherSearchSession({ load: () => {}, ...timers });
    expect(session.beginSubmit()).toBe(true);
    expect(session.beginSubmit()).toBe(false); // 双击 / 退场期再回车
    session.endSubmit(false); // 启动失败：放开
    expect(session.beginSubmit()).toBe(true);
    session.endSubmit(true); // 启动成功：闸保持关闭
    expect(session.beginSubmit()).toBe(false);
    session.reset(); // 重新打开
    expect(session.beginSubmit()).toBe(true);
  });
});
