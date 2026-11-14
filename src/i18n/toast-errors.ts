/**
 * i18n · 提示与错误（按域拆分 · R3）
 *
 * 归属：toast 文案、失败 / 回滚提示、错误边界与崩溃日志的可见文案。
 *
 * 归域依据是**使用点**（tr()/t() 的调用文件与调用形态），不是文案语义——
 * 同一个词在不同域可能有不同译法。新增键请加进「调用它的模块」所属的域
 * 文件；跨域共用的短词放 general.ts。键为中文原文，值为英文。
 *
 * 键不重复（src/i18n/keys.test.ts 守门；scripts/archive/dedupe-i18n.cjs 可手动复检）。
 */
export const toastErrors: Record<string, string> = {
  此小组件出现问题: "This widget hit a problem",
  已取消删除: "Batch delete cancelled",
  删除完成: "Deletion complete",
  删除失败: "Delete failed",
  已删除到回收站: "Moved to recycle bin",
  /* FW1-04：Rust 侧 ticket=None（备份超 256MB 或备份失败）时文件已进回收站但
     撤销承诺不成立——必须说清，否则用户以为还能撤销。 */
  "已删除到回收站（文件过大，无法撤销）": "Moved to recycle bin (too large to undo)",
  已恢复: "Restored",
  "解散后成员回到编组前的原位（不删除小组件）。确定继续？":
    "Members return to their pre-group positions (widgets are kept). Continue?",
  "将移除当前方案的全部 {n} 门课程（学期设置保留）。":
    "This removes all {n} courses in the current plan (semester settings are kept).",
  已拒绝该批外部日程: "Declined the external schedule batch",
  该批次已被处理: "This batch was already handled",
  该草稿已过期: "This draft has expired",
  外部日程导入失败: "External schedule import failed",
  流量统计开关切换失败: "Couldn't toggle traffic tracking",
  "确定删除此小组件？": "Delete this widget?",
  已删除: "Deleted",
  "将把「{src}」的全部视图与小组件布局复制到「{name}」，该屏现有布局会被整体替换（不可用 Ctrl+Z 撤销）。两屏实例共用同一份组件数据，复制后各自编辑互不影响。":
    'Copy all views and widget layout from "{src}" to "{name}". The current layout there will be replaced (Ctrl+Z cannot undo this). Both displays share the same widget data; after copying they are edited independently.',
  "确定清空回收站？": "Empty the recycle bin?",
  "至少需要保留一个视图。": "At least one view must remain.",
  "确定删除视图「{name}」吗？其中 {n} 个小组件将移入回收站，30 天内可恢复。":
    'Delete view "{name}"? Its {n} widgets will move to the recycle bin (recoverable within 30 days).',
  "清空「{name}」视图的全部小组件？它们将移入回收站，30 天内可恢复。":
    'Clear all widgets of view "{name}"? They will move to the recycle bin (recoverable within 30 days).',
  "已存在同名视图「{name}」。": 'A view named "{name}" already exists.',
  已重命名视图: "View renamed",
  "上次管理的显示器已断开，已切换回主屏": "The previously managed display is gone; switched back to the primary",
  "把哪块显示器上的视图与小组件布局复制到「{name}」？": 'Copy views and widget layout from which display to "{name}"?',
  打开失败: "Failed to open",
  应用遇到问题: "Something went wrong",
  壁纸已更换: "Wallpaper changed",
  壁纸更换失败: "Couldn't change wallpaper",
  无法开始专注: "Cannot start focus",
  已复制图片: "Image copied",
  "与以下课程在部分周次重叠：": "Overlaps these courses in some weeks:",
  "试试「明天9点」「周五 14:30」「2小时后」这类写法": "Try phrases like 9am tomorrow, Fri 14:30, or in 2 hours",
  已解散编组: "Group disbanded",
  "将删除组内全部小组件并移入回收站（可撤销）。确定继续？":
    "This deletes all widgets in the group to the recycle bin (undoable). Continue?",
  留空恢复默认名称: "Leave empty to restore the default name",
  "文件夹将删除，里面的快捷方式移回外面。": "The folder will be deleted; its shortcuts move back to the grid.",
  已移入回收站: "Moved to recycle bin",
  已复制路径: "Path copied",
  移入回收站失败: "Couldn't move to the recycle bin",
  "已移入 {ok} 个，{fail} 个失败": "Moved {ok}, {fail} failed",
  "输入分钟数（支持小数）": "Minutes (decimals allowed)",
  "输入分钟数（支持小数）；输入 0 删除该预设": "Minutes (decimals allowed); 0 removes the preset",
  "将移除该邮箱账户及其配置，确定继续？": "This will remove the mail account and its settings. Continue?",
  "该便签将被永久删除，无法恢复。": "This note will be permanently deleted and cannot be recovered.",
  "所有已删便签将被永久删除。": "All deleted notes will be permanently removed.",
  "本地图片文件将被一并从磁盘删除，无法恢复。":
    "Local image files will also be deleted from disk and cannot be recovered.",
  "该小组件将从回收站永久移除，无法恢复。确定继续？":
    "This widget will be permanently removed from the recycle bin and cannot be recovered. Continue?",
  "将删除「{name}」的全部课程，不可恢复！": 'This will delete all courses of "{name}" and cannot be undone!',
  已存入便签磁贴: "Saved to notes tile",
  已展开磁贴: "Tile expanded",
  "将删除全部已记录的文本与图片条目（含置顶），不可恢复。":
    "Deletes every recorded text and image entry (including pinned ones). This cannot be undone.",
  "部分文件已不存在，已复制其余 {n} 个": "{n} file(s) no longer exist; the rest were copied",
  已删除剪贴板条目: "Clipboard entry deleted",
  已从灵动岛移除: "Removed from Dynamic Island",
  灵动岛磁贴已降级: "Dynamic Island tiles downgraded",
  已移入灵动岛: "Moved to Dynamic Island",
  已在灵动岛: "Already on Dynamic Island",
  无法恢复: "Cannot restore",
  已合并编组: "Merged into group",
  已套用布局模板: "Layout template applied",
  已导出预设包: "Preset pack exported",
  预设包已导入: "Preset pack imported",
  "资源管理器已重启，任务栏升级完成": "Explorer restarted — taskbar upgrade complete",
  "重启资源管理器失败：{err}": "Failed to restart Explorer: {err}",
  该操作仅在桌面端可用: "This action is only available in the desktop app",
  已重新应用任务栏外观: "Taskbar appearance reapplied",
  "重新应用失败：{err}": "Reapply failed: {err}",
  已恢复任务栏默认配置: "Taskbar settings restored to defaults",
  诊断信息已复制到剪贴板: "Diagnostics copied to clipboard",
  "复制失败，请检查剪贴板权限": "Copy failed — check clipboard permission",
  "已删除此显示器的覆盖，恢复为统一配置": "Override removed for this monitor; it now follows the unified configuration",
  "预览失败：{err}": "Preview failed: {err}",
  "浏览器存储空间不足或受限，最近的更改可能未保留。":
    "Browser storage is full or restricted; recent changes may not have been kept.",
  配置已保存: "Settings saved",
  重新加载窗口: "Reload window",
  本地保存失败: "Local save failed",
  任务栏网速条开启失败: "Failed to toggle the taskbar speed strip",
  "已存在相同匹配值的规则，先命中的那条生效": "A rule with the same pattern already exists; the first hit wins",
  "确定删除预设「{name}」吗？": 'Delete preset "{name}"?',
  "清除 {n} 项已完成任务？": "Clear {n} completed tasks?",
  已移入文件夹: "Moved into folder",
  已移出文件夹: "Moved out of folder",
  已重新定位: "Relocated",
  有快捷方式目标缺失: "Some shortcut targets are missing",
  重新定位失败: "Relocate failed",
  预设已安装: "Preset installed",
  "将移入 {n} 个文件": "{n} file(s) will be moved to the recycle bin",
  "未保存的工作将丢失，确定继续吗？": "Unsaved work will be lost. Continue?",
  "已保存，但桌面双击开关本次会话未生效，重启后生效":
    "Saved, but the desktop double-click toggle won't apply this session — it takes effect after restart",
  "已保存，但系统通知开关本次会话未生效，重启后生效":
    "Saved, but the system notification toggle won't apply this session — it takes effect after restart",
  存入图库失败: "Couldn't save to gallery",
  "读取崩溃转储开关失败：{err}": "Couldn't read the crash dump setting: {err}",
  "保存崩溃转储开关失败：{err}": "Couldn't save the crash dump setting: {err}",
  "清除崩溃转储失败：{err}": "Couldn't clear crash dumps: {err}"
};
