/**
 * 设置搜索索引：把散落在各设置页里的设置项收敛成可检索的平铺列表。
 * 词条全部用中文 key（与 i18n 约定一致），keywords 供模糊匹配。
 *
 * 行级定位走**身份**而不是标题：每条非 pageOnly 词条登记 `rowId`
 * （`<page>.<slug>`），对应设置行的 `data-setting-id` 与它同名；标题只负责
 * 展示与兜底。对齐关系由 `settings-search.titles.test.ts` 静态对账（漏登记 /
 * 重复登记 / 文案脱节都会红）。
 */
import { t } from "../../i18n-lite";
import { ROW_FOLDER_PREVIEW, ROW_THEME_INK } from "./settings-rows";
import { FX_META } from "./animation-fx-meta";

export type SettingsSearchEntry = {
  /** 目标页面 id（Page 为 string：静态页、`view-<id>`、`widget-config-<id>` 等）。 */
  page: string;
  /** 页面分组标题（用于结果分组显示）。 */
  group: string;
  /** 结果标题：页面名或具体设置项名（**展示用**，不参与行定位）。 */
  title: string;
  /** 行身份：目标行 `data-setting-id` 的取值（`<page>.<slug>`），落页后按它
   *  定位并闪行——与标题文案、界面语言都无关；改标题不会让跳转静默失效，
   *  同页同名行也能各指各的。行级词条必须登记；pageOnly 词条不登记。 */
  rowId?: string;
  /** 额外匹配关键词（小写比较）。 */
  keywords?: string[];
  /** 只跳页、不做行级定位（页面里没有同名设置行，例：「编组管理」对应
   *  小组件管理页里的编组徽标/重命名按钮，不是 .tm-setting-title）。
   *  缺省 = 落页后按 rowId 定位；实例页词条里策展的 7 条带 rowId，其余实例行
   *  （没有词条的）仍按标题兜底，落空时给一次可见提示（FSet-02）。 */
  pageOnly?: boolean;
};

