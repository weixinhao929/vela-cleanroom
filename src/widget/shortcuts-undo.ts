/**/
import { t } from "../i18n-lite";
import { pushAppToast } from "../components/ToastHost";

export type ShortcutsOp = {
  /** 操作名（撤销/重做 toast 展示用，如「移入文件夹」）。 */
  label: string;
  undo: () => void;
  redo: () => void;
};

/**/
const MAX_OPS = 100;

const undoStack: ShortcutsOp[] = [];
const redoStack: ShortcutsOp[] = [];

/** 记录一条已执行的操作：入撤销栈并清空重做栈。
 *  返回这张记录本身——toast 的「撤销」要撤的就是它（见 undoOp(target)）。 */
export function pushOp(op: ShortcutsOp): ShortcutsOp {
  undoStack.push(op);
  if (undoStack.length > MAX_OPS) undoStack.shift();
  redoStack.length = 0;
  return op;
}

export function canUndo(): boolean {
  return undoStack.length > 0;
}

export function canRedo(): boolean {
  return redoStack.length > 0;
}

/** 撤销一步：弹出栈顶执行其 undo，转入重做栈。栈空返回 null（不弹 toast）。
 *
 *  `target`：指定要撤的那条记录（F3-03）。toast 里的「撤销」必须撤自己那条
 *  ——toast 停留 4s、悬停/聚焦还会暂停计时，栈里可同时挂多条带「撤销」的
 *  toast，裸调只会永远弹栈顶（撤错对象）。目标已不在栈里（被撤过 / 被
 *  pushOp 清掉重做栈后又被挤出）时返回 null，不误撤别人的操作。 */
export function undoOp(target?: ShortcutsOp): ShortcutsOp | null {
  let op: ShortcutsOp | undefined;
  if (target) {
    const i = undoStack.indexOf(target);
    if (i < 0) return null;
    op = undoStack.splice(i, 1)[0];
  } else {
    op = undoStack.pop();
  }
  if (!op) return null;
  op.undo();
  redoStack.push(op);
  pushAppToast(t("已撤销"), op.label, "info");
  return op;
}

/** 重做一步：弹出重做栈执行其 redo，转回撤销栈。 */
export function redoOp(): ShortcutsOp | null {
  const op = redoStack.pop();
  if (!op) return null;
  op.redo();
  undoStack.push(op);
  pushAppToast(t("已重做"), op.label, "info");
  return op;
}

/** 全局键位处理体（capture 阶段，模块级单例——引用同一对栈）。 */
function onUndoKey(e: KeyboardEvent): void {
  if (!e.ctrlKey || e.altKey || e.metaKey) return;
  const key = e.key.toLowerCase();
  if (key !== "z" && key !== "y") return;
  // 文本输入焦点内让给原生撤销（重命名弹窗、URL 输入等）。
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
    return;
  }
  const wantRedo = key === "y" || (key === "z" && e.shiftKey);
  const op = wantRedo ? redoOp() : undoOp();
  if (!op) return;
  e.preventDefault();
  /* F3-04：本监听在 window 捕获阶段，事件随后还会流到 window 冒泡阶段的其它
     Ctrl+Z 处理（涂鸦等）——只 preventDefault 拦不住，一次按键两边各撤一步。
     拦在「确实消费了一次」这一刻；没撤到东西时放行，别人还能接手。 */
  e.stopImmediatePropagation();
}

/** 挂载计数：每个挂载的快捷方式组件调用 ensure（幂等），最后卸载的那个摘掉
 *  监听。此前只有 `wired` 布尔、永不复位——删掉最后一个卡片后监听仍在，栈
 *  非空时全局吞 Ctrl+Z（副作用还写回已删实例的配置键）。 */
let wiredCount = 0;

/** 全局键位按挂载计数接线；返回值是该实例的卸载函数（幂等）。 */
export function ensureShortcutsUndoKeys(): () => void {
  if (typeof window === "undefined") return () => {};
  if (wiredCount === 0) window.addEventListener("keydown", onUndoKey, true);
  wiredCount++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    wiredCount = Math.max(0, wiredCount - 1);
    if (wiredCount === 0) window.removeEventListener("keydown", onUndoKey, true);
  };
}

/** 测试复位：清空两栈（上一用例 pushOp 的残留会让下一用例的 Ctrl+Z 撤错
 *  步），并把键位接线复位到「未挂载」——监听的处理器现在是模块级具名
 *  函数，复位计数不会叠监听（旧实现留 `wired` 不复位正是为了躲这个）。 */
export function __resetShortcutsUndoForTest(): void {
  undoStack.length = 0;
  redoStack.length = 0;
  if (typeof window !== "undefined" && wiredCount > 0) window.removeEventListener("keydown", onUndoKey, true);
  wiredCount = 0;
}
