import { resumeHitRects, suspendHitRects } from "./useClickThrough";

/**
 * 编辑会话（拖拽 / 缩放）的唯一挂起闸。
 *
 * M3 起布局广播已删除：拖动期只改内存/预览，pointerup 才提交一次后端写，
 * 因此只剩命中矩形挂起需要按引用计数管理。`end()` 幂等，调用方只需持有
 * 自己那一个。
 */
export type EditSession = {
  /** 会话是否仍未结束。 */
  readonly active: boolean;
  /** 结束会话；重复调用无害。 */
  end(): void;
};

let hitRectDepth = 0;

/** 开始一次编辑会话。`suspendHitRects` 默认 true（拖拽语义）；缩放传 false。 */
export function beginEditSession(options?: { suspendHitRects?: boolean }): EditSession {
  const withHitRects = options?.suspendHitRects !== false;
  if (withHitRects) {
    hitRectDepth += 1;
    if (hitRectDepth === 1) suspendHitRects();
  }
  let ended = false;
  return {
    get active() {
      return !ended;
    },
    end() {
      if (ended) return;
      ended = true;
      if (withHitRects) {
        hitRectDepth -= 1;
        if (hitRectDepth === 0) resumeHitRects();
      }
    }
  };
}

/** 测试专用：把命中矩形闸复位到初始状态。 */
export function resetEditSessionsForTests(): void {
  hitRectDepth = 0;
  resumeHitRects();
}
