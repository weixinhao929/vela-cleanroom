/**
 * F7（组合根瘦身）：presence 域全局 handler——空闲淡化 / 空闲降玻璃 /
 * 空闲装饰降级（G-9）。
 *
 * 快照监听与字段解析在 lib/presence-facts（单监听）；本文件只消费派生事实
 * （idleFor / covered），各自保留业务阈值与根属性策略。
 */
import { useEffect } from "react";
import { isTauri } from "../../lib/tauri";
import { useSettingsStore, reapplyTheme } from "../../store/settings-store";
import { setIdleDecor, isIdleDecor } from "../../lib/idle-decor";
import { subscribePresence } from "../../lib/presence-facts";
import { rewriteFxOff, setAmbientMotionOff } from "../../lib/root-fx";

export type { PresenceSnapshot } from "../../lib/presence-facts";

/** A2 空闲淡化阈值：presence Idle 达到该秒数且开启「空闲时淡化卡片」时给
 *  根元素挂 .idle-dim（CSS 统一降卡片透明度）。任何键鼠输入都会让 presence
 *  翻回 active（1s 轮询），类随之摘除——淡化只发生在真正无人操作时。 */
const IDLE_DIM_SECS = 60;

/**
 * A2 空闲淡化（空闲淡化规格）：根类翻转而非逐卡订阅——idle
 * 翻转只改一个 class，N 张 memo 卡片零重渲。挂载在每个 widget 窗口
 * （各屏各自淡化自己的卡片）；设置关闭（含运行中关闭）立即摘类恢复。
 * Idle 稳态每 30s 补发一次快照，挂载时已处于空闲也能在下一拍追上。
 */
export function GlobalIdleDim() {
  const enabled = useSettingsStore((s) => s.extra.idleDim);
  useEffect(() => {
    const apply = (dim: boolean) => document.documentElement.classList.toggle("idle-dim", dim);
    if (!isTauri() || !enabled) {
      apply(false);
      return;
    }
    const un = subscribePresence((facts) => apply(facts.idleFor(IDLE_DIM_SECS)));
    return () => {
      un();
      apply(false);
    };
  }, [enabled]);
  return null;
}

/**
 * P2 空闲降玻璃 / 被遮挡降玻璃（P-占用②）：presence Idle 达到阈值且开启
 * 「空闲时降级玻璃」，或快照 covered=true（前台全屏 / 单屏最大化把桌面层
 * 完全盖住——WebView2 不感知遮挡，玻璃模糊仍会全速合成烧 GPU）时挂
 * `data-no-glass="1"`（theme-engine 的全局总闸：一次性关掉全部 56 处
 * backdrop-filter，卡片切纯色半透明底）。桌面层常驻显示，人不在/看不见时
 * GPU 不再为毛玻璃保留合成纹理；恢复 active 由主题引擎重放归位。
 * 「减少特效」常开时总闸本就是 1，本组件跳过（避免无意义的属性翻转）。
 * Idle 稳态每 30s 补发一次快照：空闲期间主题引擎若重放了外观（改主题/
 * 外观设置），下一拍会把降级重新挂上。covered 由 Rust 侧 3s 去抖后翻转，
 * Alt-Tab 的秒级抖动不会来回打闸。
 */
export function GlobalIdleGlass() {
  const enabled = useSettingsStore((s) => s.extra.idleGlassOff);
  const reduceEffects = useSettingsStore((s) => s.general.reduceEffects);
  useEffect(() => {
    if (!isTauri() || !enabled || reduceEffects) return;
    let off = false;
    const un = subscribePresence((facts) => {
      const next = facts.idleFor(IDLE_DIM_SECS) || facts.covered;
      if (next && !off) document.documentElement.setAttribute("data-no-glass", "1");
      else if (!next && off) reapplyTheme();
      off = next;
    });
    return () => {
      un();
      // 卸载（开关关闭）恢复生效外观，不把降级泄漏成永久状态。
      if (off) reapplyTheme();
    };
  }, [enabled, reduceEffects]);
  return null;
}

/**
 * G-9 空闲装饰降级 / P-占用② 被遮挡降级：presence Idle ≥30s 或快照
 * covered=true（前台全屏 / 单屏最大化，桌面层被完全盖住）时两路降载——
 *  ① data-fx-off 追加 ambientMotion token：项目已把纯装饰动画族（封面
 *    呼吸/旋转、天气光晕、倒计时脉冲、习惯火苗、发声点、画廊漂移、岛内
 *    跑马）标注在该特效闸下，追加 token 即整族暂停，零新增 CSS 规则；
 *    功能性警示（课表冲突环等）不受闸，照常运转。
 *  ② setIdleDecor(true)：时钟组件（lib/idle-decor）降为 30s 档并收起
 *    秒位，秒级翻牌重渲停止。
 * 不设开关：无可见状态残留（任何输入 / 退出遮挡立即恢复），纯性能收益。
 * ambientMotion 由 lib/root-fx 作为「临时 token」合并写入——主题引擎重放
 * 外观只改基线，不再抹掉空闲闸，无需等 30s 补发自愈。
 */
const IDLE_DECOR_SECS = 30;

export function GlobalIdleDecor() {
  /* 兜底：仍有外部代码直接重写 data-fx-off（不经过 root-fx）时，设置变化
     立即把临时闸补回，而不是等下一次 presence 快照。 */
  const fxToggles = useSettingsStore((s) => s.extra.fxToggles);
  const lowPowerMotion = useSettingsStore((s) => s.extra.lowPowerMotion);
  useEffect(() => {
    if (isIdleDecor()) rewriteFxOff();
  }, [fxToggles, lowPowerMotion]);
  useEffect(() => {
    if (!isTauri()) return;
    let idle = false;
    const un = subscribePresence((facts) => {
      const next = facts.idleFor(IDLE_DECOR_SECS) || facts.covered;
      if (next === idle) return;
      idle = next;
      setIdleDecor(idle);
      setAmbientMotionOff(idle);
      if (!idle) reapplyTheme();
    });
    return () => {
      un();
      if (idle) {
        setIdleDecor(false);
        setAmbientMotionOff(false);
        reapplyTheme();
      }
    };
  }, []);
  return null;
}
