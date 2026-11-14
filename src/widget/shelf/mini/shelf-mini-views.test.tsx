/**
 * 侧栏迷你卡覆盖度：**每个能进侧栏的类型都必须有自己的迷你卡**。
 *
 * 用户在抽屉里看到的是「一格一个小组件」（不是一行文字），所以“没有迷你卡”
 * 就等于那一格只剩图标 + 名字的空壳——正是这轮要消掉的形态。这条用例把覆盖度
 * 钉住：新增 registry 类型却忘了写迷你卡时直接红，而不是上线后才发现某格空着。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { WIDGET_REGISTRY } from "../../registry";
import { canEnterShelf } from "../shelf-logic";
import { ShelfMini } from "./ShelfMini";
import { SHELF_MINI_TYPES } from "./shelf-mini-views";
import { dayKeyOf } from "../../../lib/use-now";
import { useSettingsStore } from "../../../store/settings-store";
import { useWidgetStore } from "../../widget-store";

describe("侧栏迷你卡", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("每个可进侧栏的类型都有专属迷你卡（兜底不参与覆盖度）", () => {
    const missing = WIDGET_REGISTRY.filter((m) => canEnterShelf(m) && !SHELF_MINI_TYPES.includes(m.type)).map(
      (m) => m.type
    );
    expect(missing, `缺迷你卡的类型：${missing.join(", ")}`).toEqual([]);
  });

  /* 杂项面板的格子也吃这张表（MiscBoardPanel → ShelfMini）：可加入面板的类型 =
     registry 去掉 hidden 与「杂项」自身（选择器禁用），恰好等于 canEnterShelf 的口径。
     钉住这层等价，免得日后新增类型只补了侧栏或只补了面板。 */
  it("杂项面板可加入的类型与侧栏迷你卡是同一批（不遗漏）", () => {
    const boardEligible = WIDGET_REGISTRY.filter((m) => !m.hidden && m.type !== "misc").map((m) => m.type);
    const missing = boardEligible.filter((t) => !SHELF_MINI_TYPES.includes(t));
    expect(missing, `杂项面板缺迷你卡的类型：${missing.join(", ")}`).toEqual([]);
    expect(boardEligible).toEqual(WIDGET_REGISTRY.filter((m) => canEnterShelf(m)).map((m) => m.type));
  });

  it("所有类型的迷你卡都能渲染出一张卡（不抛错、不留空白）", () => {
    const types = WIDGET_REGISTRY.filter((m) => canEnterShelf(m)).map((m) => m.type);
    for (const type of types) {
      const { container, unmount } = render(<ShelfMini type={type} instanceId={`m-${type}`} />);
      expect(container.querySelector(".shelf-mini"), `${type} 没有渲染出迷你卡`).not.toBeNull();
      unmount();
    }
  });

  it("未知类型不报错（渲染为空，由调用方决定占位）", () => {
    const { container } = render(<ShelfMini type="__not_registered__" instanceId="x" />);
    expect(container.querySelector(".shelf-mini")).toBeNull();
  });

  /* 下面几条钉住「一格讲几件事」的信息量：不是只有大字，还有第二/三行真实数据。 */
  it("天气卡读缓存槽：温度 + 今日高低温 + 体感/湿度（此前读错字段永远显示 –）", () => {
    useSettingsStore.setState((s) => ({
      extra: { ...s.extra, weatherCity: "北京", weatherLat: 39.9042, weatherLon: 116.4074, weatherCities: [] }
    }));
    localStorage.setItem(
      "focus-desk.weather.cache.v1",
      JSON.stringify({
        "39.904,116.407": {
          weather: { temperature: 21.4, weathercode: 1, apparent_temperature: 20.2 },
          forecast: { temperature_2m_max: [26.2], temperature_2m_min: [17.6] },
          humidity: 64,
          at: Date.now()
        }
      })
    );
    render(<ShelfMini type="weather" instanceId="w1" />);
    expect(screen.getByText("21°")).toBeTruthy();
    expect(screen.getByText("26° / 18°")).toBeTruthy();
    expect(screen.getByText("体感 20° · 湿度 64%")).toBeTruthy();
  });

  it("快捷方式卡优先显示实例自定义名（不再固定显示「个快捷方式」）", () => {
    localStorage.setItem(
      "focus-desk.widget-config.s1.v1",
      JSON.stringify({
        customShortcuts: [
          { id: "a", label: "微信", path: "C:/wechat.exe", kind: "file" },
          { id: "b", label: "QQ", path: "C:/qq.exe", kind: "file" }
        ]
      })
    );
    const prev = useWidgetStore.getState().instances;
    useWidgetStore.setState({
      instances: [
        {
          id: "s1",
          type: "shortcuts",
          x: 0,
          y: 0,
          w: 240,
          h: 220,
          z: 0,
          label: "我的工具箱"
        }
      ]
    });
    try {
      render(<ShelfMini type="shortcuts" instanceId="s1" />);
      expect(screen.getByText("我的工具箱")).toBeTruthy();
      expect(screen.queryByText("个快捷方式")).toBeNull();
      // 命名即身份：不再把快捷方式条目名当副信息展示。
      expect(screen.queryByText("微信、QQ")).toBeNull();
    } finally {
      useWidgetStore.setState({ instances: prev });
    }
  });

  it("日历卡给出今日件数与下一件（不止一个日期数字）", () => {
    localStorage.setItem(
      "focus-desk.calendar.c1.v1",
      JSON.stringify({ [dayKeyOf(new Date())]: [{ id: "e1", text: "周会", time: "" }] })
    );
    render(<ShelfMini type="calendar" instanceId="c1" />);
    expect(screen.getByText(/今日 1 件 · 周会/)).toBeTruthy();
  });

  it("回收站卡提示最近删除项与剩余保留天数（与 TRASH_RETENTION_DAYS 同源）", () => {
    useWidgetStore.setState({
      trash: [
        {
          id: "t-1",
          type: "clock",
          x: 0,
          y: 0,
          w: 1,
          h: 1,
          z: 0,
          view: "main",
          deletedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
          label: "我的时钟"
        }
      ]
    });
    render(<ShelfMini type="recycle" instanceId="r1" />);
    expect(screen.getByText("我的时钟")).toBeTruthy();
    expect(screen.getByText("保留 28 天")).toBeTruthy();
  });
});
