/**/
import { beforeEach, describe, expect, it } from "vitest";

import {
  __resetShortcutsUndoForTest,
  canRedo,
  canUndo,
  ensureShortcutsUndoKeys,
  pushOp,
  redoOp,
  undoOp
} from "./shortcuts-undo";

const pressCtrlZ = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true }));

describe("shortcuts-undo 命令栈", () => {
  beforeEach(() => __resetShortcutsUndoForTest());

  it("undo/redo 对称：执行逆操作并透传 label", () => {
    let v = 0;
    pushOp({
      label: "op-a",
      undo: () => {
        v = 0;
      },
      redo: () => {
        v = 1;
      }
    });
    pushOp({
      label: "op-b",
      undo: () => {
        v = 1;
      },
      redo: () => {
        v = 2;
      }
    });
    expect(canUndo()).toBe(true);
    expect(canRedo()).toBe(false);
    expect(undoOp()?.label).toBe("op-b");
    expect(v).toBe(1);
    expect(redoOp()?.label).toBe("op-b");
    expect(v).toBe(2);
    // 重做栈耗尽。
    expect(undoOp()).not.toBeNull();
    expect(undoOp()).not.toBeNull();
    expect(canUndo()).toBe(false);
    expect(undoOp()).toBeNull();
    expect(redoOp()).not.toBeNull();
    expect(redoOp()).not.toBeNull();
    expect(redoOp()).toBeNull();
  });

  it("pushOp 清空重做栈（经典语义）", () => {
    pushOp({ label: "x", undo: () => {}, redo: () => {} });
    expect(undoOp()).not.toBeNull();
    expect(canRedo()).toBe(true);
    pushOp({ label: "y", undo: () => {}, redo: () => {} });
    expect(canRedo()).toBe(false);
  });

  it("栈深上限 100：最早的记录被挤出", () => {
    for (let i = 0; i < 105; i++) {
      pushOp({ label: `bulk-${i}`, undo: () => {}, redo: () => {} });
    }
    let n = 0;
    while (undoOp()) n++;
    expect(n).toBe(100);
  });

  it("F3-03：undoOp(target) 撤指定那条（不是栈顶），目标过期则不误撤别人", () => {
    const log: string[] = [];
    const a = pushOp({ label: "a", undo: () => log.push("undo-a"), redo: () => log.push("redo-a") });
    pushOp({ label: "b", undo: () => log.push("undo-b"), redo: () => log.push("redo-b") });

    // toast 挂着 a 的「撤销」、栈顶已是 b：撤的是 a。
    expect(undoOp(a)?.label).toBe("a");
    expect(log).toEqual(["undo-a"]);
    expect(canUndo()).toBe(true);
    expect(undoOp()?.label).toBe("b");

    // a 已被撤过：再点同一条 toast（理论上的重复触发）不撤别人。
    pushOp({ label: "c", undo: () => log.push("undo-c"), redo: () => {} });
    expect(undoOp(a)).toBeNull();
    expect(log).toEqual(["undo-a", "undo-b"]);
    expect(canUndo()).toBe(true);
  });
});

describe("F3-04：全局键位按挂载计数接线", () => {
  beforeEach(() => __resetShortcutsUndoForTest());

  it("多个实例共用一条监听；最后一个卸载即摘掉，Ctrl+Z 不再被吞", () => {
    const releaseA = ensureShortcutsUndoKeys();
    const releaseB = ensureShortcutsUndoKeys();
    let undone = 0;
    pushOp({
      label: "x",
      undo: () => {
        undone++;
      },
      redo: () => {}
    });

    pressCtrlZ();
    expect(undone).toBe(1);

    // 还有一个实例在用：监听留着。
    releaseA();
    pushOp({
      label: "y",
      undo: () => {
        undone++;
      },
      redo: () => {}
    });
    pressCtrlZ();
    expect(undone).toBe(2);

    // 全部卸载：监听摘掉，栈里还压着东西也不再消费 Ctrl+Z。
    releaseB();
    releaseB(); // 幂等
    pushOp({
      label: "z",
      undo: () => {
        undone++;
      },
      redo: () => {}
    });
    pressCtrlZ();
    expect(undone).toBe(2);
  });

  it("确实消费时拦住同一按键的其它监听（一次 Ctrl+Z 不撤两步）；没撤到东西时放行", () => {
    const release = ensureShortcutsUndoKeys();
    let other = 0;
    const otherListener = () => {
      other++;
    };
    // 涂鸦等组件的形态：window 冒泡阶段的 keydown。
    window.addEventListener("keydown", otherListener);
    try {
      pushOp({ label: "x", undo: () => {}, redo: () => {} });
      pressCtrlZ();
      expect(other).toBe(0);

      // 栈已空：这次没有消费，事件照常流到别人那里。
      pressCtrlZ();
      expect(other).toBe(1);
    } finally {
      window.removeEventListener("keydown", otherListener);
      release();
    }
  });
});
