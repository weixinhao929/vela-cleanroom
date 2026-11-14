import { beforeEach, describe, expect, it, vi } from "vitest";

const suspendHitRects = vi.fn();
const resumeHitRects = vi.fn();

vi.mock("./useClickThrough", () => ({
  suspendHitRects: () => suspendHitRects(),
  resumeHitRects: () => resumeHitRects()
}));

import { beginEditSession, resetEditSessionsForTests } from "./edit-session";

describe("edit-session", () => {
  beforeEach(() => {
    resetEditSessionsForTests();
    suspendHitRects.mockClear();
    resumeHitRects.mockClear();
  });

  it("拖拽会话挂起命中采集，缩放会话不碰它", () => {
    const drag = beginEditSession({ suspendHitRects: true });
    expect(suspendHitRects).toHaveBeenCalledTimes(1);
    drag.end();
    expect(resumeHitRects).toHaveBeenCalledTimes(1);

    suspendHitRects.mockClear();
    resumeHitRects.mockClear();
    const resize = beginEditSession({ suspendHitRects: false });
    expect(suspendHitRects).not.toHaveBeenCalled();
    resize.end();
    expect(resumeHitRects).not.toHaveBeenCalled();
  });

  it("active 反映会话状态", () => {
    const session = beginEditSession();
    expect(session.active).toBe(true);
    session.end();
    expect(session.active).toBe(false);
  });
});
