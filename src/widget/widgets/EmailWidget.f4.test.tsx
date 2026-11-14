/**
 * F4-13：邮件卡的离线门 / 错误文案 / 同 local-part 页签。
 *
 * 旧行为：
 *  - 无 `isOnline()` 门，断网时每轮轮询都要走完「超时 + 2 次退避」才失败；
 *  - 失败串原样贴进卡片（IMAP/Rust 原始报错常多行、几百字符）；
 *  - 页签与过滤只取 `@` 前的前缀，`me@a.com` 与 `me@b.com` 被并成一个页签，
 *    两边的邮件混在一起。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  online: { value: true },
  onlineHandlers: [] as Array<(up: boolean) => void>
}));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, isTauri: () => true, invoke: (cmd: string, args?: unknown) => mocks.invoke(cmd, args) };
});

vi.mock("../../lib/online-status", () => ({
  isOnline: () => mocks.online.value,
  useOnline: () => mocks.online.value,
  subscribeOnline: (fn: (up: boolean) => void) => {
    mocks.onlineHandlers.push(fn);
    return () => {
      mocks.onlineHandlers = mocks.onlineHandlers.filter((h) => h !== fn);
    };
  }
}));

vi.mock("../../lib/notifications", () => ({ sourceNotify: vi.fn() }));

import { EmailWidget } from "./EmailWidget";

const ID = "mail-f4";
const acct = (email: string) => ({ server: "imap.test", port: 993, email, password: "", use_tls: true });

const fetchCalls = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "fetch_emails");

beforeEach(() => {
  mocks.online.value = true;
  mocks.onlineHandlers = [];
  mocks.invoke.mockReset();
  localStorage.clear();
  mocks.invoke.mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "load_email_accounts") return [acct("me@a.com"), acct("me@b.com")];
    if (cmd === "fetch_emails") {
      const email = (args as { account: { email: string } }).account.email;
      return [
        {
          id: `${email}-1`,
          from: email,
          subject: email === "me@a.com" ? "来自 A 域" : "来自 B 域",
          preview: "摘要",
          date: new Date().toISOString(),
          unread: false
        }
      ];
    }
    return null;
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("EmailWidget F4-13", () => {
  it("离线时不发起 fetch_emails，并明示离线（不再空跑超时 + 重试）", async () => {
    mocks.online.value = false;
    render(<EmailWidget instanceId={ID} />);
    await act(async () => {});
    expect(fetchCalls()).toHaveLength(0);
    expect(screen.getByText("当前离线，联网后自动更新")).toBeInTheDocument();
  });

  it("恢复联网立即补拉一次", async () => {
    mocks.online.value = false;
    render(<EmailWidget instanceId={ID} />);
    await act(async () => {});
    expect(fetchCalls()).toHaveLength(0);

    mocks.online.value = true;
    await act(async () => {
      for (const fn of [...mocks.onlineHandlers]) fn(true);
    });
    expect(fetchCalls()).toHaveLength(2); // 每个账户一次
  });

  it("同 local-part 的不同域账户各有独立页签，不再混在一起", async () => {
    render(<EmailWidget instanceId={ID} />);
    expect(await screen.findByText("来自 A 域")).toBeInTheDocument();
    expect(screen.getByText("来自 B 域")).toBeInTheDocument();

    // 前缀重名 → 页签用完整地址区分。
    fireEvent.click(screen.getByRole("button", { name: "me@a.com" }));
    expect(screen.getByText("来自 A 域")).toBeInTheDocument();
    expect(screen.queryByText("来自 B 域")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "me@b.com" }));
    expect(screen.getByText("来自 B 域")).toBeInTheDocument();
    expect(screen.queryByText("来自 A 域")).toBeNull();
  });

  it("认证失败不重试；错误串被压成单行短摘要（不把原始多行报错贴进卡片）", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_email_accounts") return [acct("me@a.com")];
      if (cmd === "fetch_emails") {
        // 原始报错：多行 + 超长（旧实现原样贴进卡片）。
        throw new Error(
          ["IMAP 认证失败:", "  at connect (imap.js:1:1)", "x".repeat(300)].join(String.fromCharCode(10))
        );
      }
      return null;
    });
    render(<EmailWidget instanceId={ID} />);
    const node = await screen.findByText(/全部账户拉取失败/);
    expect(node.textContent).not.toContain(String.fromCharCode(10));
    expect((node.textContent ?? "").length).toBeLessThan(140);
    // 认证类失败只尝试一次（此前对任意非 HTTP 错误都重试 2 次）。
    expect(fetchCalls()).toHaveLength(1);
  });
});

/**
 * P3（列表全量挂载）：每账户最多 maxItems（≤50）封、多账户合并即上百行，
 * 此前整表一次挂载。接入 useIncrementalList 后：首屏 30 行、滚到底追加 30 行，
 * 账户页签（resetKey）切换回首屏窗口；空态 / 加载态不受影响。
 *
 * 环境要点：jsdom 没有布局，所有元素的 scrollHeight/clientHeight 恒为 0，而
 * hook 的「容器没填满就补齐」会因此把窗口一路扩到全量——本组用例临时给
 * HTMLElement 原型装一个「高列表容器」几何（滚动条存在），窗口才按真实行为走。
 */
