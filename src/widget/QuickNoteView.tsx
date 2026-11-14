import { useEffect, useRef, useState } from "react";
import { Check, CornerDownLeft } from "lucide-react";
import { flushNotesToBackend, loadNotes, pickQuickNoteTarget, saveNotes, type Note } from "../lib/layout/notes-store";
import { useT } from "../i18n-lite";
import { animDurations } from "../lib/durations";
import { invoke } from "../lib/tauri";

/**
 * W-067 全局速记窗口（Ctrl+Alt+Q 呼出）。
 * 独立小窗口（index.html#quick-note），保存后写入便签数最多的实例，
 * 并通过 `layout_set_notes` 落库（其它窗随 `state:layout` 的 notes 切片刷新；发送与
 * notes-store 的外部写路径共用同一 helper，避免双发）。 */
export function QuickNoteView() {
  const tr = useT();
  const [text, setText] = useState("");
  const [target, setTarget] = useState<string>("");
  const [targetCount, setTargetCount] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState(false);
  /* 退场（H1）：先播 pop-out 再隐藏窗口，与命令面板关闭同节奏；
     窗口本体由 Rust visible(false) 创建、main.tsx 首帧握手（self_window_action）
     后显示。 */
  const [closing, setClosing] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const id = pickQuickNoteTarget();
    setTarget(id);
    setTargetCount(loadNotes(id).length);
    inputRef.current?.focus();
  }, []);

  /* P2-16：本窗关闭 = 隐藏（Rust 侧 CloseRequested → prevent_close + hide），
     窗口不再销毁——下次热键走复用分支，主线程不会内联冷建 WebView2。隐藏保留
     整棵 React 树，挂载期的一次性初始化因此只在进程内首次呼出时发生：
     - `quick-note:hidden`（Alt+F4 走 Rust 关闭路径）：复位组件态草稿；
     - `quick-note:shown`（Rust 复用分支重显）：重算落点便签 + 回收焦点。
     前端主动隐藏（close()）时就地复位，不等事件。 */
  useEffect(() => {
    let alive = true;
    const unlisteners: Array<() => void> = [];
    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const onHidden = await listen("quick-note:hidden", () => {
          if (!alive) return;
          setText("");
          setSaving(false);
          setSaved(false);
          setSaveError(false);
          setClosing(false);
        });
        const onShown = await listen("quick-note:shown", () => {
          if (!alive) return;
          const id = pickQuickNoteTarget();
          setTarget(id);
          setTargetCount(loadNotes(id).length);
          inputRef.current?.focus();
        });
        if (!alive) {
          onHidden();
          onShown();
          return;
        }
        unlisteners.push(onHidden, onShown);
      })
      .catch((err: unknown) => console.error("[quick-note] window event listener setup failed", err));
    return () => {
      alive = false;
      for (const un of unlisteners) un();
    };
  }, []);

  const close = () => {
    if (closing) return;
    setClosing(true);
    /* 三.1：等待与 CSS quick-note-out（--dur-fx-xfast）同源取值——原注释
       130ms / JS 140ms / CSS 120ms 三数互不一致且不随速度档。+20ms 兜底尾帧。 */
    window.setTimeout(() => {
      /* 隐藏后 React 树仍在：草稿不就地清掉，下次呼出会「复活」上一次的正文。
         退场动画已播完，此刻复位不可见。capability 已撤掉 allow-hide，改走
         Rust 的 self_window_action（只作用于本窗）。 */
      setText("");
      setSaving(false);
      setSaved(false);
      setSaveError(false);
      setClosing(false);
      void invoke("self_window_action", { action: "hide" }).catch((err: unknown) =>
        console.error("[quick-note] hide failed", err)
      );
    }, animDurations().fxXfastMs + 20);
  };

  const save = () => {
    const body = text.trim();
    if (!body || saving) return;
    setSaving(true);
    setSaveError(false);
    const note: Note = { id: crypto.randomUUID(), text: body, updatedAt: new Date().toISOString() };
    const next = [note, ...loadNotes(target)];
    saveNotes(target, next);
    /* 保存成功反馈（M3）：先播对勾再退场（共 ~300ms），与待办勾选的
       springCheck 同语言——保存与关窗之间没有视觉确认，用户不确定写没写上。
       M6 起便签权威在 SQLite：这里等 `layout_set_notes` 回执后再退场，失败
       补一次重试（1s 后，退场顺延到重试结束）；仍失败则**保留窗口**并提示
       重试，不能显示“已保存”后关窗（P2-1：内容只留本窗缓存会在下次启动
       被 SQLite 快照覆盖）。 */
    const finish = () => {
      setSaved(true);
      window.setTimeout(close, animDurations().fxMs);
    };
    const fail = () => {
      setSaving(false);
      setSaveError(true);
    };
    const attempt = (retried: boolean): Promise<void> =>
      flushNotesToBackend(target, next).then(finish, () =>
        retried
          ? Promise.resolve().then(fail)
          : new Promise<void>((resolve) => window.setTimeout(() => resolve(attempt(true)), 1000))
      );
    void attempt(false);
  };

  return (
    <div className={`quick-note${closing ? " is-closing" : ""}`}>
      {/* RW-06：无边框窗的拖动落点。落位跟随光标所在屏是主路径（Rust 侧
          show_or_create_quick_note 复用分支也会重定位），这里保证落位意外
          失效时用户仍能自行把窗拖到目标屏（capabilities/quick-note.json 已
          授予 core:window:allow-start-dragging）。 */}
      <div className="quick-note-head" data-tauri-drag-region>
        <span>{tr("速记")}</span>
        <span className="quick-note-kbd">
          Ctrl+Enter {tr("保存")} · Esc {tr("关闭")}
        </span>
      </div>
      <textarea
        ref={inputRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          /* IME 组合期 Esc 是取消候选词，不得关窗丢草稿。 */
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            close();
          } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            save();
          }
        }}
        placeholder={tr("想到什么就记下来…支持 #标签 与 Markdown")}
        rows={5}
        autoFocus
      />
      <div className="quick-note-foot">
        <span className="quick-note-target">
          {saveError ? (
            <span className="quick-note-error">{tr("保存失败，请按 Ctrl+Enter 重试")}</span>
          ) : (
            <>
              {tr("将保存到")}{" "}
              {target === "quicknote"
                ? tr("默认便签（添加便签小组件后自动汇入）")
                : `${tr("便签")} · ${targetCount} ${tr("条")}`}
            </>
          )}
        </span>
        <button onClick={save} disabled={!text.trim() || saving} data-interactive>
          {saved ? <Check size={13} className="quick-note-check" /> : <CornerDownLeft size={12} />}
          {saved ? tr("已保存") : tr("保存")}
        </button>
      </div>
    </div>
  );
}
