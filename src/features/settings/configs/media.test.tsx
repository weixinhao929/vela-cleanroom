/**
 * 图库配置（GalleryConfig）行为测试（真实 gallery-photos localStorage 链路）：
 *  - 写前现读（F3 轮 P1-2(a)）：外部（桌面图库组件）已删除某图后，本页添加
 *    新 URL 的提交以 loadGallery 现值为基底——已删图片不被陈旧的渲染闭包
 *    photos 复活进持久化载荷；
 *  - addUrl 校验（P2-4）：非法 URL 行内报错不入库；裸域名补全 https://；
 *    归一化后与现有图片按 url 去重（含补全后命中）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/* F7-09：删图链路要区分「磁盘删除成功 / 失败」，需要桌面态 + 可控 invoke、
   确认框恒 true、toast 可断言。默认 tauriOn=false，既有用例行为不变。 */
const mh = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null),
  tauriOn: false,
  toastMock: vi.fn()
}));

vi.mock("../../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => mh.tauriOn,
    invoke: (cmd: string, args?: unknown) => mh.invokeMock(cmd, args)
  };
});

vi.mock("../../../components/PromptDialog", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../components/PromptDialog")>();
  return { ...mod, confirmDialog: async () => true };
});

vi.mock("../../../components/ToastHost", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../components/ToastHost")>();
  return { ...mod, showToast: (text: string, kind?: string) => mh.toastMock(text, kind) };
});

import { MusicConfig, GalleryConfig, PinConfig } from "./media";
import { CONFIGURED_WIDGET_TYPES } from "../widget-configs";
import { loadGallery, persistGallery, type GalleryPhoto } from "../../../widget/gallery-photos";
import { defaultWidgetConfig, type WidgetConfigOf } from "../../../widget/config-schemas";

/** 设置页读到的配置一定过 schema（默认值单源）：夹具 = spec 默认值 + 本用例补丁。 */
const cfg = <T extends string>(type: T, patch: Record<string, unknown> = {}) =>
  ({ ...defaultWidgetConfig(type), ...patch }) as WidgetConfigOf<T>;

const photo = (id: string, url: string, label = id): GalleryPhoto => ({ id, url, label });
const urls = (id: string) => (loadGallery(id)?.photos ?? []).map((p) => p.url);

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  /* 桌面态是逐用例开关的，避免串到浏览器态用例。 */
  mh.tauriOn = false;
});

describe("GalleryConfig · 写前现读（P1-2(a) 回归锁）", () => {
  it("外部已删除 B（loadGallery 不含它）后添加新 URL → 提交载荷只含 [A, 新图]，B 不复活", async () => {
    const user = userEvent.setup();
    persistGallery("g1", [photo("a", "https://a.example/1.png", "A"), photo("b", "https://b.example/2.png", "B")]);
    render(<GalleryConfig config={cfg("gallery")} update={vi.fn()} instanceId="g1" />);
    // 挂载时两图都在（渲染态还是陈旧基线——这正是回归场景的前提）。
    expect(screen.getByText("A")).toBeInTheDocument();
    expect(screen.getByText("B")).toBeInTheDocument();

    // 外部（桌面图库组件）删掉 B：直接写权威存储、不发刷新事件。
    persistGallery("g1", [photo("a", "https://a.example/1.png", "A")]);

    // 本页此时添加新 URL：commit 必须以 loadGallery 现值为基底。
    await user.type(screen.getByLabelText("添加图片链接"), "https://c.example/3.png{enter}");
    expect(urls("g1")).toEqual(["https://a.example/1.png", "https://c.example/3.png"]);
    // 本地面列表随提交后的 CustomEvent 重读对齐（B 从 UI 消失，只剩 A + 新图两行）。
    expect(screen.queryByText("B")).toBeNull();
    expect(screen.getByText("A")).toBeInTheDocument();
    expect(document.querySelectorAll(".tm-shortcut-item")).toHaveLength(2);
  });
});

describe("GalleryConfig · addUrl 校验 / 补全 / 去重（P2-4）", () => {
  it("非法 URL（无法解析）被拒：行内错误 + aria-invalid，不入库；输入修正后错误清除", async () => {
    const user = userEvent.setup();
    render(<GalleryConfig config={cfg("gallery")} update={vi.fn()} instanceId="g2" />);
    const input = screen.getByLabelText("添加图片链接") as HTMLInputElement;
    await user.type(input, "not a url{enter}");
    expect(screen.getByText("请输入有效的图片链接")).toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(loadGallery("g2")?.photos ?? []).toEqual([]);

    // 重新输入即清除行内错误。
    await user.clear(input);
    await user.type(input, "https://ok.example/1.png{enter}");
    expect(screen.queryByText("请输入有效的图片链接")).toBeNull();
    expect(urls("g2")).toEqual(["https://ok.example/1.png"]);
  });

  it("裸域名补全 https:// 入库；归一化后与现有图片按 url 去重（重复添加被拒）", async () => {
    const user = userEvent.setup();
    render(<GalleryConfig config={cfg("gallery")} update={vi.fn()} instanceId="g3" />);
    const input = screen.getByLabelText("添加图片链接") as HTMLInputElement;
    // 无 scheme 的裸域名补全 https://。
    await user.type(input, "pic.example/x.png{enter}");
    expect(urls("g3")).toEqual(["https://pic.example/x.png"]);
    expect(input.value).toBe("");

    // 换个写法（不带 scheme）再添加同一张：归一化后命中现有 url → 去重拒绝。
    await user.type(input, "pic.example/x.png{enter}");
    expect(screen.getByText("该图片链接已存在，请勿重复添加")).toBeInTheDocument();
    expect(loadGallery("g3")?.photos ?? []).toHaveLength(1);
  });
});

