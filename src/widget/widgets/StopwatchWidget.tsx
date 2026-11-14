/**/
import { useEffect, useRef, useState } from "react";
import { Flag, Pause, Play, RotateCcw, TimerReset } from "lucide-react";
import { persistMirrored } from "../../lib/local-backup";
import { stopwatchStateKey } from "../../lib/storage-keys";
import { loadStopwatchState, type StopwatchPersistedState } from "../../lib/timer-state";
import { useDelayedUnmount } from "../../lib/anim";
import { animDurations } from "../../lib/durations";
import { useT } from "../../i18n-lite";
import { useVisibleRafLoop } from "../../lib/use-visible-raf";
import { useWidgetConfigValues } from "../widget-config";

const EMPTY_STOPWATCH: StopwatchPersistedState = { running: false, startAt: 0, accumulated: 0, laps: [] };

/** 毫秒 → 秒表文本：h:mm:ss.cc / mm:ss.cc（showCentis=false 时无百分秒）。 */
export function fmtStopwatch(ms: number, showCentis = true): string {
  const total = Math.max(0, ms);
  const s = Math.floor(total / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const cs = Math.floor((total % 1000) / 10);
  const body =
    h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
      : `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return showCentis ? `${body}.${String(cs).padStart(2, "0")}` : body;
}

/** 计次行：从新到旧，含与上一次的差值。base = 超限淘汰后首条的基线累计值，
 *  offset = 已丢弃计次数——编号/差值不因截断重排（P2）。 */
export function lapRows(
  laps: readonly number[],
  base = 0,
  offset = 0
): { index: number; delta: number; cumulative: number }[] {
  const out: { index: number; delta: number; cumulative: number }[] = [];
  for (let i = laps.length - 1; i >= 0; i--) {
    out.push({ index: offset + i + 1, delta: laps[i] - (i > 0 ? laps[i - 1] : base), cumulative: laps[i] });
  }
  return out;
}

export function StopwatchWidget({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const { config, update } = useWidgetConfigValues(instanceId, "stopwatch");
  const showCentis = config.showCentis;
  const lapLimit = config.lapLimit;

  const [restored] = useState(() => loadStopwatchState(instanceId) ?? EMPTY_STOPWATCH);
  const [running, setRunning] = useState(restored.running);
  const [accumulated, setAccumulated] = useState(restored.accumulated);
  const [laps, setLaps] = useState<number[]>(restored.laps);
  const [lapBase, setLapBase] = useState(restored.lapBase ?? 0);
  const [lapOffset, setLapOffset] = useState(restored.lapOffset ?? 0);
  /* 二.1 渲染分层（对齐 ClockWidget 内置秒表）：百分秒 30fps 直写 DOM
     （csRef.textContent，不进 React），整卡重渲只在秒翻转时发生（1Hz）——
     旧版 forceTick 每帧 setState，以 60fps 重渲含计次列表/按钮的整棵子树。 */
  const [, tickSecond] = useState(0);

  const startRef = useRef(restored.startAt);
  const accumulatedRef = useRef(accumulated);
  accumulatedRef.current = accumulated;
  const lapsRef = useRef(laps);
  lapsRef.current = laps;
  /* 运行中当前累计毫秒：rAF 每帧直写；暂停/重置时同步写一次。 */
  const elapsedRef = useRef(
    restored.running && restored.startAt > 0
      ? restored.accumulated + (Date.now() - restored.startAt)
      : restored.accumulated
  );
  const lastSecRef = useRef(-1);
  const csRef = useRef<HTMLSpanElement>(null);

  const stateRef = useRef({ running, startAt: startRef, accumulated, laps, lapBase, lapOffset });
  stateRef.current = { running, startAt: startRef, accumulated, laps, lapBase, lapOffset };
  const lastWriteRef = useRef(0);

  const paintCs = () => {
    if (csRef.current) {
      csRef.current.textContent = String(Math.floor((elapsedRef.current % 1000) / 10)).padStart(2, "0");
    }
  };

  /** 节流落盘：状态切换立即写，运行中最多 3s 一次（与倒计时同规格）。 */
  const persist = (force = true) => {
    const now = Date.now();
    if (!force && now - lastWriteRef.current < 3000) return;
    lastWriteRef.current = now;
    const s = stateRef.current;
    persistMirrored(
      stopwatchStateKey(instanceId),
      JSON.stringify({
        running: s.running,
        startAt: s.startAt.current,
        accumulated: s.accumulated,
        laps: s.laps,
        lapBase: s.lapBase,
        lapOffset: s.lapOffset
      })
    );
  };

  /* rAF 而非 setInterval：节奏与刷新率一致，窗口被遮挡时浏览器自动暂停
     rAF（显示冻结、恢复后按墙钟追平，不丢时）。百分秒 30fps 已限速。
     F4-02：rAF 在「层被隐藏 / 画布被前台全屏完全遮挡」（layerHidden /
     presence covered，WebView2 不反映到 document.hidden）时并不停——原先
     仍 30fps 写 textContent + 1Hz setState + 每 3s localStorage 写。现在
     进门即**停排帧**，恢复可见重新入列；elapsed 每帧按墙钟现算，暂停期间
     不丢时。壳（入列 / 停排 / 恢复 / 取消）统一走 useVisibleRafLoop。 */
  const CS_INTERVAL_MS = 33;
  /* 节流基准必须跨渲染存活：局部量会随组件重渲（含 onFrame 换引用）归零，
     退化成每帧都写 textContent。 */
  const lastPaintRef = useRef(0);
  /* raf: ok 计时数据（厘秒走字）非装饰动画，遮挡时不再排帧 */
  useVisibleRafLoop(running, (now) => {
    elapsedRef.current = accumulatedRef.current + (Date.now() - startRef.current);
    if (now - lastPaintRef.current >= CS_INTERVAL_MS) {
      lastPaintRef.current = now;
      paintCs();
    }
    const total = Math.floor(elapsedRef.current / 1000);
    if (total !== lastSecRef.current) {
      lastSecRef.current = total;
      tickSecond((v) => v + 1);
    }
    persist(false);
  });

  useEffect(() => {
    persist();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 状态翻转/圈数变化时落盘；persist 读 stateRef，无渲染依赖
  }, [running, laps.length]);

  /* 每次渲染后同步一次百分秒文本：暂停 / 重置 / 显隐配置切换时 rAF 不在跑。 */
  useEffect(() => {
    paintCs();
  });

  const elapsed = elapsedRef.current;

  function toggle() {
    if (running) {
      const nowElapsed = accumulated + (Date.now() - startRef.current);
      elapsedRef.current = nowElapsed;
      setAccumulated(nowElapsed);
      setRunning(false);
      startRef.current = 0;
    } else {
      startRef.current = Date.now();
      lastSecRef.current = -1;
      setRunning(true);
    }
  }

  function lap() {
    /* 计次取点击时刻的精确值（与 toggle 暂停同源），不用 rAF 上一帧的 ref——
       逐帧 ref 与真实墙钟最多差一帧，计次差值会带 ±一帧误差。 */
    const nowElapsed = running ? accumulatedRef.current + (Date.now() - startRef.current) : accumulatedRef.current;
    if (nowElapsed <= 0) return;
    const prev = lapsRef.current;
    const next = [...prev, nowElapsed];
    if (next.length > lapLimit) {
      // P2：超限丢最旧时，把被丢计次的累计值存为 lapBase（新首条差值基线）、
      // 递增 lapOffset（全局编号偏移）——此前截断后剩余行的序号与差值整体
      // 错一档（lap2 被标成「第 1 次」且差值显示成累计值）。
      setLapBase(next[next.length - lapLimit - 1] ?? 0);
      setLapOffset((o) => o + (next.length - lapLimit));
      setLaps(next.slice(next.length - lapLimit));
    } else {
      setLaps(next);
    }
  }

  function reset() {
    setRunning(false);
    startRef.current = 0;
    elapsedRef.current = 0;
    lastSecRef.current = -1;
    setAccumulated(0);
    setLaps([]);
    setLapBase(0);
    setLapOffset(0);
    /* P2-30：暂停态重置时 running / laps.length 都不变，落盘 effect 不会重跑，
       组件也无卸载落盘 → 重启后旧读数复活，看起来像重置无效。这里显式落盘，
       并把重置后的状态同步写进 stateRef（persist 读的是渲染期快照，否则写回
       的还是重置前的值）。 */
    stateRef.current = { running: false, startAt: startRef, accumulated: 0, laps: [], lapBase: 0, lapOffset: 0 };
    persist();
  }

  /* 计次列表：新增行走 .sw-lap 进场动画；清空时容器播 .is-closing 淡出再卸载
     （useDelayedUnmount + 最后一份行快照，key 不变不重挂、行动画不重播）。
     Q-13（第四轮审查修复）：退场等待时长与 .sw-laps.is-closing 的
     --dur-fx-fast 对齐（此前用 fxMs 多挂 50ms 空档）。 */
  const rows = lapRows(laps, lapBase, lapOffset);
  const lapsVisible = useDelayedUnmount(laps.length > 0, Math.round(animDurations().fxFastMs));
  const lastRows = useRef(rows);
  if (rows.length > 0) lastRows.current = rows;
  const shownRows = rows.length > 0 ? rows : lastRows.current;

  return (
    <div className="sw">
      <div className={`sw-display${running ? " is-running" : ""}`} data-interactive>
        {fmtStopwatch(elapsed, false)}
        {showCentis && (
          <>
            .<span ref={csRef}>{String(Math.floor((elapsed % 1000) / 10)).padStart(2, "0")}</span>
          </>
        )}
      </div>
      <div className="sw-actions">
        <button className="sw-btn is-primary" onClick={toggle} data-interactive>
          {running ? <Pause size={13} /> : <Play size={13} />}
          {running ? tr("暂停") : accumulated > 0 ? tr("继续") : tr("开始")}
        </button>
        <button
          className="sw-btn"
          onClick={lap}
          disabled={!running && accumulated <= 0}
          title={tr("记录一次计次")}
          data-interactive
        >
          <Flag size={13} />
          {tr("计次")}
        </button>
        <button className="sw-btn" onClick={reset} disabled={elapsed <= 0 && laps.length === 0} data-interactive>
          <RotateCcw size={13} />
          {tr("重置")}
        </button>
      </div>
      {lapsVisible && shownRows.length > 0 ? (
        <div className={`sw-laps${rows.length === 0 ? " is-closing" : ""}`} data-interactive>
          {shownRows.map((r) => (
            <div key={r.index} className="sw-lap">
              <span className="sw-lap-idx">{tr("第 {n} 次", { n: r.index })}</span>
              <span className="sw-lap-delta">+{fmtStopwatch(r.delta, true)}</span>
              <span className="sw-lap-total">{fmtStopwatch(r.cumulative, true)}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="sw-empty">
          <TimerReset size={16} />
          {tr("无计次记录")}
        </div>
      )}
      <label className="sw-cfg-hint" data-interactive>
        <input type="checkbox" checked={showCentis} onChange={(e) => update({ showCentis: e.target.checked })} />
        {tr("显示百分秒")}
      </label>
    </div>
  );
}
