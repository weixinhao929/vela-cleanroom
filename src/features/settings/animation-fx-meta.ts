/**
 * 动效页 14 类增强特效的元数据（单一事实源）。
 *
 * 设置页的行（rowId / 标题 / 说明）与设置搜索索引都从这里派生；此前两处
 * 各写一遍，新增特效要同时改 AnimationPage 与 settings-search。这里只放
 * 纯数据，不 import React / 组件，避免搜索索引把整页依赖拖进主 bundle。
 */
import type { FxEffectId } from "../../store/settings-store";

type AnimationFxMeta = {
  id: FxEffectId;
  /** 搜索与深链接的稳定身份（`animation.fx.<id>`）。 */
  rowId: string;
  title: string;
  desc: string;
  /** 搜索关键词（中文与英文别名）。 */
  keywords: string[];
};

export const FX_META: AnimationFxMeta[] = [
  {
    id: "starBorder",
    rowId: "animation.fx.star-border",
    title: "流光边框",
    desc: "侧栏激活项、分段控件与主按钮边缘旋转行进的双色光点",
    keywords: ["star border", "流光", "边框"]
  },
  {
    id: "shinyText",
    rowId: "animation.fx.shiny-text",
    title: "标题扫光",
    desc: "标题栏文字周期性高光扫过",
    keywords: ["shiny", "扫光", "标题"]
  },
  {
    id: "textFx",
    rowId: "animation.fx.text-fx",
    title: "文字动效",
    desc: "逐字入场、乱码解密与数值滚动",
    keywords: ["text", "逐字", "乱码", "解密", "滚动"]
  },
  {
    id: "listStagger",
    rowId: "animation.fx.list-stagger",
    title: "错落入场",
    desc: "设置行与侧栏项依次滑入",
    keywords: ["stagger", "错落", "依次"]
  },
  {
    id: "pointerFollow",
    rowId: "animation.fx.pointer-follow",
    title: "指针跟随",
    desc: "聚光光斑、磁吸平移与磁性按钮",
    keywords: ["pointer", "spotlight", "聚光", "光斑", "磁性", "磁吸", "指针跟随"]
  },
  {
    id: "ambientGlow",
    rowId: "animation.fx.ambient-glow",
    title: "常驻氛围",
    desc: "侧栏光带、液态分隔线与章节下划线光带",
    keywords: ["ambient", "光带", "分隔线", "下划线"]
  },
  {
    id: "ambientMotion",
    rowId: "animation.fx.ambient-motion",
    title: "常驻动效",
    desc: "画廊漂移墙与岛内音乐跑马的循环位移",
    keywords: ["ambient motion", "漂移", "跑马", "画廊"]
  },
  {
    id: "hoverGlow",
    rowId: "animation.fx.hover-glow",
    title: "悬停辉光",
    desc: "按钮光环、卡片扫光与输入聚焦光环",
    keywords: ["hover", "glow", "辉光", "光环"]
  },
  {
    id: "elastic",
    rowId: "animation.fx.elastic",
    title: "弹性反馈",
    desc: "开关弹性、分段弹入、胶囊橡胶拉伸、滑条尾迹与右键菜单入场",
    keywords: ["elastic", "弹性", "橡胶", "尾迹"]
  },
  {
    id: "springCheck",
    rowId: "animation.fx.spring-check",
    title: "弹簧勾选",
    desc: "待办完成的弹性填充、对勾描边画出与删除线滞后划入",
    keywords: ["spring", "check", "勾选", "对勾", "删除线"]
  },
  {
    id: "specular",
    rowId: "animation.fx.specular",
    title: "选中高光框",
    desc: "分段与预设卡片选中态的圆周高光",
    keywords: ["specular", "高亮框", "圆周高光"]
  },
  {
    id: "pixelSwap",
    rowId: "animation.fx.pixel-swap",
    title: "像素涟漪",
    desc: "切换样式预设时荡开的像素格波纹",
    keywords: ["pixel", "涟漪", "波纹"]
  },
  {
    id: "particleText",
    rowId: "animation.fx.particle-text",
    title: "粒子文字",
    desc: "许可证页 Vela 粒子聚合与环形文字",
    keywords: ["particle", "粒子", "vela"]
  },
  {
    id: "cardHover",
    rowId: "animation.fx.card-hover",
    title: "悬浮窗卡片",
    desc: "悬停放大、双色描边与视图切换器呼吸晕",
    keywords: ["card hover", "悬浮", "描边", "呼吸"]
  }
];
