/**
 * 设置页「连接」（ConnectionPage）行为测试（lib/network / ip-geo / ToastHost mock）：
 *  - 附加城市：输入城市名 Enter → geocode 命中后追加进 extra.weatherCities 落库；
 *  - 快速连删两个城市（F4 Set + getState 修复）：两条退场定时器先后落拍时，
 *    删除走「现取最新表再过滤」，先删的城市不被后到的定时器复活；
 *    chipOut 退场态按 Set 独立互不腰斩；
 *  - 网络超时滑条（F4 min 对齐）：min=1 与 store sanitize（1–60）一致，
 *    外部（跨窗同步 / 导入）写入 1 时滑条原值显示 1，键盘 Home 也能写回 1。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  geocodeMock: vi.fn(async (_q: string): Promise<{ lat: number; lon: number; name: string } | null> => null),
  toastMock: vi.fn()
}));

vi.mock("../../../lib/network", () => ({
  geocodeCity: (q: string) => h.geocodeMock(q),
  getCurrentPosition: async () => null as { lat: number; lon: number } | null,
  testConnectivity: async () => ({ online: true, latencyMs: 5 }),
  measureDownloadSpeed: async () => {
    throw new Error("offline");
  },
  measureUploadSpeed: async () => {
    throw new Error("offline");
  },
  formatByteRate: (n: number) => `${n} B/s`,
  formatBytesTotal: (n: number) => `${n} B`,
  mbpsToBps: (m: number) => m * 125000
}));

vi.mock("../../../lib/ip-geo", async (importOriginal) => {
  /* FE-5：GEO_CITY_SENTINEL 是真模块的常量导出，partial mock 原样透传。 */
  const mod = await importOriginal<typeof import("../../../lib/ip-geo")>();
  return {
    ...mod,
    fetchIpGeo: async () => null as { city: string; lat: number; lon: number } | null,
    clearIpGeoCache: () => {},
    readIpGeoCache: () => null
  };
});

vi.mock("../../../components/ToastHost", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../components/ToastHost")>();
  return { ...mod, showToast: (text: string, kind?: string) => h.toastMock(text, kind) };
});

/* F6-09：流量统计开关的初始态读取失败路径需要桌面态 + 可控 invoke。
   默认 tauriOn=false，既有用例（浏览器态）行为不变。 */
const th = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null),
  tauriOn: false
}));

vi.mock("../../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => th.tauriOn,
    invoke: (cmd: string, args?: unknown) => th.invokeMock(cmd, args)
  };
});

import { ConnectionPage } from "./ConnectionPage";
import { useSettingsStore } from "../../../store/settings-store";

const SETTINGS_KEY = "focus-desk.settings.v1";
const extra = () => useSettingsStore.getState().extra;
const snapshot = () =>
  JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as { extra?: { weatherCities?: { name: string }[] } };

