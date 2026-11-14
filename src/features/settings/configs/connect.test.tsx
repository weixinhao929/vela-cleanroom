/**
 * 连接类配置：BluetoothConfig 滑条草稿提交（FSet-06）+ EmailConfig 端口白名单（RM-03）。
 *
 * 历史缺陷：`圆环间距 / 自动刷新 / 低电量提醒` 三条滑条的 `onChange` 直连
 * `update()`——拖动一帧一次「现读权威配置 + JSON.parse + sanitizeWidgetConfig
 * 深洗 + 整包落盘 + 同窗广播」。拖一次滑条就是几十轮，且与其它页面已经统一
 * 的「拖动只写草稿、松手才提交」纪律不一致。
 *
 * 这里钉住：拖动期 update 零次（界面照常跟手），松手只提交一次。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

/* RM-03：EmailConfig 的账户表单只在 Tauri 下渲染（isTauri 闸门），而端口
   校验是纯前端逻辑——mock 掉 isTauri/invoke 才能渲染到端口输入框。 */
const h = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null),
  tauriOn: true
}));

vi.mock("../../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => h.tauriOn,
    invoke: (cmd: string, args?: unknown) => h.invokeMock(cmd, args)
  };
});

/* F7-09：账户删除 / 新增的落库失败回滚要触发确认框（删除）——恒 true 便于
   直接验证「失败后列表回到原状」。 */
vi.mock("../../../components/PromptDialog", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../components/PromptDialog")>();
  return { ...mod, confirmDialog: async () => true };
});

import { BluetoothConfig, EmailConfig } from "./connect";
import { defaultWidgetConfig, type WidgetConfigOf } from "../../../widget/config-schemas";

/** 设置页读到的配置一定过 schema（默认值单源）：夹具 = spec 默认值 + 本用例补丁。 */
const cfg = <T extends string>(type: T, patch: Record<string, unknown> = {}) =>
  ({ ...defaultWidgetConfig(type), ...patch }) as WidgetConfigOf<T>;

/** jsdom 没有 PointerEvent 构造器（fireEvent.pointerDown 丢 clientX）：手工合成
 *  带 clientX / pointerId 的冒泡事件，指针拖动才会真正换算数值。 */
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

const CONFIG = cfg("bluetooth", { gap: 16, autoRefreshSeconds: 30, lowBatteryThreshold: 20 });

