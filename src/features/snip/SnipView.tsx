/**/
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowUpRight,
  Copy,
  Crop,
  Eraser,
  Highlighter,
  Maximize2,
  Minus,
  PenLine,
  Pin,
  Redo2,
  Save,
  Square,
  Type,
  Undo2,
  Circle
} from "lucide-react";
import { invoke, invokeWithTimeout, isTauri } from "../../lib/tauri";
import { isComposingEvent } from "../../lib/overlay-keyboard";
import { uiZoom } from "../../lib/ui-zoom";
import { useT } from "../../i18n-lite";
import { pushAppToast } from "../../components/ToastHost";
import {
  MIN_SELECTION,
  clampRect,
  composeSnip,
  hitTestCorner,
  moveRect,
  normalizeRect,
  rectContains,
  resizeRect,
  snipLayout,
  drawShape,
  type Corner,
  type Rect,
  type Shape,
  type Tool
} from "./snip-logic";
import { createSnipSession, type SnipExitPorts } from "./snip-session";
import type { SnipFrame } from "../../types/bindings/SnipFrame";
import type { SnipPinResult } from "../../types/bindings/SnipPinResult";
import "./snip.css";

const COLORS = ["#e5484d", "#f5a524", "#28c840", "#3b82f6", "#ffffff", "#111111"];
const PEN_SIZE = 4;
const TEXT_SIZE = 20;
const MOSAIC_MIN = 12;

type DragState =
  | { kind: "none" }
  | { kind: "new"; x0: number; y0: number }
  | { kind: "move"; startX: number; startY: number; orig: Rect }
  | { kind: "resize"; corner: Corner }
  | { kind: "draw"; shape: Shape };