beforeEach(() => {
  localStorage.clear();
  h.geocodeMock.mockReset();
  h.geocodeMock.mockImplementation(async () => null);
  h.toastMock.mockReset();
  useSettingsStore.setState((s) => ({
    extra: {
      ...s.extra,
      weatherCity: "北京",
      weatherLat: 39.9,
      weatherLon: 116.4,
      weatherCities: [
        { name: "上海", lat: 31.2, lon: 121.5 },
        { name: "广州", lat: 23.1, lon: 113.3 }
      ],
      weatherAutoLocate: false,
      networkTimeout: 10
    }
  }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ConnectionPage · 附加城市", () => {
  it("输入「南京」Enter → geocode 命中后追加进 weatherCities 落库，输入框清空并提示已添加", async () => {
    const user = userEvent.setup();
    h.geocodeMock.mockImplementation(async (q: string) =>
      q === "南京" ? { name: "南京", lat: 32.06, lon: 118.78 } : null
    );
    render(<ConnectionPage />);
    const input = screen.getByLabelText("附加城市") as HTMLInputElement;
    await user.type(input, "南京{enter}");
    await waitFor(() => expect(extra().weatherCities.map((c) => c.name)).toEqual(["上海", "广州", "南京"]));
    expect(input.value).toBe("");
    expect(screen.getByText("已添加：南京")).toBeInTheDocument();
    // 落库快照含新城市。
    await waitFor(() => expect(snapshot().extra?.weatherCities?.map((c) => c.name)).toEqual(["上海", "广州", "南京"]));
  });

  it("geocode 未命中 → 不落库，提示未找到该城市", async () => {
    const user = userEvent.setup();
    render(<ConnectionPage />);
    await user.type(screen.getByLabelText("附加城市"), "亚特兰蒂斯{enter}");
    await waitFor(() => expect(screen.getByText("未找到该城市，请检查名称后重试。")).toBeInTheDocument());
    expect(extra().weatherCities).toHaveLength(2);
  });

  it("已有 8 个城市时再添加 → 提示上限且不落库（旧实现 push 后 slice 静默丢弃却报「已添加」）", async () => {
    const user = userEvent.setup();
    h.geocodeMock.mockImplementation(async (q: string) =>
      q === "南京" ? { name: "南京", lat: 32.06, lon: 118.78 } : null
    );
    useSettingsStore.setState((s) => ({
      extra: {
        ...s.extra,
        weatherCities: Array.from({ length: 8 }, (_, i) => ({ name: `城市${i}`, lat: 0, lon: 0 }))
      }
    }));
    render(<ConnectionPage />);
    await user.type(screen.getByLabelText("附加城市"), "南京{enter}");
    await waitFor(() => expect(screen.getByText("最多添加 8 个城市")).toBeInTheDocument());
    expect(extra().weatherCities).toHaveLength(8);
    expect(extra().weatherCities.some((c) => c.name === "南京")).toBe(false);
  });
});

/**
 * P2-40：Todoist「只推送带此标签的待办」此前逐键 `setNotifications`——每次
 * 按键都走「全量序列化 + localStorage 写 + SQLite IPC」的即时落盘链（中文
 * IME 组合期每个拼音字母一次）。改为草稿：输入期不落盘，blur / Enter 提交一次。
 */
describe("ConnectionPage · Todoist 标签前缀草稿（P2-40）", () => {
  const labelInput = () => screen.getByRole("textbox", { name: "只推送带此标签的待办" }) as HTMLInputElement;
  const notifications = () => useSettingsStore.getState().notifications;

  beforeEach(() => {
    useSettingsStore.setState((s) => ({
      notifications: {
        ...s.notifications,
        todoistEnabled: true,
        todoistPushEnabled: true,
        todoistPushLabelPrefix: ""
      }
    }));
  });

  it("逐键输入不写 store / 不落盘，blur 时一次性提交", () => {
    render(<ConnectionPage />);
    const input = labelInput();
    fireEvent.change(input, { target: { value: "工" } });
    fireEvent.change(input, { target: { value: "工作" } });
    /* 输入期：草稿只在本地，持久值不变（此前每键都写一次）。 */
    expect(input.value).toBe("工作");
    expect(notifications().todoistPushLabelPrefix).toBe("");

    fireEvent.blur(input);
    expect(notifications().todoistPushLabelPrefix).toBe("工作");
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as {
      notifications?: { todoistPushLabelPrefix?: string };
    };
    expect(stored.notifications?.todoistPushLabelPrefix).toBe("工作");
  });

  it("Enter 提交并移出编辑态（不重复提交）", () => {
    render(<ConnectionPage />);
    const input = labelInput();
    fireEvent.change(input, { target: { value: "工作" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(notifications().todoistPushLabelPrefix).toBe("工作");
  });
});

describe("ConnectionPage · 主城市名/坐标一致性", () => {
  it("输入新城市失焦 → geocode 成功后名称与坐标同拍落库（不再出现新名字配旧坐标）", async () => {
    const user = userEvent.setup();
    h.geocodeMock.mockImplementation(async (q: string) =>
      q === "上海" ? { name: "上海", lat: 31.23, lon: 121.47 } : null
    );
    render(<ConnectionPage />);
    const input = screen.getByLabelText("天气城市") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "上海");
    fireEvent.blur(input);
    await waitFor(() => expect(extra().weatherCity).toBe("上海"));
    expect(extra().weatherLat).toBe(31.23);
    expect(extra().weatherLon).toBe(121.47);
  });

  it("geocode 失败 → 名称不落库、草稿回滚为当前生效城市（store 坐标不被破坏）", async () => {
    const user = userEvent.setup();
    render(<ConnectionPage />);
    const input = screen.getByLabelText("天气城市") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "不存在的城市");
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByText("未找到该城市，请检查名称后重试。")).toBeInTheDocument());
    expect(extra().weatherCity).toBe("北京");
    expect(extra().weatherLat).toBe(39.9);
    expect(extra().weatherLon).toBe(116.4);
    await waitFor(() => expect(input.value).toBe("北京"));
  });
});

describe("ConnectionPage · 快速连删两个城市（F4 Set + getState 回归锁）", () => {
  it("160ms 退场窗口内连删两个 → 都真正移除，先删的不被复活；两枚 chip 退场态并存", async () => {
    vi.useFakeTimers();
    render(<ConnectionPage />);
    // 两枚 chip 的删除按钮（aria-label「删除{城市名}」）。
    const delShanghai = screen.getByRole("button", { name: "删除上海" });
    const delGuangzhou = screen.getByRole("button", { name: "删除广州" });
    const chipOf = (name: string) => screen.getByText(name).closest(".tm-city-chip") as HTMLElement;

    fireEvent.click(delShanghai);
    expect(chipOf("上海")).toHaveClass("is-closing");
    // 第二删在第一个的 160ms 退场窗口内：两枚 chip 各自持有退场态（Set 独立，
    // F4 修复前单值 + 共用定时器会互相腰斩退场动画并清掉对方的回退定时器）。
    fireEvent.click(delGuangzhou);
    expect(chipOf("上海")).toHaveClass("is-closing");
    expect(chipOf("广州")).toHaveClass("is-closing");

    // 两个退场定时器先后落拍：删除各自走「现取最新表再过滤」，
    // 后落拍的定时器不得用旧快照把先删的上海复活。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(extra().weatherCities).toEqual([]);
    expect(screen.queryByText("上海")).toBeNull();
    expect(screen.queryByText("广州")).toBeNull();
    // 落库快照同样为空。
    expect(snapshot().extra?.weatherCities).toEqual([]);
  });
});

describe("ConnectionPage · 网络超时滑条（F4 min 对齐）", () => {
  it("滑条 aria-valuemin=1；外部导入/同步写入 1 时原值显示 1（不被旧 min=3 钳曲）", () => {
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, networkTimeout: 1 } }));
    render(<ConnectionPage />);
    const slider = screen.getByRole("slider", { name: "网络超时" });
    expect(slider).toHaveAttribute("aria-valuemin", "1");
    expect(slider).toHaveAttribute("aria-valuenow", "1");
  });

  it("默认 10：Home 键可写回最小值 1 → store.networkTimeout=1（可写范围与 sanitize 1–60 一致）", async () => {
    render(<ConnectionPage />);
    const slider = screen.getByRole("slider", { name: "网络超时" });
    expect(slider).toHaveAttribute("aria-valuenow", "10");
    expect(slider).toHaveAttribute("aria-valuemin", "1");
    slider.focus();
    fireEvent.keyDown(slider, { key: "Home" });
    expect(extra().networkTimeout).toBe(1);
    expect(screen.getByRole("slider", { name: "网络超时" })).toHaveAttribute("aria-valuenow", "1");
  });
});