describe("BluetoothConfig · 滑条草稿提交（FSet-06）", () => {
  it("圆环间距：拖动只写草稿，松手一次 update({ gap })", () => {
    const update = vi.fn();
    render(<BluetoothConfig instanceId="bt-probe" config={CONFIG} update={update} />);
    const slider = screen.getByRole("slider", { name: "圆环间距" });
    const track = stubTrack(slider);

    fireEvent(track, pointerEvent("pointerdown", 50));
    // 界面已跟手（草稿）：4 + 50% × 36 = 22。
    expect(slider.getAttribute("aria-valuenow")).toBe("22");
    fireEvent(track, pointerEvent("pointermove", 85));
    expect(update).not.toHaveBeenCalled();

    fireEvent(track, pointerEvent("pointerup", 85));
    expect(update).toHaveBeenCalledTimes(1);
    const patch = update.mock.calls[0][0] as { gap?: number };
    // 提交值 = 松手瞬间界面上的读数（4 + 85% × 36 = 34.6 → step 2 吸附 34）。
    expect(patch.gap).toBe(34);
    expect(Object.keys(patch)).toEqual(["gap"]);
  });

  it("自动刷新：拖动期零提交，松手一次 update({ autoRefreshSeconds })", () => {
    const update = vi.fn();
    render(<BluetoothConfig instanceId="bt-probe" config={CONFIG} update={update} />);
    const slider = screen.getByRole("slider", { name: "自动刷新" });
    const track = stubTrack(slider);

    fireEvent(track, pointerEvent("pointerdown", 40));
    fireEvent(track, pointerEvent("pointermove", 70));
    expect(update).not.toHaveBeenCalled();

    fireEvent(track, pointerEvent("pointerup", 70));
    expect(update).toHaveBeenCalledTimes(1);
    // 0 + 70% × 300 = 210 → step 10 吸附 210：松手时冲刷的是最后一个合帧位置。
    expect((update.mock.calls[0][0] as { autoRefreshSeconds?: number }).autoRefreshSeconds).toBe(210);
  });

  it("低电量提醒：拖动期零提交，松手一次 update({ lowBatteryThreshold })", () => {
    const update = vi.fn();
    render(<BluetoothConfig instanceId="bt-probe" config={CONFIG} update={update} />);
    const slider = screen.getByRole("slider", { name: "低电量提醒" });
    const track = stubTrack(slider);

    fireEvent(track, pointerEvent("pointerdown", 20));
    fireEvent(track, pointerEvent("pointermove", 60));
    expect(update).not.toHaveBeenCalled();

    fireEvent(track, pointerEvent("pointerup", 60));
    expect(update).toHaveBeenCalledTimes(1);
    // 0 + 60% × 50 = 30 → step 5 吸附 30。
    expect((update.mock.calls[0][0] as { lowBatteryThreshold?: number }).lowBatteryThreshold).toBe(30);
  });

  it("键盘步进是离散提交：一次方向键 = 一次 update（不落草稿）", () => {
    const update = vi.fn();
    render(<BluetoothConfig instanceId="bt-probe" config={CONFIG} update={update} />);
    const slider = screen.getByRole("slider", { name: "圆环间距" });
    expect(slider.getAttribute("aria-valuenow")).toBe("16");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0][0] as { gap?: number }).gap).toBe(18);
  });

  it("配置缺字段时滑条回落各自默认值（不是 0 / NaN）", () => {
    render(<BluetoothConfig instanceId="bt-probe" config={cfg("bluetooth", { layout: "list" })} update={vi.fn()} />);
    /* F7-05：圆环间距此前按布局回落 12（list）/ 16，而 bluetoothConfigSchema
       的 gap 默认恒为 16、页面读到的配置又一定过过 sanitize（gap 必然存在）
       ——12 分支不可达，却让「首次打开设置页 16 / 卡片排 12」两套默认值并存。
       现在设置页与 schema 同源：一律 16。 */
    expect(screen.getByRole("slider", { name: "圆环间距" }).getAttribute("aria-valuenow")).toBe("16");
    expect(screen.getByRole("slider", { name: "自动刷新" }).getAttribute("aria-valuenow")).toBe("30");
    expect(screen.getByRole("slider", { name: "低电量提醒" }).getAttribute("aria-valuenow")).toBe("20");
  });
});

/**
 * F7-06：类型筛选下拉此前缺「外设」「穿戴」——而 Rust 的 device_type_from_cod
 * （bluetooth.rs）在名称推断落「其他」时会返回这两个值，组件按
 * `device_type === filterType` 精确比对，下拉里没有就永远筛不出这类设备。
 */
describe("BluetoothConfig · 类型筛选选项完整性（F7-06）", () => {
  it("下拉包含 Rust 会返回的全部设备类型（含外设 / 穿戴），选中即写 filterType", () => {
    const update = vi.fn();
    render(<BluetoothConfig instanceId="bt-probe" config={cfg("bluetooth")} update={update} />);
    fireEvent.click(screen.getByRole("button", { name: "全部" }));

    for (const name of ["音频", "鼠标", "键盘", "手表", "手柄", "打印机", "手机", "触控笔", "外设", "穿戴", "其他"]) {
      expect(screen.getByRole("option", { name }), `类型筛选缺「${name}」`).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("option", { name: "穿戴" }));
    expect(update).toHaveBeenCalledWith({ filterType: "穿戴" });
  });
});

/**
 * RM-03 / P2-12：邮件端口白名单。
 *
 * 历史缺陷：Rust 侧 `email.rs` 只放行 993/143（防受信窗被注入后拿任意
 * host:port 扫内网），前端端口输入却允许 1–65535——用户能存下一个永远连
 * 不上的账户：保存/测试都不报错，只有轮询时才撞上「端口不在允许范围」。
 * P2-12 起两端同口径放行 993 / 1993（IMAPS）与 143 / 1430（IMAP）：自定义
 * 端口有了自救入口，白名单外的端口仍是「还原上次值 + 可见提示」而非静默失败。
 */