export function SnipView() {
  const tr = useT();
  /* 会话（历史栈 / 工具 / 导出编排）收在 snip-session：这里只持有一个引用 +
     useSyncExternalStore 订阅，组件实例不进会话，纯逻辑另测。 */
  const [session] = useState(() => createSnipSession({ color: COLORS[0] }));
  const snap = useSyncExternalStore(session.subscribe, session.getState);
  /* 渲染侧命名保持旧写法，JSX 与绘制循环改动面最小。 */
  const { strokes: shapes, tool, color, busy } = snap;
  const [frame, setFrame] = useState<SnipFrame | null>(null);
  const [imgReady, setImgReady] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [sel, setSel] = useState<Rect | null>(null);
  const [drag, setDrag] = useState<DragState>({ kind: "none" });
  const [textAt, setTextAt] = useState<[number, number] | null>(null);
  const [textDraft, setTextDraft] = useState("");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const shownRef = useRef(false);
  // C-5：冻结帧地址收进 state——render 期读 imgRef.current?.src 依赖「恰好
  // 有别的状态变化触发重渲」才拿到值，convertFileSrc 异步就绪本身不通知渲染。
  const [frameSrc, setFrameSrc] = useState("");

  /* FF-01：三套坐标域一次换算清楚（物理 / 逻辑 / 布局）。inline 尺寸与选区
     几何必须是**布局** px——`html{zoom: uiZoom}` 渲染时再乘回 uiZoom，把
     `phys/scale`（逻辑 px）直接当 inline 宽高写会让覆盖层比窗口大 uiZoom 倍，
     右侧/底部被 overflow:hidden 裁掉，右下区域框不到。指针侧的 `localPos()`
     一直除的是同一个 uiZoom，两侧现在同域。 */
  const { layoutW, layoutH, pxScale } = snipLayout(
    frame?.phys_w ?? 0,
    frame?.phys_h ?? 0,
    frame?.scale ?? 1,
    typeof document === "undefined" ? 1 : uiZoom()
  );

  /* 就绪握手：取帧元数据 + 加载冻结帧，首帧后 show。C-1：取帧被拒/超时的
     覆盖窗既不 show 也不 close——Rust 3s 兜底 show 后是纯黑遮罩盖住全屏；
     失败分支与 img.onerror 同款直接关窗退出。 */
  useEffect(() => {
    if (!isTauri()) return;
    /* P3-52：取帧加 3s 超时——Rust 侧抓屏卡在 DWM/GPU 上时 invoke 永挂，
       覆盖窗既不 show 也不 close，屏幕只剩一层半透明遮罩且无任何提示。
       超时走 catch → 关窗退出。 */
    invokeWithTimeout<SnipFrame | null>("get_snip_frame", undefined, 3000)
      .then((f) => {
        if (!f) {
          void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().close());
          return;
        }
        setFrame(f);
      })
      .catch(() => {
        void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().close());
      });
  }, []);

  useEffect(() => {
    if (!frame) return;
    const img = new Image();
    img.onload = () => {
      setImgReady(true);
      if (!shownRef.current && isTauri()) {
        shownRef.current = true;
        /* P2-14 后 snip 不再持有跨窗 allow-show / allow-set-focus：
           首帧自显统一走只作用于调用者本窗的 self_window_action。 */
        void invoke("self_window_action", { action: "show" }).catch((err) => {
          console.error("[Vela] snip self-show failed", err);
        });
      }
    };
    img.onerror = () => {
      if (isTauri()) {
        void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().close());
      }
    };
    void import("@tauri-apps/api/core").then(({ convertFileSrc }) => {
      const url = convertFileSrc(frame.path);
      img.src = url;
      setFrameSrc(url);
    });
    imgRef.current = img;
  }, [frame]);

  const closeWindow = useCallback(() => {
    if (!isTauri()) return;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().close());
  }, []);

  /* C-5：撤销/重做/清空成对语义现在只存在于会话里（工具栏与键盘走同一条
     路径）——此前工具栏撤销不入重做栈，与 Ctrl+Z 行为不一致。 */

  /* 标注画布重绘（shapes 或进行中图元变化时）。画布 backing store 是**物理
     像素**（= 逻辑 × scale），CSS 尺寸是**布局**像素——两者的比例是 pxScale，
     所以 ctx 用 pxScale 缩放，图元坐标（布局 px）才能落在正确位置。 */
  useEffect(() => {
    const c = canvasRef.current;
    if (!c || !frame) return;
    c.width = Math.max(1, Math.round(frame.phys_w));
    c.height = Math.max(1, Math.round(frame.phys_h));
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.scale(pxScale, pxScale);
    for (const s of shapes) if (s.tool !== "mosaic") drawShape(ctx, s);
    // 马赛克在预览层画格纹（导出时才做真像素化）。
    for (const s of shapes) {
      if (s.tool === "mosaic") {
        ctx.save();
        ctx.globalAlpha = 0.9;
        const step = 10;
        for (let y = s.y; y < s.y + s.h; y += step) {
          for (let x = s.x; x < s.x + s.w; x += step) {
            ctx.fillStyle =
              (Math.floor(x / step) + Math.floor(y / step)) % 2 === 0
                ? "rgba(120,120,120,0.35)"
                : "rgba(60,60,60,0.35)";
            ctx.fillRect(x, y, Math.min(step, s.x + s.w - x), Math.min(step, s.y + s.h - y));
          }
        }
        ctx.restore();
      }
    }
    if (drag.kind === "draw" && drag.shape.tool !== "mosaic") drawShape(ctx, drag.shape);
  }, [shapes, drag, frame, layoutW, layoutH, pxScale]);

  /* 键盘：Esc 逐级退出（文字 → 选区 → 关窗），Ctrl+Z/Y 撤销重做。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      /* FE-2（第八轮审查）：IME 组合期 Esc 是「取消候选」——窗级监听会把
         文字标注编辑连草稿一起清掉。K1：判定统一走 `isComposingEvent`。 */
      if (isComposingEvent(e)) return;
      if (textAt) {
        if (e.key === "Escape") {
          setTextAt(null);
          setTextDraft("");
        }
        return; // 文字编辑期其余按键交给 textarea。
      }
      if (e.key === "Escape") {
        /* 拖拽会话先行终结：否则 Esc 清掉的选区/标注会被后续 pointermove
           按残留的 drag 会话「复活」。setter 稳定，无需进依赖数组。 */
        setDrag({ kind: "none" });
        /* 会话读当前值而非渲染闭包：键盘监听不会因标注数量变化重挂。 */
        if (session.getState().canUndo) session.clear();
        else if (sel) setSel(null);
        else closeWindow();
        return;
      }
      // C-5：Ctrl+Shift+Z 此前先命中撤销分支再命中重做分支（撤销块没排除
      // shift），一减一加净效果为零——重做快捷键实际失效。分支按 shift 互斥。
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        session.undo();
      }
      if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "y" || (e.shiftKey && e.key.toLowerCase() === "z"))) {
        e.preventDefault();
        session.redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [textAt, sel, closeWindow, session]);

  function localPos(e: React.PointerEvent): [number, number] {
    const rect = rootRef.current?.getBoundingClientRect();
    /* clientX 与 gBCR 都是视觉坐标（含 --ui-zoom 缩放），而选区/标注与画布
       布局空间（layoutW/H）对齐——先除回 uiZoom 再参与一切几何运算。 */
    const z = uiZoom();
    return [(e.clientX - (rect?.left ?? 0)) / z, (e.clientY - (rect?.top ?? 0)) / z];
  }

  function onPointerDown(e: React.PointerEvent) {
    if (busy || textAt) return;
    const [px, py] = localPos(e);
    /* P3-23b（第三轮审查修复）：capture 改打 root——"new" 分支随后的
       setSel(null) 会卸载起拖目标（选区外的 dim 遮罩 div 之一），capture
       随目标卸载静默丢失，指针移出 overlay 后 pointerup 不再送达、drag
       会话残留；root 全程存活且挂着整套 pointer 处理器，capture 打它才能
       覆盖整段拖拽。 */
    rootRef.current?.setPointerCapture?.(e.pointerId);
    if (tool !== "select") {
      // 标注工具：画笔/形状/马赛克起笔；文字进入草稿态。
      if (tool === "text") {
        setTextAt([px, py]);
        setTextDraft("");
        return;
      }
      if (tool === "mosaic") {
        setDrag({ kind: "draw", shape: { tool: "mosaic", x: px, y: py, w: 0, h: 0 } });
        return;
      }
      if (tool === "pen" || tool === "highlighter") {
        setDrag({ kind: "draw", shape: { tool, color, size: PEN_SIZE, points: [[px, py]] } });
        return;
      }
      setDrag({ kind: "draw", shape: { tool, color, size: PEN_SIZE, x0: px, y0: py, x1: px, y1: py } });
      return;
    }
    // 选择工具：角点缩放 → 选区内移动 → 空白处重新框选。
    if (sel) {
      const corner = hitTestCorner(sel, px, py);
      if (corner) {
        setDrag({ kind: "resize", corner });
        return;
      }
      if (rectContains(sel, px, py)) {
        setDrag({ kind: "move", startX: px, startY: py, orig: sel });
        return;
      }
    }
    setDrag({ kind: "new", x0: px, y0: py });
    setSel(null);
  }

  function onPointerMove(e: React.PointerEvent) {
    if (drag.kind === "none") return;
    const [px, py] = localPos(e);
    if (drag.kind === "new") {
      setSel(normalizeRect(drag.x0, drag.y0, px, py));
    } else if (drag.kind === "move" && sel) {
      setSel(moveRect(drag.orig, px - drag.startX, py - drag.startY, layoutW, layoutH));
    } else if (drag.kind === "resize" && sel) {
      setSel(resizeRect(sel, drag.corner, px, py, layoutW, layoutH));
    } else if (drag.kind === "draw") {
      const s = drag.shape;
      if (s.tool === "pen" || s.tool === "highlighter") {
        setDrag({ kind: "draw", shape: { ...s, points: [...s.points, [px, py]] } });
      } else if (s.tool === "mosaic") {
        setDrag({ kind: "draw", shape: { ...s, w: px - s.x, h: py - s.y } });
      } else if (s.tool === "arrow" || s.tool === "rect" || s.tool === "ellipse") {
        setDrag({ kind: "draw", shape: { ...s, x1: px, y1: py } });
      }
    }
  }

  function onPointerUp() {
    if (drag.kind === "new" && sel && (sel.w < MIN_SELECTION || sel.h < MIN_SELECTION)) {
      setSel(null); // 误触点击不成选区。
    }
    if (drag.kind === "draw") {
      const s = drag.shape;
      let commit = true;
      if ((s.tool === "pen" || s.tool === "highlighter") && s.points.length < 2) commit = s.points.length === 1;
      if (
        (s.tool === "arrow" || s.tool === "rect" || s.tool === "ellipse") &&
        Math.abs(s.x1 - s.x0) < 2 &&
        Math.abs(s.y1 - s.y0) < 2
      )
        commit = false;
      if (s.tool === "mosaic" && (Math.abs(s.w) < MOSAIC_MIN || Math.abs(s.h) < MOSAIC_MIN)) commit = false;
      if (commit) {
        const norm: Shape =
          s.tool === "mosaic"
            ? {
                tool: "mosaic",
                x: Math.min(s.x, s.x + s.w),
                y: Math.min(s.y, s.y + s.h),
                w: Math.abs(s.w),
                h: Math.abs(s.h)
              }
            : s;
        session.pushStroke(norm);
      }
    }
    setDrag({ kind: "none" });
  }

  function commitText() {
    if (textAt && textDraft.trim()) {
      session.pushStroke({
        tool: "text",
        color,
        size: TEXT_SIZE,
        x: textAt[0],
        y: textAt[1],
        text: textDraft.replace(/\s+$/, "")
      });
    }
    setTextAt(null);
    setTextDraft("");
  }

  function compose(): string | null {
    if (!imgRef.current || !frame || !sel) return null;
    /* 选区/标注都是布局 px；composeSnip 按传入的 pxScale 换回物理像素，
       全屏兜底矩形也必须用同一坐标域（layoutW/H）。 */
    const full: Rect = { x: 0, y: 0, w: layoutW, h: layoutH };
    return composeSnip(imgRef.current, frame.phys_w, frame.phys_h, shapes, sel.w > 0 ? sel : full, pxScale);
  }

  /* 三出口的副作用（IPC / 事件）留在视图，编排（合成 → 置忙 → 成功关窗 /
     取消留窗 / 失败提示）在会话里：会话因此不 import IPC，可用假出口单测。
     每次渲染重建这个对象无害——它只在点击时读取，闭包必然是最新的。 */
  const exitPorts: SnipExitPorts = {
    compose,
    exits: {
      copy: async (dataUrl) => {
        await invoke("copy_image_to_clipboard", { dataUrl });
        return "done";
      },
      save: async (dataUrl) => {
        /* F8-05：路径选择与一次性授权都在 Rust 侧完成（原生另存为对话框），
           前端不再把任意路径直接交给 write_snip_png。 */
        const path = await invoke<string | null>("snip_choose_save_path");
        if (!path) return "cancelled"; // 用户取消：留在覆盖窗。
        await invoke("write_snip_png", { dataUrl, path });
        return "done";
      },
      pin: async (dataUrl) => {
        const r = await invoke<SnipPinResult>("pin_snip_image", { dataUrl });
        if (isTauri()) {
          const { emit } = await import("@tauri-apps/api/event");
          await emit("snip:pin", { path: r.path, w: r.w, h: r.h });
        }
        return "done";
      }
    },
    /* C-1：失败提示必须可见——只默默恢复按钮的话，选区还在、用户却不知道
       为什么没复制/没保存/没钉上。报错后留在覆盖窗，可换出口重试。 */
    notifyFailure: (exit, message) =>
      pushAppToast(
        exit === "copy" ? tr("复制失败") : exit === "save" ? tr("保存失败") : tr("钉图失败"),
        message,
        "error"
      ),
    onDone: closeWindow
  };

  function selectFull() {
    setSel(clampRect({ x: 0, y: 0, w: layoutW, h: layoutH }, layoutW, layoutH));
  }

  if (!frame) {
    return <div className="snip-root snip-loading" ref={rootRef} />;
  }

  const dim = sel
    ? [
        { left: 0, top: 0, width: layoutW, height: Math.max(0, sel.y) },
        { left: 0, top: sel.y + sel.h, width: layoutW, height: Math.max(0, layoutH - sel.y - sel.h) },
        { left: 0, top: sel.y, width: Math.max(0, sel.x), height: sel.h },
        { left: sel.x + sel.w, top: sel.y, width: Math.max(0, layoutW - sel.x - sel.w), height: sel.h }
      ]
    : [{ left: 0, top: 0, width: layoutW, height: layoutH }];

  const toolbarTop = sel ? (sel.y + sel.h + 64 > layoutH ? Math.max(8, sel.y - 52) : sel.y + sel.h + 12) : 12;

  const toolDefs: { id: Tool; icon: typeof PenLine; label: string }[] = [
    { id: "select", icon: Crop, label: tr("选择 / 移动选区") },
    { id: "pen", icon: PenLine, label: tr("画笔") },
    { id: "highlighter", icon: Highlighter, label: tr("荧光笔") },
    { id: "arrow", icon: ArrowUpRight, label: tr("箭头") },
    { id: "rect", icon: Square, label: tr("矩形") },
    { id: "ellipse", icon: Circle, label: tr("椭圆") },
    { id: "text", icon: Type, label: tr("文字") },
    { id: "mosaic", icon: Minus, label: tr("马赛克") }
  ];

  return (
    <div
      className="snip-root"
      ref={rootRef}
      /* FF-01：不写内联宽高——`.snip-root` 已是 `position:fixed; inset:0`，
         尺寸就是布局视口（= 逻辑 / uiZoom），写进去只会被 zoom 再放大一次。 */
      style={{ cursor: "crosshair" }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      /* N-19(P3)：系统手势接管/触屏取消时终结拖拽会话——drag 残留会让后续
         pointermove 继续按旧会话改选区/画笔。 */
      onPointerCancel={() => setDrag({ kind: "none" })}
      onContextMenu={(e) => {
        e.preventDefault();
        closeWindow();
      }}
    >
      <img
        className="snip-frame"
        src={frameSrc}
        alt=""
        draggable={false}
        style={{ width: layoutW, height: layoutH, opacity: imgReady ? 1 : 0 }}
      />
      <canvas ref={canvasRef} className="snip-annot" style={{ width: layoutW, height: layoutH }} />
      {dim.map((d, i) => (
        <div key={i} className="snip-dim" style={d} />
      ))}
      {sel && (
        <>
          <div className="snip-sel" style={{ left: sel.x, top: sel.y, width: sel.w, height: sel.h }} />
          {(["nw", "ne", "sw", "se"] as Corner[]).map((c) => (
            <span key={c} className={`snip-handle snip-handle-${c}`} style={handlePos(sel, c)} />
          ))}
          <span className="snip-size" style={{ left: sel.x, top: Math.max(0, sel.y - 22) }}>
            {Math.round(sel.w * pxScale)} × {Math.round(sel.h * pxScale)}
          </span>
        </>
      )}
      {textAt && (
        <textarea
          className="snip-text-input"
          style={{ left: textAt[0], top: textAt[1], color }}
          value={textDraft}
          autoFocus
          onChange={(e) => setTextDraft(e.target.value)}
          onKeyDown={(e) => {
            /* K1：组合期回车是输入法「选字」，不是提交（此前是 lint:ime
               ALLOWLIST 登记的存量缺口，现按共享契约补齐：既不提交也不
               preventDefault，把这次回车留给候选窗）。 */
            if (e.key === "Enter" && !e.shiftKey && !isComposingEvent(e)) {
              e.preventDefault();
              commitText();
            }
          }}
          onBlur={commitText}
          placeholder={tr("输入文字，Enter 确认")}
        />
      )}
      {sel && (
        <div
          className="snip-toolbar"
          style={{ left: Math.min(Math.max(8, sel.x), Math.max(8, layoutW - 460)), top: toolbarTop }}
        >
          <div className="snip-tools">
            {toolDefs.map(({ id, icon: Icon, label }) => (
              <button
                key={id}
                className={`snip-tool${tool === id ? " is-active" : ""}`}
                title={label}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => session.setTool(id)}
              >
                <Icon size={14} />
              </button>
            ))}
          </div>
          <div className="snip-colors">
            {tool !== "select" && tool !== "mosaic"
              ? COLORS.map((c) => (
                  <button
                    key={c}
                    className={`snip-color${color === c ? " is-active" : ""}`}
                    style={{ background: c }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => session.setColor(c)}
                  />
                ))
              : null}
          </div>
          <div className="snip-tools">
            <button
              className="snip-tool"
              title={tr("撤销")}
              disabled={!snap.canUndo}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => session.undo()}
            >
              <Undo2 size={14} />
            </button>
            <button
              className="snip-tool"
              title={tr("重做")}
              disabled={!snap.canRedo}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => session.redo()}
            >
              <Redo2 size={14} />
            </button>
            <button
              className="snip-tool"
              title={tr("清空标注")}
              disabled={!snap.canUndo}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => session.clear()}
            >
              <Eraser size={14} />
            </button>
            <button
              className="snip-tool"
              title={tr("全屏选区")}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={selectFull}
            >
              <Maximize2 size={14} />
            </button>
          </div>
          <div className="snip-outs">
            <button
              className="snip-out"
              disabled={busy}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => void session.export("copy", exitPorts)}
            >
              <Copy size={13} />
              {tr("复制")}
            </button>
            <button
              className="snip-out"
              disabled={busy}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => void session.export("save", exitPorts)}
            >
              <Save size={13} />
              {tr("保存")}
            </button>
            <button
              className="snip-out is-primary"
              disabled={busy}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => void session.export("pin", exitPorts)}
            >
              <Pin size={13} />
              {tr("钉到桌面")}
            </button>
          </div>
        </div>
      )}
      {!sel && <div className="snip-tip">{tr("拖拽框选截图区域 · Esc 退出 · 右键取消")}</div>}
    </div>
  );
}

function handlePos(sel: Rect, c: Corner): { left: number; top: number } {
  const size = 10;
  const cx = c.includes("w") ? sel.x : sel.x + sel.w;
  const cy = c.includes("n") ? sel.y : sel.y + sel.h;
  return { left: cx - size / 2, top: cy - size / 2 };
}
