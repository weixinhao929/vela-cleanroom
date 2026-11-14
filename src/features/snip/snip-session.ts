/**
 * 截图编辑会话（非 UI 状态机）：历史栈（撤销/重做）+ 工具状态 + 三出口编排。
 *
 * WHY 独立成模块：这些状态此前以 5 个 useState 散落在 SnipView 里，撤销/重做
 * 在工具栏按钮、Ctrl+Z、Esc 三条路径各自手写一遍，成对操作漏一处就失衡——
 * C-5 记录过「工具栏撤销不入重做栈」「Ctrl+Shift+Z 先命中撤销分支导致净效果
 * 为零」两次同类事故。收进本模块后状态私有，只能经下面这几个动词改变；视图
 * 只剩渲染与指针接线。
 *
 * 边界（刻意的）：
 *  - 不 import React / 不碰 DOM：纯逻辑，可直接单测；
 *  - 不 import IPC / 窗口 API：导出副作用由调用方以 `SnipExitPorts` 注入，
 *    所以成功 / 用户取消 / 失败三条编排路径都能用假出口覆盖，不需要真 IPC；
 *  - 选区几何、拖拽会话、文字草稿属于指针/渲染态，仍留在视图。
 */
import type { Shape, Tool } from "./snip-logic";
import { commandErrorMessage } from "../../lib/command-error";

/** 三个出口：复制剪贴板 / 另存为 / 钉到桌面。 */
export type SnipExit = "copy" | "save" | "pin";

/** 出口结果：成交；用户取消（只有「另存为」会取消）。异常走 reject。 */
type SnipExitOutcome = "done" | "cancelled";

/**
 * 导出编排需要的外部能力（由视图注入）。
 * 会话只决定「何时合成、何时置忙、成功关闭 / 取消留窗 / 失败提示」，
 * 具体怎么复制、怎么落盘全在这里。
 */
export type SnipExitPorts = {
  /** 合成待导出的 PNG dataURL；返回 null 表示当前不可导出（帧未就绪 / 无选区）。 */
  compose: () => string | null;
  /** 三个出口的真实副作用；保存被用户取消时返回 "cancelled"。 */
  exits: Record<SnipExit, (dataUrl: string) => Promise<SnipExitOutcome>>;
  /** 失败提示（标题文案由视图翻译，会话只传出口与异常文本）。 */
  notifyFailure?: (exit: SnipExit, message: string) => void;
  /** 成功收尾（视图注入关窗）。 */
  onDone?: () => void;
};

/** 会话对外的只读快照；引用即变化信号。 */
type SnipSessionState = {
  /** 已提交的标注（画布绘制与导出都读它）。 */
  readonly strokes: readonly Shape[];
  readonly tool: Tool;
  readonly color: string;
  readonly busy: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
};

/** 会话接口：状态私有，只有这些动词能改它。 */
export type SnipSession = {
  /** 当前快照；无变化时返回同一对象（供 useSyncExternalStore 用）。 */
  getState: () => SnipSessionState;
  /** 订阅变化，返回退订函数。 */
  subscribe: (listener: () => void) => () => void;
  /** 提交一个图元（新图元使重做栈失效）。 */
  pushStroke: (shape: Shape) => void;
  undo: () => void;
  redo: () => void;
  /** 清空标注（含重做栈）；撤销与重做都随之归零。 */
  clear: () => void;
  setTool: (tool: Tool) => void;
  setColor: (color: string) => void;
  /** 走一个出口：合成 → 置忙 → 分发 → 收尾。同一时刻只有一个出口在飞。 */
  export: (exit: SnipExit, ports: SnipExitPorts) => Promise<void>;
};

/** 建一个空会话。初始颜色由视图传入，避免模块内复制一份调色板。 */
export function createSnipSession(init?: { color?: string; tool?: Tool }): SnipSession {
  /* 内部状态一律不可变替换：快照共享数组引用时，旧快照不能被后续操作改写，
     否则 React 拿到的「上一帧」会跟着变，比较失效。 */
  let strokes: Shape[] = [];
  let redo: Shape[] = [];
  let tool: Tool = init?.tool ?? "select";
  let color = init?.color ?? "#e5484d";
  let busy = false;

  /* 快照缓存：useSyncExternalStore 要求 getSnapshot 在无变化时返回同一引用，
     否则每次读取都被判为「变了」而无限重渲。 */
  let snapshot: SnipSessionState | null = null;
  const listeners = new Set<() => void>();

  const bump = (): void => {
    snapshot = null;
    for (const fn of [...listeners]) fn();
  };

  const getState = (): SnipSessionState => {
    snapshot ??= {
      strokes,
      tool,
      color,
      busy,
      canUndo: strokes.length > 0,
      canRedo: redo.length > 0
    };
    return snapshot;
  };

  const pushStroke = (shape: Shape): void => {
    strokes = [...strokes, shape];
    /* 新图元必须让重做失效：重做栈只对「刚被撤销的图元」有意义，留着它会在
       历史里插进一段不连续的记录（重做出已被新笔迹覆盖的路径）。 */
    redo = [];
    bump();
  };

  const undo = (): void => {
    if (strokes.length === 0) return; // 空栈边界：不动状态、不通知
    redo = [...redo, strokes[strokes.length - 1]];
    strokes = strokes.slice(0, -1);
    bump();
  };

  const redoLast = (): void => {
    if (redo.length === 0) return;
    strokes = [...strokes, redo[redo.length - 1]];
    redo = redo.slice(0, -1);
    bump();
  };

  const clear = (): void => {
    /* 清空必须连重做栈一起清：否则「清空 → 重做」会把刚清掉的图元放回来
       （工具栏橡皮擦此前只清 strokes，留下这个缺口；与 Esc 清空对齐）。 */
    if (strokes.length === 0 && redo.length === 0) return;
    strokes = [];
    redo = [];
    bump();
  };

  const setTool = (next: Tool): void => {
    if (tool === next) return;
    /* 换工具只影响后续图元的类型，历史保持——换个工具不该毁掉已画的标注。 */
    tool = next;
    bump();
  };

  const setColor = (next: string): void => {
    if (color === next) return;
    color = next;
    bump();
  };

  const runExport = async (exit: SnipExit, ports: SnipExitPorts): Promise<void> => {
    /* 已在导出中：按钮已 disabled，这里兜住程序化/键盘重入——两个出口并发会
       各关一次窗、各弹一次提示。 */
    if (busy) return;
    const dataUrl = ports.compose();
    if (!dataUrl) return; // 旧行为：合成不出来就静默不动（连 busy 都不置）
    busy = true;
    bump();
    try {
      const outcome = await ports.exits[exit](dataUrl);
      if (outcome === "cancelled") {
        // 用户取消另存为：留在覆盖窗，可换出口重试。
        busy = false;
        bump();
        return;
      }
      /* 成功：busy 保持置位——此刻调用方正在关窗，恢复按钮只会给关窗动画
         期间留出二次提交的窗口。 */
      ports.onDone?.();
    } catch (e) {
      busy = false;
      bump();
      /* C-1：失败必须可见——只恢复按钮的话，选区还在、用户却不知道为什么
         没复制 / 没保存 / 没钉上。 */
      ports.notifyFailure?.(exit, commandErrorMessage(e));
    }
  };

  return {
    getState,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    pushStroke,
    undo,
    redo: redoLast,
    clear,
    setTool,
    setColor,
    export: runExport
  };
}