describe("EmailWidget 增量列表（P3）", () => {
  const ROW_PX = 42;
  const ROWS_PER_ACCOUNT = 50;
  const ACCOUNTS = Array.from({ length: 5 }, (_, i) => acct(`u${i}@a.com`));

  /** 每元素独立的 scrollTop（jsdom 的 scrollTop 恒为 0，写不进去）。 */
  const scrollTops = new WeakMap<HTMLElement, number>();
  let restoreGeometry: (() => void) | null = null;

  beforeEach(() => {
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(proto, "scrollHeight", {
      configurable: true,
      get: () => ACCOUNTS.length * ROWS_PER_ACCOUNT * ROW_PX
    });
    Object.defineProperty(proto, "scrollTop", {
      configurable: true,
      get(this: HTMLElement) {
        return scrollTops.get(this) ?? 0;
      },
      set(this: HTMLElement, v: number) {
        scrollTops.set(this, v);
      }
    });
    restoreGeometry = () => {
      const p = HTMLElement.prototype as unknown as Record<string, unknown>;
      delete p.clientHeight;
      delete p.scrollHeight;
      delete p.scrollTop;
    };

    mocks.invoke.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "load_email_accounts") return ACCOUNTS;
      if (cmd === "fetch_emails") {
        const addr = (args as { account: { email: string } }).account.email;
        return Array.from({ length: ROWS_PER_ACCOUNT }, (_, i) => ({
          id: `${addr}-${i}`,
          from: addr,
          subject: `${addr} 第 ${i} 封`,
          preview: "摘要",
          date: new Date().toISOString(),
          unread: false
        }));
      }
      return null;
    });
  });

  afterEach(() => {
    restoreGeometry?.();
    restoreGeometry = null;
  });

  const rows = (c: HTMLElement) => c.querySelectorAll(".mail-item");
  const mailList = (c: HTMLElement) => c.querySelector(".mail-list") as HTMLElement;

  it("5 账户各 50 封：首屏只挂 30 行，滚动到底追加一个步长", async () => {
    const { container } = render(<EmailWidget instanceId={ID} />);
    // 等首拉落地（250 封进 state）。
    await waitFor(() => expect(rows(container)).toHaveLength(30));

    const list = mailList(container);
    act(() => {
      list.scrollTop = ACCOUNTS.length * ROWS_PER_ACCOUNT * ROW_PX - 400;
      fireEvent.scroll(list);
    });
    expect(rows(container)).toHaveLength(60);
  });

  it("切账户页签（resetKey）：回到首屏 30 行，不沿用已扩容窗口", async () => {
    const { container } = render(<EmailWidget instanceId={ID} />);
    await waitFor(() => expect(rows(container)).toHaveLength(30));

    const list = mailList(container);
    act(() => {
      list.scrollTop = ACCOUNTS.length * ROWS_PER_ACCOUNT * ROW_PX - 400;
      fireEvent.scroll(list);
    });
    expect(rows(container)).toHaveLength(60);

    // 账户页签值是完整地址、显示名是前缀（u0 / u1 …）。
    fireEvent.click(screen.getByRole("button", { name: "u0" }));
    await waitFor(() => expect(rows(container)).toHaveLength(30));
    // 只剩该账户的信（50 封，窗口 30）。
    expect(rows(container)[0].textContent).toContain("u0@a.com");
  });

  it("空态不受影响：无邮件时仍显示「暂无邮件」", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_email_accounts") return [acct("me@a.com")];
      if (cmd === "fetch_emails") return [];
      return null;
    });
    render(<EmailWidget instanceId={ID} />);
    expect(await screen.findByText("暂无邮件")).toBeInTheDocument();
  });
});