/**
 * FSet-09：点「定位」时先触发输入框 blur（commitCity）——旧实现用 state
 * `geo === "loading"` 守卫，同一拍里两个入口读到的都是旧闭包（仍是 "idle"），
 * 一次点击发两次 geocode + 两次 setExtra（含广播与落盘），geoMsg 由后完成者覆盖。
 * 现在用 ref 在途守卫。
 */
describe("ConnectionPage · 定位并发守卫（FSet-09）", () => {
  it("输入新城市后点「定位」：blur 与按钮只发一次 geocode、落库一次", async () => {
    const user = userEvent.setup();
    /* 手动控制的 Promise：请求在途时断言调用次数，再放行结果。 */
    let release: ((v: { name: string; lat: number; lon: number } | null) => void) | null = null;
    h.geocodeMock.mockImplementation(
      () =>
        new Promise<{ name: string; lat: number; lon: number } | null>((resolve) => {
          release = resolve;
        })
    );
    render(<ConnectionPage />);
    const input = screen.getByLabelText("天气城市") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "杭州");
    /* 真实点击：焦点从输入框移到按钮 → blur(commitCity) 先跑，再跑 locateCity。 */
    await user.click(screen.getByRole("button", { name: "定位" }));
    expect(h.geocodeMock).toHaveBeenCalledTimes(1);
    expect(h.geocodeMock).toHaveBeenCalledWith("杭州");

    await act(async () => {
      release?.({ name: "杭州", lat: 30.27, lon: 120.15 });
    });
    await waitFor(() => expect(extra().weatherCity).toBe("杭州"));
    expect(extra().weatherLat).toBe(30.27);
    expect(extra().weatherLon).toBe(120.15);
    expect(h.geocodeMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/已定位：杭州/)).toBeInTheDocument();
  });

  it("请求失败后守卫解锁：下一次点「定位」仍能发起（一次网络抖动不永久哑火）", async () => {
    const user = userEvent.setup();
    let release: ((v: { name: string; lat: number; lon: number } | null) => void) | null = null;
    h.geocodeMock.mockImplementation(
      () =>
        new Promise<{ name: string; lat: number; lon: number } | null>((resolve) => {
          release = resolve;
        })
    );
    render(<ConnectionPage />);
    const input = screen.getByLabelText("天气城市") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "不存在的地方");
    await user.click(screen.getByRole("button", { name: "定位" }));
    expect(h.geocodeMock).toHaveBeenCalledTimes(1);
    /* 放行失败结果：草稿回滚到生效城市，守卫释放。 */
    await act(async () => {
      release?.(null);
    });
    await waitFor(() => expect(screen.getByText("未找到该城市，请检查名称后重试。")).toBeInTheDocument());
    expect(extra().weatherCity).toBe("北京");

    /* 再来一次：在途期间同一拍仍然只发一次（守卫复位成功）。 */
    await user.clear(input);
    await user.type(input, "杭州");
    await user.click(screen.getByRole("button", { name: "定位" }));
    expect(h.geocodeMock).toHaveBeenCalledTimes(2);
    expect(h.geocodeMock).toHaveBeenLastCalledWith("杭州");
    await act(async () => {
      release?.({ name: "杭州", lat: 30.27, lon: 120.15 });
    });
    await waitFor(() => expect(extra().weatherCity).toBe("杭州"));
    expect(h.geocodeMock).toHaveBeenCalledTimes(2);
  });
});

