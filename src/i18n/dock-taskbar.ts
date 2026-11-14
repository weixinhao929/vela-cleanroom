/**
 * i18n · 灵动岛与任务栏（按域拆分 · R3）
 *
 * 归属：磁贴表面、展开面板、任务栏外观 / 网速条、窗口对齐提示。
 *
 * 归域依据是**使用点**（tr()/t() 的调用文件与调用形态），不是文案语义——
 * 同一个词在不同域可能有不同译法。新增键请加进「调用它的模块」所属的域
 * 文件；跨域共用的短词放 general.ts。键为中文原文，值为英文。
 *
 * 键不重复（src/i18n/keys.test.ts 守门；scripts/archive/dedupe-i18n.cjs 可手动复检）。
 */
export const dockTaskbar: Record<string, string> = {
  继续: "Resume",
  "移除 {name}": "Remove {name}",
  杂项组件: "Misc component",
  面板里还没有组件: "No components on the board yet",
  "在灵动岛展开杂项面板，点右上角「+」添加小组件": "Expand the Misc panel on the island and tap + to add widgets",
  从杂项移除: "Remove from Misc",
  "磁贴从岛上消失，面板组件的排布与设置保留在磁贴数据里":
    "The tile disappears from the island; the board layout and settings stay in tile data",
  已静音: "Muted",
  等你回来: "Waiting for you",
  点击打开链接: "Click to open link",
  个文件路径: "file path(s)",
  贴边的常驻小组件聚合条: "Edge-docked widget strip",
  灵动岛磁贴: "Dynamic Island tiles",
  灵动岛面板: "Dynamic Island panel",
  正在专注: "Focusing",
  拖动灵动岛: "Drag Dynamic Island",
  添加磁贴: "Add tile",
  搜索小组件类型: "Search widget types",
  没有匹配的类型: "No matching types",
  迷你形态: "Mini form",
  音量: "Volume",
  已入岛磁贴: "Tiles on the island",
  已绑定画布实例: "Bound to a canvas widget",
  "暂无磁贴，点「+」添加": "No tiles yet — tap “+” to add",
  在画布中定位: "Locate on canvas",
  从灵动岛移除: "Remove from Dynamic Island",
  "绑定的画布小组件已删除，磁贴改为通用形态": "The bound canvas widget was deleted; the tile now uses its generic form",
  "松手添加 · Alt 移动": "Release to add · Alt to move",
  同类型小组件已在灵动岛上: "A widget of this type is already on the Dynamic Island",
  切换到网格视图: "Switch to grid view",
  切换到轮播视图: "Switch to carousel view",
  "拖一张卡片到灵动岛，或按 + 添加": "Drag a card onto the Dynamic Island, or press + to add one",
  切换卡片: "Switch card",
  上一视图: "Previous view",
  下一视图: "Next view",
  面板里的组件: "Components in the panel",
  "点「设置」配置单个组件；在灵动岛展开面板可拖动排布、添加组件":
    "Click Settings to configure each; expand the panel on the island to drag-arrange and add",
  从面板移除: "Remove from panel",
  "选中并置顶画布上的此小组件，桌面层高亮 1.2 秒":
    "Select and raise this widget on the canvas; it highlights on the desktop for 1.2s",
  "磁贴从岛上消失，画布实例与组件设置不受影响":
    "The tile leaves the island; the canvas instance and its settings are untouched",
  磁贴表面: "Tile surface",
  仅显示图标: "Icons only",
  "岛上的小组件只显示类型图标，不显示文字与数据（悬停仍可看到完整名称）":
    "Show only the type icon on island tiles, without text or data (hover still shows the full name)",
  以下项在灵动岛磁贴上直接生效: "These take effect directly on the dynamic-island tile",
  在磁贴表面生效: "Applied on the tile surface",
  展开面板设置: "Expanded-panel settings",
  完整卡片设置: "Full-card settings",
  作用于画布上的卡片与点开磁贴后的展开面板: "Affects canvas cards and the panel that opens when you tap a tile",
  "点开磁贴后生效；磁贴表面请用上方「磁贴表面」组":
    "Applied after tapping a tile — for the tile surface itself use the \u201cTile surface\u201d group above",
  留空跟随主题: "Empty = follow theme",
  应用栏: "App dock",
  从栏中移除: "Remove from the dock",
  图标大小: "Icon size",
  图标间距: "Icon spacing",
  已添加: "Added",
  "应用 Dock 栏": "App Dock",
  当前生效材质: "Active material",
  "当前生效材质：": "Active material: ",
  "当前设备暂不支持折射，已按磨砂玻璃渲染（设置已保留）。":
    "Refraction is unavailable on this device; rendering frosted glass instead (your setting is kept).",
  把应用或快捷方式拖到这里: "Drag apps or shortcuts here",
  收起延迟: "Collapse delay",
  材质: "Material",
  "相关设置：灵动岛": "Related: Dynamic Island",
  行为: "Behavior",
  "还没有条目。把 exe / 快捷方式 / 文件夹 / 网址直接拖到栏上即可添加。":
    "Nothing here yet. Drag an exe, shortcut, folder or URL onto the dock to add it.",
  重置为默认: "Reset to defaults",
  "重置应用 Dock 栏": "Reset the App Dock",
  "将清空栏内全部应用，并恢复默认外观与位置。此操作无法撤销。":
    "This clears every app in the dock and restores the default appearance and position. This can't be undone.",
  "{name}（运行中）": "{name} (running)",
  "已添加 {n} 项，跳过 {skipped} 项": "Added {n}, skipped {skipped}",
  "添加失败，请重试": "Couldn't add — please try again",
  "这些项目无法添加（不支持网络路径与 shell: 启动项）":
    "These can't be added (network paths and shell: entries aren't supported)",
  主色染色: "Tint",
  "叠一层壁纸主色，让玻璃更贴近桌面": "Overlay the wallpaper's accent so the glass matches the desktop",
  "启用应用 Dock 栏": "Enable App Dock",
  "屏幕边缘的应用启动条，与桌面小组件同层显示":
    "An app launcher at the screen edge, drawn on the same layer as desktop widgets",
  "贴顶时会自动为灵动岛让出一段距离（岛固定在顶边）。":
    "Docked to the top, it leaves room for the Dynamic Island (always on the top edge).",
  "与桌面小组件同层（仅主屏）：普通窗口会盖住它，全屏应用会完全遮住。":
    "Same layer as desktop widgets (primary screen only): normal windows cover it, full-screen apps hide it completely.",
  栏体背景: "Dock background",
  "显示玻璃底板；关闭后图标直接浮在桌面（材质与染色随之失效）":
    "Show the glass panel behind the icons; turn it off to float icons directly on the desktop (material and tint stop applying)",
  图标倒影: "Icon reflection",
  "图标下方淡出倒影（会略微增加栏体高度）": "Fade a reflection under each icon (slightly increases the dock's height)",
  "居中或靠左右，配合偏移微调": "Center or hug an edge, fine-tune with offset",
  底色不透明度: "Surface opacity",
  底边: "Bottom",
  悬停放大: "Hover magnify",
  指针离开后多久收起: "How long before it collapses",
  "指针离开后收到底边，只留一条细边唤回":
    "Collapse to the edge after the pointer leaves, leaving a thin strip to bring it back",
  指针附近的图标放大并上浮: "Icons near the pointer grow and lift",
  "档位式尺寸，避免滑条调不回默认": "Step sizes, so you can always get back to the default",
  正在运行的应用图标下方显示小圆点: "Show a dot under apps that are running",
  液态: "Liquid",
  相邻图标之间的距离: "Distance between neighbouring icons",
  磨砂: "Frosted",
  纯色: "Solid",
  "纯色 / 磨砂 / 液态玻璃（折射）": "Solid / frosted / liquid glass (refraction)",
  自动收起: "Auto collapse",
  装在屏幕底边还是顶边: "Dock to the bottom or the top edge",
  "越低越透，太高会看起来像塑料板": "Lower is more transparent; too high looks like a plastic slab",
  运行指示点: "Running indicator",
  "拖动图标可排序（Alt + ←/→ 也可排序）": "Drag icons to reorder (Alt + ←/→ works too)",
  "应用 Dock 栏设置": "App Dock settings",
  "添加应用…": "Add apps…",
  选择要添加的应用: "Choose apps to add",
  已从栏中移除: "Removed from the dock",
  松开即可移除: "Release to remove",
  选择要添加的文件夹: "Choose a folder to add",
  应用与快捷方式: "Apps and shortcuts",
  移到最前: "Move to front",
  移到最后: "Move to end",
  "启动失败：{name}": "Couldn't launch {name}",
  "靠左右时的边距（居中时无效）": "Margin when hugging an edge (ignored when centered)",
  顶边: "Top",
  /* ---- 启动台（Launcher）---- */
  启动台按钮: "Launcher button",
  "在 Dock 栏左端显示「开始」按钮，点开应用启动台（快捷键 Ctrl+Alt+L）":
    "Show a Start button at the left end of the dock that opens the app launcher (Ctrl+Alt+L)",
  应用启动台: "App launcher",
  打开应用启动台: "Open app launcher",
  搜索应用: "Search apps",
  "搜索应用、拼音首字母或别名…": "Search apps, pinyin initials or aliases…",
  重新扫描已安装应用: "Rescan installed apps",
  应用分类: "App categories",
  全部应用: "All apps",
  常用: "Frequent",
  "正在扫描已安装应用…": "Scanning installed apps…",
  "共 {n} 个应用": "{n} apps",
  "没有找到与「{q}」匹配的应用": 'No apps match "{q}"',
  没有找到已安装应用: "No installed apps found",
  搜索结果: "Search results",
  "↑↓←→ 选择 · Enter 打开 · Esc 关闭": "↑↓←→ select · Enter open · Esc close",
  面板透明度: "Panel opacity",
  "折叠 Windows 任务栏": "Collapse the Windows taskbar",
  "展开 Windows 任务栏": "Expand the Windows taskbar",
  "把任务栏切到系统「自动隐藏」，底边让给 Dock（鼠标触底可唤回；关闭后恢复始终显示）":
    "Switch the taskbar to Windows auto-hide so the dock can use the bottom edge (move the pointer to the bottom to bring it back; turning this off restores always-on-top)",
  打开启动台选择应用: "Open the launcher to pick apps",
  "系统未接受任务栏折叠，任务栏仍会显示": "Windows didn't accept the taskbar collapse; it will stay visible",
  任务栏折叠失败: "Couldn't collapse the taskbar",
  /* ---- 自由摆放（编辑模式拖动把手）---- */
  /* 把手的 title / aria-label 复用 widgets 域的「拖动调整位置（双击复位）」：
     与编辑工具栏把手是同一语义、同一英文译文，不另造同义键。 */
  "在编辑小组件时拖动 Dock 左上角的把手，可把整条栏摆到任意位置。":
    "While editing widgets, drag the handle at the dock's top-left corner to place it anywhere.",
  "已自由摆放（{x}, {y}），贴边 / 对齐 / 偏移不再生效":
    "Placed freely at ({x}, {y}); edge, alignment and offset no longer apply",
  恢复默认贴边: "Restore edge docking",
  /* FF-13：启动台里点某一项没起来（IPC 失败 / 应用已被卸载）——标题与
     面板内的「启动台打开失败」是两件事，不合并：前者是选中的应用，后者是面板。 */
  启动失败: "Couldn't launch the app",
  启动台打开失败: "Couldn't open the launcher",
  请稍后重试: "Please try again in a moment"
};
