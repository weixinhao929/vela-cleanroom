/**
 * 应用 Dock 栏的单个图标。
 *
 * 纯展示 + 事件上抛：启动 / 右键 / 键盘都由 AppDockShell 统一处理，
 * 这里不碰 store，也不自己取图标（图标由 shell 批量拉取后传入，便于共享缓存）。
 *
 * 三件只属于单个图标的事就地处理，免得 shell 为每个图标各维护一份 state：
 *  1. 启动反馈（`is-launching` 压弹 240ms）；
 *  2. 倒影（`reflect` 打开且有真实图标时，镜像一条底部带）；
 *  3. 悬停标题（上抛 `onHover`，气泡由栏体统一画，避免被图标缩放带着一起放大）。
 */
import { memo, useEffect, useRef, useState } from "react";
import { AppWindow, FolderOpen, Link2, FileText } from "lucide-react";

import { useT } from "../../i18n-lite";
import { type AppDockItem as AppDockItemModel, toIconSrc } from "./appdock-model";

type Props = {
  item: AppDockItemModel;
  /** 本图标在栏内的下标（排序 / 键盘导航都要回传，不靠闭包捕获）。 */
  index: number;
  size: number;
  /** data URL；缺失时按类型回退线性图标。 */
  icon: string | null;
  /** 图标还在提取中（区分「未返回」与「已失败」：前者出骨架，后者出线性图标）。 */
  loading: boolean;
  running: boolean;
  /** 倒影开关（设置项 `reflect`）。 */
  reflect: boolean;
  /** 正在被拖动排序（视觉淡化，表示“这一项正跟着指针”）。 */
  dragging: boolean;
  tileRef: (el: HTMLElement | null) => void;
  /* ↓ 四个回调都是**稳定引用**（父级 useCallback），配合下方的 memo：
     tip / hovered / dropHint 等父级状态变化不该让 20+ 个图标全量重渲。 */
  /** 上报启动；返回 false = 这次点击被栏体吞掉（排序松手后的误触），不播压弹。 */
  onLaunch: (item: AppDockItemModel) => boolean;
  /** 按下上抛：栏体据此判定是否进入「拖动排序」（超过阀值才真正开始）。 */
  onDragStart: (e: React.PointerEvent<HTMLButtonElement>, index: number) => void;
  onMenu: (e: React.MouseEvent, item: AppDockItemModel, index: number) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>, item: AppDockItemModel, index: number) => void;
  /** 悬停/聚焦时上报标题与图标中心（相对 `.appdock-tiles` 的 x）。 */
  onHover: (label: string, centerX: number) => void;
};

/** 启动压弹的时长：与 effects 层的 rb-appdock-launch 保持一致（--dur-fx = 0.2s）。 */
const LAUNCH_FX_MS = 200;

function FallbackIcon({ kind, size }: { kind: AppDockItemModel["kind"]; size: number }) {
  const px = Math.round(size * 0.52);
  if (kind === "url") return <Link2 size={px} aria-hidden="true" />;
  if (kind === "folder") return <FolderOpen size={px} aria-hidden="true" />;
  if (kind === "file") return <FileText size={px} aria-hidden="true" />;
  return <AppWindow size={px} aria-hidden="true" />;
}

export const AppDockItem = memo(function AppDockItem({
  item,
  index,
  size,
  icon,
  loading,
  running,
  reflect,
  dragging,
  tileRef,
  onLaunch,
  onDragStart,
  onMenu,
  onKeyDown,
  onHover
}: Props) {
  const t = useT();
  const [launching, setLaunching] = useState(false);
  /** 图片解码失败（坏 base64 / 空图）→ 退回线性图标，不留破图。 */
  const [broken, setBroken] = useState(false);
  const timer = useRef(0);

  useEffect(() => {
    setBroken(false);
  }, [icon]);

  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    []
  );

  /* 再规范化一次（幂等）：即使调用方将来传了裸 base64，也不会变成相对路径请求。 */
  const src = icon ? toIconSrc(icon) : null;
  const showImage = !!src && !broken;

  const hover = (el: HTMLElement) => {
    onHover(item.label, el.offsetLeft + el.offsetWidth / 2);
  };

  const handleClick = () => {
    /* F5-10：排序松手后紧跟的那次 click 由栏体吞掉（`suppressClickUntil`），
       但此前这里**无条件**播 240ms「启动压弹」——应用没启动，图标却弹了一下，
       看起来像「点了但有东西失败了」。栏体回传 false = 本次没有真正启动，
       不播反馈。 */
    if (!onLaunch(item)) return;
    setLaunching(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      setLaunching(false);
    }, LAUNCH_FX_MS);
  };

  return (
    <button
      ref={tileRef}
      type="button"
      className={`appdock-tile${launching ? " is-launching" : ""}${dragging ? " is-dragging" : ""}`}
      style={{ "--appdock-icon": `${size}px` } as React.CSSProperties}
      aria-label={running ? t("{name}（运行中）", { name: item.label }) : item.label}
      onClick={handleClick}
      onPointerDown={(e) => onDragStart(e, index)}
      onContextMenu={(e) => onMenu(e, item, index)}
      onKeyDown={(e) => onKeyDown(e, item, index)}
      onPointerEnter={(e) => hover(e.currentTarget)}
      onFocus={(e) => hover(e.currentTarget)}
      data-interactive
    >
      <span className="appdock-tile-icon" aria-hidden="true">
        {loading && !showImage ? (
          /* 首次提取中的占位：否则冷启动会先闪一排线性图标再跳成真图标 */
          <span className="appdock-tile-skeleton" />
        ) : showImage ? (
          <img src={src ?? ""} alt="" draggable={false} onError={() => setBroken(true)} />
        ) : (
          <FallbackIcon kind={item.kind} size={size} />
        )}
      </span>
      {reflect && showImage && (
        /* 倒影只镜像图标底部一条，素材复用同一个 data URL（浏览器不会再解一遍）。
           不用 -webkit-box-reflect：它不受栏体下沿约束，会盖到任务栏上。 */
        <span className="appdock-tile-reflect" aria-hidden="true">
          <img src={src ?? ""} alt="" draggable={false} />
        </span>
      )}
      {running && <span className="appdock-running-dot" aria-hidden="true" />}
    </button>
  );
});