/** jsdom 无 PointerEvent 构造器（fireEvent.pointerDown 丢 clientX）：
 *  手工合成带 clientX / pointerId 的冒泡事件，拖动手势才会换算数值。 */
function pointerEvent(type: string, clientX: number, pointerId = 1) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(ev, { clientX, pointerId });
  return ev;
}

/** jsdom 无布局：给轨道一个可测的 0–100 几何。 */
function stubTrack(slider: HTMLElement, width = 100) {
  const track = slider.closest(".wake-slider")?.querySelector(".wake-slider__track") as HTMLElement;
  track.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width, height: 20, right: width, bottom: 20, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  return track;
}

/* F6-07：轮询间隔滑条此前逐格 setNotifications——每格一次全量快照序列化 +
   localStorage + SQLite IPC（还会经设置镜像行唤醒等待线程）。改为与同页
   「标签前缀」一致：拖动期只进草稿，松手提交一次。 */
describe("ConnectionPage · Todoist 轮询间隔草稿（F6-07）", () => {
  const notifications = () => useSettingsStore.getState().notifications;

  beforeEach(() => {
    useSettingsStore.setState((s) => ({
      notifications: { ...s.notifications, todoistEnabled: true, todoistIntervalSec: 60 }
    }));
  });

  it("拖动只写草稿（界面跟手、store 与落盘不动），松手一次提交", () => {
    render(<ConnectionPage />);
    const slider = screen.getByRole("slider", { name: "轮询间隔" });
    const track = stubTrack(slider);

    fireEvent(track, pointerEvent("pointerdown", 20));
    fireEvent(track, pointerEvent("pointermove", 90));
    // 界面已跟手（草稿值），但持久值仍是 60。
    expect(slider.getAttribute("aria-valuenow")).not.toBe("60");
    expect(notifications().todoistIntervalSec).toBe(60);

    fireEvent(track, pointerEvent("pointerup", 90));
    const committed = notifications().todoistIntervalSec;
    expect(committed).not.toBe(60);
    // 提交值 = 松手瞬间的读数（30 + 90% × 570 = 543 → step 30 吸附 540）。
    expect(committed).toBe(540);
  });
});

/* F6-09：开关初始态读取失败此前被 catch(() => {}) 吞掉——永久显示「关」且无
   重试入口，而 Rust 内存态可能仍在采样。现在失败要如实提示 + 可重试。 */
describe("ConnectionPage · 流量统计开关读取失败（F6-09）", () => {
  afterEach(() => {
    th.tauriOn = false;
    th.invokeMock.mockReset();
    th.invokeMock.mockImplementation(async () => null);
  });

  it("读取失败：不静默显示「关」，给出原因与「重试」；重试成功后回到正常文案", async () => {
    th.tauriOn = true;
    th.invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_traffic_stats_enabled") throw new Error("ipc down");
      return null;
    });
    render(<ConnectionPage />);

    expect(await screen.findByText(/读取开关状态失败/, undefined, { timeout: 2000 })).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: /重试/ });

    // 重试：第二次读到「开」——警告行消失，开关如实显示开。
    th.invokeMock.mockImplementation(async (cmd: string) => (cmd === "get_traffic_stats_enabled" ? true : null));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByText(/读取开关状态失败/)).toBeNull());
    expect(screen.getByRole("switch", { name: "流量统计记录" }).getAttribute("aria-checked")).toBe("true");
  });
});