describe("EmailConfig · IMAP 端口白名单（RM-03 / P2-12）", () => {
  const REJECTED = "端口仅支持 993 / 1993（IMAPS）与 143 / 1430（IMAP），已还原为上次保存的值";

  it("拒绝白名单外的 2525：提示支持的端口，并还原为上次保存的端口", async () => {
    render(<EmailConfig instanceId="email-probe" config={cfg("email")} update={vi.fn()} />);
    const input = screen.getByLabelText("IMAP 端口") as HTMLInputElement;
    expect(input.value).toBe("993");

    fireEvent.change(input, { target: { value: "2525" } });
    fireEvent.blur(input);

    expect(await screen.findByText(REJECTED)).toBeTruthy();
    expect(input.value).toBe("993");
    expect(input.getAttribute("aria-invalid")).toBe("true");
  });

  it("接受白名单内的 143", async () => {
    render(<EmailConfig instanceId="email-probe" config={cfg("email")} update={vi.fn()} />);
    const input = screen.getByLabelText("IMAP 端口") as HTMLInputElement;

    fireEvent.change(input, { target: { value: "143" } });
    fireEvent.blur(input);

    expect(input.value).toBe("143");
    expect(screen.queryByText(REJECTED)).toBeNull();
  });

  it("接受自定义端口 1993 / 1430（P2-12：不再硬拒）", async () => {
    render(<EmailConfig instanceId="email-probe" config={cfg("email")} update={vi.fn()} />);
    const input = screen.getByLabelText("IMAP 端口") as HTMLInputElement;

    for (const port of ["1993", "1430"]) {
      fireEvent.change(input, { target: { value: port } });
      fireEvent.blur(input);
      expect(input.value).toBe(port);
      expect(screen.queryByText(REJECTED)).toBeNull();
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
    }
  });
});

/* F7-09：账户列表此前「先改本地态、后落库」，失败只显示错误不回滚——界面停在
   已删/已加的状态，磁盘仍是旧列表，重进页面（load_email_accounts）就「复活」。
   现在失败即回滚，展示与磁盘始终一致。 */
describe("EmailConfig · 账户落库失败回滚（F7-09）", () => {
  const saved = { email: "a@x.com", server: "imap.x.com", port: 993, password: "p", use_tls: true };

  const stub = (saveFails: boolean) => {
    h.invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "load_email_accounts") return [saved];
      if (cmd === "save_email_accounts") {
        if (saveFails) throw new Error("db locked");
        return null;
      }
      return null;
    });
  };

  afterEach(() => {
    h.invokeMock.mockReset();
    h.invokeMock.mockImplementation(async () => null);
  });

  it("删除账户落库失败 → 列表回滚，账户仍在（不再出现「界面已删、磁盘还在」）", async () => {
    stub(true);
    render(<EmailConfig instanceId="email-probe" config={cfg("email")} update={vi.fn()} />);
    expect(await screen.findByText("a@x.com")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "删除账户" }));

    // 失败后回滚：账户重新出现在列表里，并给出错误。
    expect(await screen.findByText(/db locked/)).toBeTruthy();
    expect(screen.getByText("a@x.com")).toBeTruthy();
  });

  it("删除账户落库成功 → 列表真正移除", async () => {
    stub(false);
    render(<EmailConfig instanceId="email-probe" config={cfg("email")} update={vi.fn()} />);
    expect(await screen.findByText("a@x.com")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "删除账户" }));

    await waitFor(() => expect(screen.queryByText("a@x.com")).toBeNull());
  });

  it("新增账户落库失败 → 列表回滚为空，不留下「界面已加、磁盘没有」的账户", async () => {
    stub(true);
    render(<EmailConfig instanceId="email-probe" config={cfg("email")} update={vi.fn()} />);
    expect(await screen.findByText("a@x.com")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("IMAP 服务器地址"), { target: { value: "imap.y.com" } });
    fireEvent.change(screen.getByLabelText("登录邮箱"), { target: { value: "b@x.com" } });
    fireEvent.change(screen.getByLabelText("应用专用密码"), { target: { value: "p" } });
    fireEvent.click(screen.getByRole("button", { name: "添加账户" }));

    expect(await screen.findByText(/db locked/)).toBeTruthy();
    expect(screen.queryByText("b@x.com")).toBeNull();
    expect(screen.getByText("a@x.com")).toBeTruthy();
  });
});