/** 静态索引：按页面分块维护，新增设置项时在对应块里补一行即可。 */
const INDEX: SettingsSearchEntry[] = [
  // 常规
  {
    page: "general",
    group: "常规",
    title: "开机启动",
    rowId: "general.autostart",
    keywords: ["autostart", "自启", "boot"]
  },
  {
    page: "general",
    group: "常规",
    title: "显示桌面图标",
    rowId: "general.desktop-icons",
    keywords: ["desktop icons", "图标"]
  },
  {
    page: "general",
    group: "常规",
    title: "游戏时暂停",
    rowId: "general.pause-during-gaming",
    keywords: ["game", "全屏", "暂停"]
  },
  /* P2-37：词条标题必须是页面上真实的**行标题**——「应用显示语言」只是该行
     的 desc，行标题是「语言」；旧词条必然落页后闪行落空、报「未定位到该设置
     行」。标题现在只管展示与兜底，行级定位靠下面的 rowId（general.language
     指到那行裸结构 `<div className="tm-setting-row">`）。 */
  {
    page: "general",
    group: "常规",
    title: "语言",
    rowId: "general.language",
    keywords: ["language", "应用显示语言", "english", "中文"]
  },
  /* P2 索引补全：常规页后加的设置项此前搜不到——含整个「快捷键」分区。 */
  {
    page: "general",
    group: "常规",
    title: "双击桌面切换显示",
    rowId: "general.desktop-double-click",
    keywords: ["double click", "desktop", "双击", "桌面", "显隐"]
  },
  {
    page: "general",
    group: "常规",
    title: "减少特效",
    rowId: "general.reduce-effects",
    keywords: ["reduce effects", "blur", "特效", "毛玻璃", "性能"]
  },
  {
    page: "general",
    group: "常规",
    title: "新手引导",
    rowId: "general.onboarding",
    keywords: ["onboarding", "guide", "引导", "教程", "重看"]
  },
  {
    page: "general",
    group: "常规",
    title: "超级面板",
    rowId: "general.super-panel",
    keywords: ["super panel", "取词", "右键", "长按", "面板"]
  },
  /* F6-01：以下 5 条词条的目标行都是**条件渲染**的（默认配置下不存在）：
     长按时长（superPanel.enabled=false）、自定义配色（preset≠"custom"）、
     网卡（adapters 为空）、网速阈值（statsOn / netSpeedAlert=false）、
     流量阈值（statsOn / netTrafficAlert=false）。落页后行级定位按标题文本
     找不到行 → 2.4s 后必弹一次「未定位到该设置行」，搜索看起来失效。
     SettingsView / settings-jump 不在本轮修复面内（无「行缺失不算失败」的
     通道），所以标 pageOnly：只跳页、不做行级定位。用户要在页面上看到这些
     行本身需要先打开对应开关，跳页后紧邻的开关行可见，入口语义成立。 */
  {
    page: "general",
    group: "常规",
    title: "长按时长",
    keywords: ["duration", "长按", "时长", "延迟"],
    pageOnly: true
  },
  {
    page: "general",
    group: "常规",
    title: "双击修饰键呼出面板",
    rowId: "general.double-tap-summon",
    keywords: ["double tap", "ctrl", "alt", "修饰键", "呼出"]
  },
  {
    page: "general",
    group: "常规",
    title: "热键唤醒黑名单",
    rowId: "general.hotkey-blacklist",
    keywords: ["blacklist", "hotkey", "黑名单", "热键", "排除", "游戏"]
  },
  /* R4-10：全局媒体行为此前只挂在「正在播放」实例配置页——删掉全部媒体
     小组件后搜也搜不到、关也关不掉，补常规页词条。 */
  {
    page: "general",
    group: "常规",
    title: "媒体行为",
    rowId: "general.media-behavior",
    keywords: ["media", "music", "audio", "媒体", "音乐", "播放", "独占"]
  },
  {
    page: "general",
    group: "常规",
    title: "独占播放",
    rowId: "general.media-exclusive",
    keywords: ["exclusive", "pause others", "独占", "自动暂停"]
  },
  {
    page: "general",
    group: "常规",
    title: "专注时暂停音乐",
    rowId: "general.media-focus-pause",
    keywords: ["focus", "pomodoro", "专注", "番茄", "暂停", "音乐"]
  },
  {
    page: "general",
    group: "常规",
    title: "隐藏播放源",
    rowId: "general.media-hidden-sources",
    keywords: ["hide", "block", "blacklist", "隐藏", "黑名单", "播放源", "会话"]
  },
  {
    page: "general",
    group: "常规",
    title: "快捷键",
    rowId: "general.shortcuts",
    keywords: ["shortcut", "hotkey", "keybinding", "快捷键", "键位", "热键", "组合键", "录制"]
  },
  {
    page: "general",
    group: "常规",
    title: "崩溃统计",
    rowId: "general.crash-stats",
    keywords: ["crash", "stats", "崩溃", "统计", "panic"]
  },
  {
    page: "general",
    group: "常规",
    title: "启动耗时",
    rowId: "general.boot-profile",
    keywords: ["boot", "startup", "performance", "启动", "耗时", "首帧"]
  },
  {
    page: "general",
    group: "常规",
    title: "运行日志",
    rowId: "general.runtime-log",
    keywords: ["log", "日志", "诊断"]
  },
  /* FSet-02：「累计专注起始日期 / 每日目标方式 / 每日专注目标 / 统计日界 /
     问候语设置 / 文件夹点击预览」住在**小组件实例配置页**（planner / tools /
     notes / shortcuts），此前统一指向 page:"widgets"（小组件管理总页）——
     页面不对、行也找不到。实例 id 是运行时值，静态索引表达不了，改由
     SettingsView 按画布实例生成词条（settings-rows.instanceSearchEntries）。 */
  /* S10：编组/重命名的可达性——搜索此前搜「编组/组名」无结果。两者都在
     「小组件管理」页里以编组徽标 / 重命名按钮出现（不是 .tm-setting-title），
     所以只做页面级跳转，不做行级定位。 */
  {
    page: "widgets",
    group: "小组件",
    title: "编组管理",
    keywords: ["group", "编组", "组名", "成员", "解散", "标签", "分组"],
    pageOnly: true
  },
  {
    page: "widgets",
    group: "小组件",
    title: "重命名小组件",
    keywords: ["rename", "名称", "改名", "标签名", "重命名"],
    pageOnly: true
  },
  {
    page: "general",
    group: "常规",
    title: "数据存储",
    rowId: "general.storage",
    keywords: ["storage", "sqlite", "路径"]
  },
  {
    page: "general",
    group: "常规",
    title: "崩溃日志",
    rowId: "general.crash-log",
    keywords: ["crash", "diagnostic", "诊断", "错误"]
  },
  { page: "general", group: "常规", title: "重置 Vela", rowId: "general.reset", keywords: ["reset", "恢复出厂"] },
  /* P2 索引补全：剪贴板隐私五开关 + 清空 / 目录在常规页「剪贴板历史」区，
     此前搜「剪贴板 / clipboard / 隐私」全部无结果。 */
  {
    page: "general",
    group: "常规",
    title: "剪贴板历史",
    rowId: "general.clipboard-history",
    keywords: ["clipboard", "clip", "paste", "剪贴板", "复制", "粘贴", "历史", "隐私", "记录"]
  },
  {
    page: "general",
    group: "常规",
    title: "记录图片",
    rowId: "general.clipboard-images",
    keywords: ["clipboard", "截图", "图片", "screenshot"]
  },
  {
    page: "general",
    group: "常规",
    title: "记录文件",
    rowId: "general.clipboard-files",
    keywords: ["clipboard", "文件", "files", "explorer"]
  },
  {
    page: "general",
    group: "常规",
    title: "记录来源进程",
    rowId: "general.clipboard-source",
    keywords: ["clipboard", "来源", "进程", "source", "app"]
  },
  {
    page: "general",
    group: "常规",
    title: "复制链接快捷打开",
    rowId: "general.clipboard-link-open",
    keywords: ["clipboard", "链接", "快开", "link", "url"]
  },
  /* 清空是「剪贴板数据目录」行里的按钮，页面上没有同名设置行——按标题闪行
     永远落空。入口词保留，只跳页（与下方「备份与恢复」等同口径）。 */
  {
    page: "general",
    group: "常规",
    title: "清空剪贴板历史",
    keywords: ["clipboard", "清空", "删除", "clear"],
    pageOnly: true
  },
  //
  {
    page: "display",
    group: "隐私",
    title: "在屏幕共享/录屏中隐藏桌面层",
    rowId: "display.anticapture",
    keywords: [
      "capture",
      "screen",
      "record",
      "share",
      "录屏",
      "共享",
      "截图",
      "防捕获",
      "anticapture",
      "防截屏",
      "防录屏",
      "截屏",
      "privacy",
      "隐私"
    ]
  },
  //
  {
    page: "general",
    group: "常规",
    title: "弹窗关闭后屏蔽误连点",
    rowId: "general.popup-click-shield",
    keywords: ["click shield", "misclick", "连点", "穿透", "防误触"]
  },
  {
    page: "general",
    group: "常规",
    title: "鼠标悬停时 HUD 淡出避让",
    rowId: "general.hud-give-way",
    keywords: ["giveway", "hover", "fade", "hud", "淡出", "避让"]
  },
  //
  {
    page: "dock",
    group: "背景",
    title: "音乐封面背景",
    rowId: "dock.cover-bg",
    keywords: ["cover", "music", "album", "封面", "背景", "岛体", "专辑"]
  },
  {
    page: "dock",
    group: "背景",
    title: "专注背景文件夹",
    rowId: "dock.focus-bg",
    keywords: ["focus", "folder", "background", "专注", "背景", "文件夹", "背景图", "随机图"]
  },
  // 样式
  /* P2-37（同族）：样式页的分区标题是「外观」，没有名为「主题预设」的标题
     ——行级定位必然落空。保留入口词，只跳页。 */
  {
    page: "style",
    group: "样式",
    title: "主题预设",
    keywords: ["preset", "theme", "主题", "默认", "终端", "午夜", "日光", "纸张", "retro"],
    pageOnly: true
  },
  {
    page: "style",
    group: "样式",
    title: "主题模式",
    rowId: "style.theme-mode",
    keywords: ["theme", "dark", "light", "深色", "浅色", "系统"]
  },
  {
    page: "style",
    group: "样式",
    title: "浮窗深浅",
    rowId: "style.floating-theme",
    keywords: ["floating", "浮窗", "设置窗", "速记窗", "独立明暗", "split theme"]
  },
  {
    page: "style",
    group: "样式",
    title: "自定义配色",
    keywords: ["custom colors", "自定义主题", "底色", "文字色", "强调色"],
    // F6-01：该分区只在 preset === "custom" 时渲染（默认 "default"）。
    pageOnly: true
  },
  {
    page: "style",
    group: "样式",
    title: "壁纸",
    rowId: "style.wallpaper",
    keywords: ["wallpaper", "壁纸", "背景", "桌面", "更换"]
  },
  {
    page: "style",
    group: "样式",
    title: "壁纸文件夹",
    rowId: "style.wallpaper-folder",
    keywords: ["wallpaper folder", "最近使用", "recent", "浏览照片"]
  },
  {
    page: "style",
    group: "样式",
    title: "从图片提取色板",
    rowId: "style.palette-extract",
    keywords: ["palette", "色板", "取色", "extract", "设为主色"]
  },
  {
    page: "style",
    group: "样式",
    title: "在线预设画廊",
    rowId: "style.preset-gallery",
    keywords: ["gallery", "画廊", "预设包", "下载", "install", "preset"]
  },
  {
    page: "style",
    group: "样式",
    title: "主题切换动效",
    rowId: "style.theme-ink",
    keywords: ["ink", "水墨", "切换动画", "transition", "动效时长", "晕开"]
  },
  { page: "style", group: "样式", title: "主色", rowId: "style.primary-color", keywords: ["accent", "颜色", "color"] },
  { page: "style", group: "样式", title: "字体", rowId: "style.font", keywords: ["font"] },
  { page: "style", group: "样式", title: "字号", rowId: "style.font-size", keywords: ["font size", "文字大小"] },
  { page: "style", group: "样式", title: "圆角", rowId: "style.radius", keywords: ["radius", "corner"] },
  { page: "style", group: "样式", title: "间距", rowId: "style.spacing", keywords: ["spacing", "padding"] },
  { page: "style", group: "样式", title: "不透明度", rowId: "style.opacity", keywords: ["opacity", "透明"] },
  { page: "style", group: "样式", title: "毛玻璃模糊", rowId: "style.blur", keywords: ["blur", "glass", "玻璃"] },
  { page: "style", group: "样式", title: "界面缩放", rowId: "style.zoom", keywords: ["zoom", "scale", "缩放"] },
  {
    page: "style",
    group: "样式",
    title: "设置窗口不透明度",
    rowId: "style.settings-opacity",
    keywords: ["settings opacity"]
  },
  // 动画
  {
    page: "animation",
    group: "动画",
    title: "启用动画",
    rowId: "animation.enable",
    keywords: ["animation", "enable", "开关", "总开关", "transition", "过渡"]
  },
  {
    page: "animation",
    group: "动画",
    title: "动效模式",
    rowId: "animation.mode",
    keywords: ["fx", "effects", "特效", "增强", "标准", "减少动态", "reduced"]
  },
  {
    page: "animation",
    group: "动画",
    title: "动画速度",
    rowId: "animation.speed",
    keywords: ["speed", "duration", "快", "慢"]
  },
  {
    page: "animation",
    group: "动画",
    title: "动画时长微调",
    rowId: "animation.duration-fine-tune",
    keywords: ["duration fine tune", "时长", "百分比"]
  },
  {
    page: "animation",
    group: "动画",
    title: "小组件出现",
    rowId: "animation.widget-entrance",
    keywords: ["widget enter", "入场", "entrance"]
  },
  {
    page: "animation",
    group: "动画",
    title: "视图切换",
    rowId: "animation.view-transition",
    keywords: ["view switch", "滑动", "slide"]
  },
  {
    page: "animation",
    group: "动画",
    title: "自定义曲线",
    rowId: "animation.custom-curve",
    keywords: ["bezier", "curve", "缓动", "曲线", "easing", "贝塞尔"]
  },
  {
    page: "animation",
    group: "动画",
    title: "动画预览",
    rowId: "animation.preview",
    keywords: ["preview", "预览", "播放"]
  },
  {
    page: "animation",
    group: "动画",
    title: "空闲时淡化卡片",
    rowId: "animation.idle-dim",
    keywords: ["idle", "dim", "空闲", "淡化", "透明"]
  },
  {
    page: "animation",
    group: "动画",
    title: "空闲时降级玻璃",
    rowId: "animation.idle-glass-off",
    keywords: ["idle", "glass", "空闲", "玻璃", "省电", "battery"]
  },
  {
    page: "animation",
    group: "动画",
    title: "低功耗动效",
    rowId: "animation.low-power-motion",
    keywords: ["low power", "power", "gpu", "省电", "低功耗", "常驻", "呼吸", "旋转", "脉冲"]
  },
  {
    page: "animation",
    group: "动画",
    title: "特效管理",
    rowId: "animation.fx-manage",
    keywords: ["fx", "effects", "特效", "单独", "逐项", "开关"]
  },
  ...FX_META.map((fx) => ({
    page: "animation",
    group: "动画",
    title: fx.title,
    rowId: fx.rowId,
    keywords: fx.keywords
  })),
  // 连接
  {
    page: "connection",
    group: "连接",
    title: "网络状态",
    rowId: "connection.status",
    keywords: ["network", "status", "online", "连通", "延迟", "ping", "测速", "speed", "网速", "上传", "upload"]
  },
  { page: "connection", group: "连接", title: "网络超时", rowId: "connection.timeout", keywords: ["timeout", "超时"] },
  {
    page: "connection",
    group: "连接",
    title: "流量统计记录",
    rowId: "connection.traffic-stats",
    keywords: ["traffic", "流量", "统计", "记录", "告警", "alert", "阈值", "网速"]
  },
  {
    page: "connection",
    group: "连接",
    title: "任务栏网速条",
    rowId: "connection.taskbar-net",
    keywords: ["taskbar", "net", "网速条", "任务栏", "netspeed"]
  },
  {
    page: "connection",
    group: "连接",
    title: "网卡",
    keywords: ["adapter", "网卡", "dns", "mac", "ip", "网关", "gateway", "地址", "当前连接", "tcp", "connections"],
    // F6-01：适配器列表为空（无网卡 / IPC 读取失败）时该行不渲染。
    pageOnly: true
  },
  {
    page: "connection",
    group: "连接",
    title: "天气城市",
    rowId: "connection.weather-city",
    keywords: ["weather", "city", "天气"]
  },
  {
    page: "connection",
    group: "连接",
    title: "附加城市",
    rowId: "connection.extra-cities",
    keywords: ["weather", "cities", "多城市"]
  },
  {
    page: "connection",
    group: "连接",
    title: "自动定位（IP）",
    rowId: "connection.auto-locate",
    keywords: ["ip", "locate", "定位", "geolocation", "公网", "isp"]
  },
  /* SET-1：Todoist 区（`pages/TodoistSection.tsx`）此前零词条——搜「Todoist」
     「待办」「同步」都找不到这块设置。只登记**无条件渲染**的区标题与「启用
     Todoist 同步」两行；其余 10 行受 todoistEnabled / todoistPushEnabled 条件
     渲染（关闭时页面上没有这一行），按停止规则不补 rowId、不加词条，避免
     落页空跳。 */
  {
    page: "connection",
    group: "连接",
    title: "外部待办（Todoist）",
    rowId: "connection.todoist",
    keywords: ["todoist", "外部待办", "待办", "同步", "token", "api token", "轮询", "写回", "覆盖策略", "镜像", "双向"]
  },
  {
    page: "connection",
    group: "连接",
    title: "启用 Todoist 同步",
    rowId: "connection.todoist-enabled",
    keywords: ["todoist", "启用", "同步", "开关", "总开关", "镜像"]
  },
  // 显示器（page id 为 "display"，路由同时接受 display-<slot>）
  {
    page: "display",
    group: "显示器",
    /* P2-37（同族）：显示器页的分区标题是「显示器」，「显示器信息」只是描述
       性的说法——按标题闪行会落空；标题对齐真实分区标题，旧说法留在关键词。 */
    title: "显示器",
    rowId: "display.monitors",
    keywords: [
      "monitor",
      "显示器信息",
      "resolution",
      "分辨率",
      "多屏",
      "外接",
      "manage",
      "复制布局",
      "copy layout",
      "缩放",
      "scale",
      "dpi",
      "刷新",
      "refresh",
      "隐私",
      "防截屏",
      "privacy",
      "截屏",
      "录屏",
      "共享",
      "隐藏桌面",
      "hide",
      "capture"
    ]
  },
  // 悬浮球（旧索引名“组件环绕球 / 组件侧栏 / 文件夹”保留在关键词里，搜旧词也能命中）
  {
    page: "shelf",
    group: "悬浮球",
    title: "启用悬浮球",
    rowId: "shelf.enabled",
    keywords: ["shelf", "sidebar", "orbit", "ball", "收纳", "侧栏", "文件夹", "环绕", "悬浮球"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "作用范围",
    rowId: "shelf.scope",
    keywords: ["scope", "global", "view", "全局", "共用", "跟随视图", "每个视图", "多视图"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "展开方式",
    rowId: "shelf.trigger",
    keywords: ["trigger", "hover", "click", "悬停", "单击", "展开", "弹开"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "固定弹开",
    rowId: "shelf.pin",
    keywords: ["pin", "pinned", "常驻", "固定", "弹开"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "悬浮最上方",
    rowId: "shelf.float",
    keywords: ["float", "top", "always on top", "置顶", "悬浮", "最上方", "盖不住"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "引力",
    rowId: "shelf.gravity",
    keywords: ["gravity", "radius", "半径", "引力", "远近", "距离", "扇排", "间距"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "球的大小",
    rowId: "shelf.ball-size",
    keywords: ["ball", "size", "直径", "球", "大小", "悬浮球"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "球面数字",
    rowId: "shelf.ball-count",
    keywords: ["count", "number", "计数", "数字", "数量", "球心"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "玻璃着色",
    rowId: "shelf.ball-alpha",
    keywords: ["glass", "alpha", "tint", "玻璃", "着色", "透明", "不透明", "清玻璃"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "玻璃磨砂",
    rowId: "shelf.ball-blur",
    keywords: ["glass", "blur", "frost", "磨砂", "模糊", "玻璃球", "毛玻璃"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "玻璃饱和",
    rowId: "shelf.ball-saturate",
    keywords: ["glass", "saturate", "饱和", "颜色", "鲜艳", "去色"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "卡片大小",
    rowId: "shelf.card-size",
    keywords: ["size", "width", "尺寸", "大小", "迷你卡", "卡片"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "位置",
    rowId: "shelf.position",
    keywords: ["position", "move", "drag", "拖动", "位置", "默认位置"]
  },
  {
    page: "shelf",
    group: "组件环绕球",
    title: "字号",
    rowId: "shelf.font-scale",
    keywords: ["font", "scale", "文字", "缩放"]
  },
  {
    page: "shelf",
    group: "悬浮球",
    title: "当前成员",
    rowId: "shelf.members",
    keywords: ["members", "移回画布", "移出", "组件列表"]
  },
  // 应用 Dock 栏（appdock · 底边应用启动条，与灵动岛并列同组）
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "启用应用 Dock 栏",
    rowId: "appdock.enabled",
    keywords: ["appdock", "dock bar", "应用栏", "启动栏", "应用启动条", "底边栏"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "贴边",
    rowId: "appdock.edge",
    keywords: ["edge", "bottom", "top", "底边", "顶边"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "对齐",
    rowId: "appdock.align",
    keywords: ["align", "center", "left", "right", "居中", "左右"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "偏移",
    rowId: "appdock.offset",
    keywords: ["offset", "position", "边距", "位置"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "图标大小",
    rowId: "appdock.icon-size",
    keywords: ["icon", "size", "图标", "尺寸"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "图标间距",
    rowId: "appdock.gap",
    keywords: ["gap", "spacing", "间距"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "材质",
    rowId: "appdock.material",
    keywords: ["material", "glass", "玻璃", "磨砂", "液态", "折射", "透明"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "主色染色",
    rowId: "appdock.tint",
    keywords: ["tint", "color", "染色", "主色"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "底色不透明度",
    rowId: "appdock.surface-alpha",
    keywords: ["alpha", "opacity", "透明度", "底色"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "悬停放大",
    rowId: "appdock.hover-amp",
    keywords: ["magnify", "hover", "放大", "缩放"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "图标倒影",
    rowId: "appdock.reflect",
    keywords: ["reflect", "reflection", "倒影", "镜像"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "自动收起",
    rowId: "appdock.auto-hide",
    keywords: ["autohide", "auto hide", "自动隐藏", "收起"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "运行指示点",
    rowId: "appdock.running-dot",
    keywords: ["running", "indicator", "运行", "指示点"]
  },
  /* P2-26：该分区标题的 textContent 恒为「已添加 · N」（计数直接拼在
     `.tm-section-title` 里），落页后的行级定位要求**全等**匹配 → 永不命中，
     每次搜索都触发一次「没定位到该行」的假失败提示。这里只跳页。 */
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "已添加",
    keywords: ["items", "列表", "拖入", "移除"],
    pageOnly: true
  },
  /* P2-26：下面四条是高风险设置（栏体外观 / 与系统任务栏的关系 / 行为节奏），
     此前完全不在索引里——搜「任务栏」「背景」「延迟」都找不到。 */
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "启动台按钮",
    rowId: "appdock.launcher",
    keywords: ["launcher", "启动台", "按钮", "显示按钮"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "折叠 Windows 任务栏",
    rowId: "appdock.collapse-taskbar",
    keywords: ["taskbar", "fold", "折叠", "任务栏", "自动隐藏任务栏"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "栏体背景",
    rowId: "appdock.background",
    keywords: ["background", "背景", "底板", "bar"]
  },
  {
    page: "appdock",
    group: "应用 Dock 栏",
    title: "收起延迟",
    rowId: "appdock.hide-delay",
    keywords: ["delay", "hide", "延迟", "收起", "悬停"]
  },
  // 灵动岛（ISLAND-CFG · F-6 岛级设置页）
  {
    page: "dock",
    group: "灵动岛",
    title: "启用灵动岛",
    rowId: "dock.enabled",
    keywords: ["dock", "island", "dynamic island", "聚合条", "磁贴"]
  },
  {
    page: "dock",
    group: "灵动岛",
    title: "位置吸附",
    rowId: "dock.snap",
    keywords: ["snap", "offset", "吸附", "偏移", "位置", "贴边"]
  },
  {
    page: "dock",
    group: "灵动岛",
    title: "外形",
    rowId: "dock.style",
    keywords: ["style", "pill", "bangs", "胶囊", "刘海", "视图切换按钮", "arrows"]
  },
  {
    page: "dock",
    group: "灵动岛",
    title: "仅显示图标",
    rowId: "dock.icon-only",
    keywords: ["icon", "icon only", "图标", "仅图标", "无文字", "隐藏文字", "文字", "数据"]
  },
  {
    page: "dock",
    group: "灵动岛",
    title: "鼠标动作",
    rowId: "dock.mouse",
    keywords: ["mouse", "hover", "悬停", "微涨", "中键", "滚轮", "点击空白", "全岛面板"]
  },
  {
    page: "dock",
    group: "灵动岛",
    title: "接管",
    rowId: "dock.takeover",
    keywords: ["takeover", "番茄钟", "媒体", "切歌", "通知", "展示时长"]
  },
  {
    page: "dock",
    group: "灵动岛",
    title: "自动隐藏",
    rowId: "dock.auto-hide",
    keywords: ["auto hide", "qq", "收起", "弹出", "靠近", "贴边隐藏"]
  },
  {
    page: "dock",
    group: "灵动岛",
    title: "密度与面板",
    rowId: "dock.density-panel",
    keywords: ["density", "panel", "inset", "磁贴高度", "轮播", "网格", "面板形态", "顶部内边距"]
  },
  {
    page: "dock",
    group: "灵动岛",
    title: "字号",
    rowId: "dock.font-scale",
    keywords: ["font", "font size", "文字大小", "缩放", "岛内字号", "磁贴文字"]
  },
  // 任务栏（TB-UI · F-1～F-5 / F-13）
  {
    page: "taskbar",
    group: "任务栏",
    title: "自定义任务栏外观",
    rowId: "taskbar.appearance",
    keywords: ["taskbar", "transparent", "透明", "模糊", "亚克力", "acrylic", "blur", "任务栏"]
  },
  {
    page: "taskbar",
    group: "任务栏",
    title: "动态外观",
    rowId: "taskbar.states",
    keywords: ["dynamic", "桌面", "可见窗口", "最大化", "开始菜单", "搜索", "任务视图", "省电", "状态"]
  },
  /* P2-37（同族）：「窗口规则」只以 `.tm-tb-sub-title` 出现在各状态卡里，
     不是行级定位认的标题类（`.tm-setting-title / label / section-title`）
     ——按标题闪行必然落空。入口词保留，只跳页。 */
  {
    page: "taskbar",
    group: "任务栏",
    title: "窗口规则",
    keywords: ["rule", "窗口类", "窗口标题", "进程名", "规则", "非前台"],
    pageOnly: true
  },
  {
    page: "taskbar",
    group: "任务栏",
    title: "忽略的窗口",
    rowId: "taskbar.ignored",
    keywords: ["ignore", "ignored windows", "忽略", "排除"]
  },
  // 通知设置已并入番茄钟 / 待办小组件配置的「通知」栏（侧栏独立页已移除）。
  // 数据 / 更新（备份/恢复是数据安全的入口词，单独成词条：只挂 export/import
  // 时搜「备份」「恢复」零结果，而这是用户找这块功能时最常用的词）。
  /* P2-37：「备份与恢复」全仓没有同名设置行（页面上是「完整备份（JSON）」
     「自动备份」「恢复完整备份」三段）——落页后闪行必然落空。标记 pageOnly
     只跳页；关键词保留全部入口词。 */
  {
    page: "general",
    group: "常规",
    title: "备份与恢复",
    keywords: ["backup", "restore", "备份", "恢复", "导出", "导入", "数据", "json", "export", "import"],
    pageOnly: true
  },
  { page: "general", group: "常规", title: "导出设置", rowId: "general.export-settings", keywords: ["export"] },
  { page: "general", group: "常规", title: "导入设置", rowId: "general.import-settings", keywords: ["import"] },
  {
    page: "update",
    group: "更新",
    title: "检查更新",
    rowId: "update.check",
    keywords: ["update", "version", "版本", "升级"]
  },
  {
    page: "update",
    group: "更新",
    title: "更新源地址",
    rowId: "update.endpoint",
    keywords: ["endpoint", "源", "update"]
  },
  {
    page: "update",
    group: "更新",
    title: "打开页面时自动检查",
    rowId: "update.auto-check",
    keywords: ["auto check", "自动更新", "自动检查更新"]
  },
  // 小组件 / 视图
  /* P2-37（同族）：图库页的标题是侧栏项（`.tm-sidebar-item-title`），页面内
     没有同名设置行——只跳页。 */
  {
    page: "gallery",
    group: "小组件",
    title: "添加小组件",
    keywords: ["add widget", "gallery", "画廊", "search", "搜索"],
    pageOnly: true
  },
  /* P2-37（同族）：「小组件管理」是侧栏入口名；视图页的分区标题是
     「当前视图小组件（<视图名>）」——同名行不存在，只跳页（关键词全部保留）。 */
  {
    page: "widgets",
    group: "视图",
    title: "小组件管理",
    pageOnly: true,
    keywords: [
      "widget",
      "组件",
      "回收站",
      "删除",
      "邮件",
      "蓝牙",
      "配置",
      "穿透",
      "click-through",
      "视图",
      "view",
      "切换视图",
      "添加视图",
      "重命名视图",
      "删除视图",
      "复制视图",
      "排序",
      "清空视图"
    ]
  },

  /* P2-14（2026-10-19 深度审查）：补齐此前零词条/漏索引的页面与设置项。
     `license` 页整页搜不到；2026-10 新增的一批设置与开关也都不在索引里。 */
  /* P2-37（同族）：许可页的「版本」是 `.tm-license-item` 里的键（不是行级
     定位认的标题类）——按标题闪行必然落空，只跳页。 */
  {
    page: "license",
    group: "许可证",
    title: "版本",
    keywords: ["version", "版本号", "关于", "about", "构建", "build"],
    pageOnly: true
  },
  {
    page: "license",
    group: "许可证",
    title: "许可证",
    rowId: "license.license",
    keywords: ["license", "授权", "版权", "copyright", "保留所有权利"]
  },
  /* P2-37：「打赏作者」不是页面标题——许可页上的分区标题是「请作者喝杯奶茶」
     且仅在配置了收款码时渲染，按标题闪行仍会落空。pageOnly 只跳页。 */
  {
    page: "license",
    group: "许可证",
    title: "打赏作者",
    keywords: ["donate", "打赏", "赞助", "奶茶", "请作者喝杯奶茶", "收款码", "微信", "支付宝"],
    pageOnly: true
  },
  /* FSet-02：标题与行标题共用常量（settings-rows）——词条曾写「主题切换水墨
     时长」而行写「主题切换动效」，按标题做的行级定位必然落空。 */
  {
    page: "style",
    group: "样式",
    title: ROW_THEME_INK,
    rowId: "style.theme-ink",
    keywords: ["ink", "水墨", "水墨时长", "晕开", "过渡时长", "theme ink", "主题切换"]
  },
  /* FSet-08：folderPreview（文件夹点击预览）此前只在磁贴齿轮弹层有入口，
     完整设置页与搜索都没有。行标题与词条共用常量，行级定位才对得上。 */
  {
    page: "widgets",
    group: "小组件",
    title: ROW_FOLDER_PREVIEW,
    keywords: ["folder preview", "folderPreview", "共享文件夹", "文件夹", "点击预览", "预览"],
    pageOnly: true
  },
  {
    page: "dock",
    group: "灵动岛",
    title: "磁贴表面设置",
    keywords: ["tile surface", "磁贴", "灵动岛磁贴", "表面", "mini"],
    pageOnly: true
  },
  {
    page: "connection",
    group: "连接",
    title: "网速阈值",
    keywords: ["net speed alert", "网速告警", "网速告警阈值", "阈值", "mbps", "告警"],
    // F6-01：仅在「流量统计记录」+「网速告警」都开启时才渲染。
    pageOnly: true
  },
  {
    page: "connection",
    group: "连接",
    title: "流量阈值",
    keywords: ["traffic alert", "流量告警", "流量告警阈值", "阈值", "gb", "日流量"],
    // F6-01：仅在「流量统计记录」+「日流量告警」都开启时才渲染。
    pageOnly: true
  }
  /* FSet-02：「统计日界」也在 analytics 实例页（tools.tsx），由实例词条
     （settings-rows.instanceSearchEntries）生成，静态索引不重复登记。 */
];

/** 只读导出：供「索引标题必须存在于页面标题集合」的静态对账测试使用
 *  （`settings-search.titles.test.ts`）——索引标题若与页面上的行 / 分区标题
 *  脱节，落页后的行级定位必然落空。 */
export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = INDEX;

/** 简易匹配：大小写不敏感的子串匹配（标题 / 分组 / 翻译后标题 / 关键词任一命中）。
 *  界面语言为 English 时标题与分组按翻译后文本参与匹配（词典未收录回退中文
 *  key，两种语言都能命中）；keywords 是中文为主的中英混合补充。 */
function matches(entry: SettingsSearchEntry, q: string, tr: (zh: string) => string): boolean {
  if (entry.title.toLowerCase().includes(q)) return true;
  if (entry.group.toLowerCase().includes(q)) return true;
  if (tr(entry.title).toLowerCase().includes(q)) return true;
  if (tr(entry.group).toLowerCase().includes(q)) return true;
  return (entry.keywords ?? []).some((k) => k.toLowerCase().includes(q));
}

/**
 * 相关性档位（0 = 最相关）：标题命中 > 其它（组名 / 关键词）。
 *
 * 为什么需要：组的名字本身含查询词时，**整组成员**都会命中——搜「dock」
 * 曾让「应用 Dock 栏」的 14 条把「灵动岛」挤出 12 条上限（真的搜不到岛了）。
 */
function relevance(entry: SettingsSearchEntry, q: string, tr: (zh: string) => string): number {
  if (entry.title.toLowerCase().includes(q) || tr(entry.title).toLowerCase().includes(q)) return 0;
  return 1;
}

/**
 * 搜索设置项，最多返回 `limit` 条（默认 12）。
 * query 为空或去掉空白后长度为 0 时返回 []。
 *
 * `extra`：调用方追加的动态词条（如按当前视图列表逐视图生成的 `view-<id>`
 * 词条），排在静态索引**之前**参与匹配——用户按视图名搜索时目标页应当
 * 置顶，而不是被 12 条静态命中挤出结果。静态索引无法表达动态页面 id，
 * 视图名搜索此前没有入口。
 *
 * `translate`：标题/分组的翻译函数。组件里传 useT() 的 tr——其引用随语言
 * 切换变化，调用方 memo 以 tr 为依赖即可获得语言响应（此前以 language 作
 * 失效键 + eslint-disable 的绕法不再需要）；纯函数场景缺省用全局 t()。
 */
export function searchSettings(
  query: string,
  limit = 12,
  extra: SettingsSearchEntry[] = [],
  translate: (zh: string) => string = t
): SettingsSearchEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  /* 先筛，再按「相关性档 → 页面轮转」排序后截断。
   *
   * 为什么不只是排序：组的名字含查询词时整组成员都会命中（搜「dock」命中
   * 「应用 Dock 栏」全部 14 条），单纯按索引顺序取前 12 条会把「灵动岛」
   * 整页挤掉——用户搜某个词，至少有理由期望**每一页**出现一次。
   * 所以先按 title 命中与否分档，同档内做逐页轮转（每页取一条，循环补齐），
   * 使结果集在页面维度上均匀；页面内部仍保持索引原顺序。 */
  const hits: SettingsSearchEntry[] = [];
  /* FSet-03：同一条词条不得出现两次——索引里曾有两个完全同键的
     `{page:"general", title:"弹窗关闭后屏蔽误连点"}`，结果下拉渲染两条一模
     一样的结果、`key={page:title}` 冲突、aria-activedescendant 在两条同选项
     间多走一步。这里按 page+title 去重（含调用方 extra 词条），不依赖索引
     侧人工避免重复。 */
  const seenKeys = new Set<string>();
  for (const e of [...extra, ...INDEX]) {
    const key = `${e.page}\u0000${e.title}`;
    if (seenKeys.has(key)) continue;
    if (!matches(e, q, translate)) continue;
    seenKeys.add(key);
    hits.push(e);
  }
  const tiers = [0, 1].map((tier) => hits.filter((e) => relevance(e, q, translate) === tier));
  const out: SettingsSearchEntry[] = [];
  const seen = new Set<SettingsSearchEntry>();
  for (const tier of tiers) {
    const byPage = new Map<string, SettingsSearchEntry[]>();
    for (const e of tier) {
      const bucket = byPage.get(e.page) ?? [];
      bucket.push(e);
      byPage.set(e.page, bucket);
    }
    const queues = [...byPage.values()];
    let progressed = true;
    while (out.length < limit && progressed) {
      progressed = false;
      for (const q0 of queues) {
        if (out.length >= limit) break;
        const next = q0.shift();
        if (next) {
          out.push(next);
          seen.add(next);
          progressed = true;
        }
      }
    }
    if (out.length >= limit) break;
  }
  return out;
}
