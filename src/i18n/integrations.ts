/**
 * i18n · 外部集成（按域拆分 · R3）
 *
 * 归属：邮件、Todoist、iCal / 日程导入与订阅、更新检查等已连接服务。
 *
 * 归域依据是**使用点**（tr()/t() 的调用文件与调用形态），不是文案语义——
 * 同一个词在不同域可能有不同译法。新增键请加进「调用它的模块」所属的域
 * 文件；跨域共用的短词放 general.ts。键为中文原文，值为英文。
 *
 * 键不重复（src/i18n/keys.test.ts 守门；scripts/archive/dedupe-i18n.cjs 可手动复检）。
 */
export const integrations: Record<string, string> = {
  "共 {n} 条，已选 {m} 条": "{n} records, {m} selected",
  "存在 {n} 处时间冲突": "{n} time conflicts found",
  "导入 {name}": "Import {name}",
  "来自 {source}": "From {source}",
  待确认的外部日程: "Pending external schedules",
  收到一批外部日程: "Received an external schedule batch",
  "在通知中心确认后写入本地，不同意则整批丢弃":
    "Confirm in the notification center to save locally; decline to discard the whole batch",
  同意: "Accept",
  不同意: "Decline",
  "已同意，正在写入本地": "Accepted; writing locally",
  "该批内容不符合格式，无法确认": "This batch doesn't match the format and can't be confirmed",
  "这批含 {n} 条待办移除操作，会从本地移除对应待办。":
    "This batch has {n} todo removal(s); the matching todos will be removed locally.",
  "其中 {n} 条待办会同时创建到你的 Todoist。": "{n} of them will also be created in your Todoist.",
  "已同意，正在写入本地（{n} 条同步到 Todoist）": "Accepted; writing locally ({n} synced to Todoist)",
  "同步到 Todoist": "Sync to Todoist",
  "同步到 Todoist：{name}": "Sync to Todoist: {name}",
  "全部待办同步到 Todoist": "Sync all to Todoist",
  "允许外部 Agent 投递的待办同步到 Todoist": "Allow externally delivered todos to sync to Todoist",
  "外部 Agent 投递的待办默认会同时创建到 Todoist（需同时开启上方「写回总闸」）。确认卡上可逐条取消。":
    "Todos delivered by external Agents are created in Todoist by default (requires the write-back master switch above). You can cancel per item on the confirmation card.",
  "没有可写入的窗口，请先显示桌面小组件": "No writable window; show the desktop widgets first",
  "状态：{status}": "Status: {status}",
  草稿拉取失败: "Failed to fetch drafts",
  请让来源重新投递: "Ask the source to resubmit",
  "已导入 {n} 条，跳过 {m} 条": "Imported {n}, skipped {m}",
  将覆盖当前课表: "Will overwrite the current timetable",
  日程: "Event",
  "跳过 {n} 条未识别内容": "Skipped {n} unrecognized items",
  "第 {n} 条": "Item {n}",
  格式不符: "Malformed",
  含未知字段: "Unknown field",
  日期不合法: "Invalid date",
  节次范围错误: "Bad section range",
  "外部待办（Todoist）": "External todos (Todoist)",
  "启用 Todoist 同步": "Enable Todoist sync",
  "定时拉取 Todoist 活跃任务并镜像进本地待办；webhook 需要公网端点，本机应用只能轮询":
    "Poll Todoist active tasks on a timer and mirror them into local todos; webhooks need a public endpoint, so a local app can only poll",
  "API token": "API token",
  "Todoist 设置 → 集成 → 开发者 中获取；DPAPI 加密保存在本机，不上传不同步":
    "Get it from Todoist Settings → Integrations → Developer; encrypted with DPAPI and kept on this machine",
  "已保存，输入新值可替换": "Saved; type a new value to replace",
  "粘贴 token": "Paste token",
  "token 已保存（加密存于本机）": "Token saved (encrypted locally)",
  "连接成功，共 {n} 个活跃任务": "Connected; {n} active tasks",
  "token 已清除": "Token cleared",
  轮询间隔: "Poll interval",
  "30–600 秒。Todoist 限流约 450–1000 次/15 分钟，60 秒约仅占 3%":
    "30–600 s. Todoist allows ~450–1000 requests per 15 min; a 60 s poll uses only ~3%",
  人工确认门: "Manual confirmation gate",
  "开：每轮变更先到通知中心，确认后才写入；关：轮询结果直接写入，实时显示":
    "On: each poll's changes wait in the notification center for confirmation; off: written directly for real-time display",
  覆盖策略: "Conflict policy",
  "轮询权威：Todoist 状态覆盖本地勾选与编辑；本地优先：保留你在 Vela 里改过的行":
    "Poll wins: Todoist state overrides local check-offs and edits; local wins: keep rows you edited in Vela",
  轮询权威: "Poll wins",
  本地优先: "Local wins",
  同步状态: "Sync status",
  上次同步: "Last sync",
  任务数: "Tasks",
  从未: "Never",
  "开启后自动轮询，此处显示最近一次同步情况": "Polls automatically once enabled; shows the most recent sync here",
  "镜像任务带「Todoist」标签；当前为单向同步——在 Vela 里的勾选与编辑不会写回 Todoist":
    'Mirrored tasks carry a "Todoist" tag; sync is one-way — check-offs and edits in Vela are not written back to Todoist',
  "写回 Todoist（双向）": "Write back to Todoist (two-way)",
  "开启后：在 Vela 新建的待办会同步到 Todoist，镜像行的勾选与改名也会写回；凭据不出本机，失败自动重试":
    "When on: todos you create in Vela are added to Todoist, and check-offs and renames of mirrored rows are written back; the credential never leaves this machine and failures retry automatically",
  只推送带此标签的待办: "Only push todos with this label",
  "留空 = 全部待办都推送；填入标签名则只有带该标签的待办会被推送":
    "Empty = push every todo; enter a label to push only the todos carrying it",
  "例如：工作": "e.g. work",
  "删除也同步到 Todoist": "Also delete in Todoist",
  "Todoist 的删除不可撤销。仅对「你没手动改过」的镜像行生效；改过的行只删本地、保留远端":
    "Deletion in Todoist cannot be undone. Applies only to mirrored rows you never edited; edited rows are removed locally and kept remotely",
  写回队列: "Write-back queue",
  "写回已开启，此处显示队列状态": "Write-back is on; queue status appears here",
  待发送: "Pending",
  已写回: "Written",
  已丢弃: "Dropped",
  配额暂停中: "quota paused",
  "镜像任务带「Todoist」标签；勾选、改名与新建会写回 Todoist，删除需单独开启":
    'Mirrored tasks carry a "Todoist" tag; check-offs, renames and new todos are written back to Todoist — deletion needs its own switch',
  昨天: "Yesterday",
  必须是周一: "Must be a Monday",
  "加载更多（还有 {n} 条）": "Load more ({n} remaining)",
  工作: "Work",
  个人: "Personal",
  设计团队: "Design team",
  财务部: "Finance",
  本周设计评审会议: "Weekly design review",
  您的愿望清单有商品降价: "An item on your wishlist is on sale",
  全部标为已读: "Mark all read",
  刷新邮件: "Refresh mail",
  "获取邮件失败：": "Failed to fetch mail: ",
  暂无邮件: "No emails",
  演示数据: "Demo data",
  浏览器开发模式演示数据: "Browser dev-mode demo data",
  "未连接邮箱账户，请前往 设置 → 小组件 → 邮箱 添加":
    "No email account connected. Add one in Settings → Widgets → Email",
  标为已读: "Mark as read",
  标为未读: "Mark as unread",
  打开邮件: "Open email",
  "点击打开邮件，右键更多操作": "Click to open; right-click for more",
  删除邮件: "Delete email",
  暂无未读邮件: "No unread emails",
  "账户在设置 → 小组件 → 邮件中管理": "Manage accounts in Settings → Widgets → Email",
  "全部账户拉取失败：": "All accounts failed: ",
  "部分账户拉取失败：": "Some accounts failed: ",
  "拉取邮件中…": "Fetching mail…",
  "已连接 {n} 个账户": "{n} accounts connected",
  "{n} 未读": "{n} unread"
};