/**/
describe("MusicConfig · 正在播放卡面开关入口（F7-02）", () => {
  const CARD_ROWS = ["标题与歌手居中", "显示进度条", "显示随机/循环按钮", "滚轮调节应用音量"];

  it("layout=spectrum（默认）不渲染卡面开关行；切到 nowplaying / both 才出现", () => {
    const first = render(<MusicConfig instanceId="music-probe" config={cfg("music")} update={vi.fn()} />);
    for (const name of CARD_ROWS) expect(screen.queryByRole("switch", { name })).toBeNull();
    first.unmount();

    const second = render(
      <MusicConfig instanceId="music-probe" config={cfg("music", { layout: "nowplaying" })} update={vi.fn()} />
    );
    for (const name of CARD_ROWS) expect(screen.getByRole("switch", { name })).toBeInTheDocument();
    second.unmount();
  });

  it("both 布局同样出现；默认值与 schema 一致（居中关、进度条/随机循环/滚轮开）", () => {
    render(<MusicConfig instanceId="music-probe" config={cfg("music", { layout: "both" })} update={vi.fn()} />);
    const defaults = defaultWidgetConfig("music");
    expect(screen.getByRole("switch", { name: "标题与歌手居中" })).toHaveAttribute(
      "aria-checked",
      String(defaults.centerTitle === true)
    );
    expect(screen.getByRole("switch", { name: "显示进度条" })).toHaveAttribute(
      "aria-checked",
      String(defaults.showSeekbar !== false)
    );
    expect(screen.getByRole("switch", { name: "显示随机/循环按钮" })).toHaveAttribute(
      "aria-checked",
      String(defaults.showModeButtons !== false)
    );
    expect(screen.getByRole("switch", { name: "滚轮调节应用音量" })).toHaveAttribute(
      "aria-checked",
      String(defaults.wheelVolume !== false)
    );
  });

  it("拨动开关写回对应字段（与 quick 表 / NowPlayingConfig 同一批键）", () => {
    const update = vi.fn();
    render(<MusicConfig instanceId="music-probe" config={cfg("music", { layout: "nowplaying" })} update={update} />);
    fireEvent.click(screen.getByRole("switch", { name: "标题与歌手居中" }));
    expect(update).toHaveBeenCalledWith({ centerTitle: true });
    fireEvent.click(screen.getByRole("switch", { name: "显示进度条" }));
    expect(update).toHaveBeenCalledWith({ showSeekbar: false });
    fireEvent.click(screen.getByRole("switch", { name: "显示随机/循环按钮" }));
    expect(update).toHaveBeenCalledWith({ showModeButtons: false });
    fireEvent.click(screen.getByRole("switch", { name: "滚轮调节应用音量" }));
    expect(update).toHaveBeenCalledWith({ wheelVolume: false });
  });
});

/* F7-09：本地图片是「列表已改、磁盘后删」的顺序——磁盘删除失败时列表已无该条，
   留下孤儿文件且用户再也看不到它。改为先删磁盘、成功后才改列表。 */
describe("GalleryConfig · 删图先落盘再改列表（F7-09）", () => {
  const stored = (id: string, path: string): GalleryPhoto => ({
    id,
    url: `asset://localhost/${id}.png`,
    label: id.toUpperCase(),
    storedPath: path
  });

  beforeEach(() => {
    mh.tauriOn = true;
    mh.invokeMock.mockReset();
    mh.toastMock.mockReset();
  });

  it("磁盘删除失败：列表保留该图并明确提示，不产生孤儿文件", async () => {
    mh.invokeMock.mockImplementation(async () => {
      throw new Error("file locked");
    });
    persistGallery("g3", [stored("a", "C:/gallery/a.png")]);
    render(<GalleryConfig config={cfg("gallery")} update={vi.fn()} instanceId="g3" />);

    await userEvent.click(screen.getByRole("button", { name: "删除图片" }));

    await waitFor(() =>
      expect(mh.toastMock).toHaveBeenCalledWith(expect.stringMatching(/删除本地图片文件失败/), "error")
    );
    expect(urls("g3")).toEqual(["asset://localhost/a.png"]);
    expect(screen.getByText("A")).toBeInTheDocument();
  });

  it("磁盘删除成功后才移除列表项（invoke 先于 commit）", async () => {
    let deleted = false;
    mh.invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "gallery_delete_file") deleted = true;
      return null;
    });
    persistGallery("g4", [stored("b", "C:/gallery/b.png")]);
    render(<GalleryConfig config={cfg("gallery")} update={vi.fn()} instanceId="g4" />);

    await userEvent.click(screen.getByRole("button", { name: "删除图片" }));

    await waitFor(() => expect(urls("g4")).toEqual([]));
    expect(deleted).toBe(true);
    expect(mh.toastMock).not.toHaveBeenCalled();
  });
});

/* F7-08：pin 有 src 字段却既无 CONFIG_FIELDS 行也无 schema——图片失效后只能删卡
   重钉。这里钉住入口存在与两种状态的回显。 */
describe("PinConfig · 贴图图片入口（F7-08）", () => {
  it("pin 已登记配置表单", () => {
    expect(CONFIGURED_WIDGET_TYPES).toContain("pin");
  });

  it("未设置时给说明；已有 src 时展示路径并提供重新选择入口", () => {
    mh.tauriOn = true;
    const { unmount } = render(<PinConfig config={cfg("pin")} update={vi.fn()} instanceId="pin-probe" />);
    expect(screen.getByText(/未设置图片/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新选择图片" })).toBeInTheDocument();
    unmount();

    render(<PinConfig config={cfg("pin", { src: "C:/gallery/x.png" })} update={vi.fn()} instanceId="pin-probe" />);
    expect(screen.getByText("C:/gallery/x.png")).toBeInTheDocument();
  });
});
