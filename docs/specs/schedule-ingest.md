# 外部日程摄取规格（Agent 投递 → Vela 确认 → 落盘）

> 状态：已落地（前端契约 / Rust 接收端 / 通知中心待确认清单 / 自描述端点 / 设置开关 / 门禁）。
> 本文是这条链路的**唯一规格**，代码注释里的 §N 均指向本文。实现与本文冲突时以代码为准，并把本文作为修订对象。

## §1 定位与边界

**Agent 是解析器，Vela 是执行器。**

- Agent（外部，可由用户自选模型与 API 密钥）负责把「一段自然语言 / 一张截图 / 一个教务页面」理解成**结构化日程草稿**；
- Vela 负责**接收草稿 → 弹确认层问用户 → 确认后写入本地**，不内置会话窗口、模型选择或密钥管理。

因此本链路只解决「结构化草稿如何安全进入应用」这一段，**不承担**任何 AI 能力：

- 不做自然语言解析、不做 OCR、不做模型调用；
- 不在应用内保存任何 API 密钥（密钥与上下文全部由外部调用方自管）；
- 不把草稿直接写入存储——**必须经人工确认**（两阶段提交，见 §5）。

Vela 对外的全部接口就是本机回环 HTTP 的三个端点（§3）；除此之外没有别的接入面。

## §2 数据流

```
外部 Agent ──GET  /api/ingest/guide──▶ 接入说明 markdown（token 位置 / 端点清单 / 流程 / 错误对照）
外部 Agent ──GET  /api/ingest/schema──▶ 自描述 JSON（与前端 zod 契约同源同文件）
外部 Agent ──POST /api/ingest/plan──▶ push_server（Rust，仅信封校验）
                                          │ 登记「待确认计划」
                                          │ emit `ingest:plan`（定向 settings + 全部 widget-*）
                                          ▼
                            各窗通知中心 PendingIngestSection（主动拉取 list_pending_ingest_plans）
                                          │ 逐条勾选 / 改学期参数（IngestPlanEditor）
                                          │ 点「同意」
                                          ▼
                             invoke `apply_ingest_plan`（Rust 定向主小组件窗）
                                          │ emit `ingest:apply`
                                          ▼
                             ScheduleIngestHost（主小组件窗，唯一写者）
                                          │ domain 契约 zod 复核 + 归一化
                                          ▼
                                   ingest-writer（复用各组件既有写路径）
                                     ├─ course   → 课程表小组件激活方案（整表覆盖）
                                     ├─ event    → 日历小组件 localStorage 事件表（去重 append）
                                     └─ deadline → app-store.addDeadline
                                          │ emit `ingest:commit` 回执
                                          ▼
                                   schedule_ingest（记录处置结果，供轮询）

点「不同意」：不落盘，直接 emit `ingest:commit { status:"discarded" }`。

外部 Agent ──POST /api/ingest/commit { planId }──▶ 202 待确认 / 200 已完结 / 410 过期
```

**为什么不弹模态框**：桌面层是**沉底 + 点击穿透**窗口，模态层画在里面既看不见也点不到（实机验证过）。确认入口因此改到**通知中心**——草稿当一条待确认消息出现，与「来了条消息」的既有去处合一，且留档可见、可回头再处理。

## §3 接入面

- **协议**：HTTP/1.1，只认 `POST`（其余 405）——例外是两个只读自描述端点 `GET /api/ingest/schema` 与 `GET /api/ingest/guide`；未知路径 404；只绑 `127.0.0.1`（Host 非回环 403；Origin 存在时非回环 403）。
- **鉴权**：`Authorization: Bearer <token>`，token 为 64 位 hex，进程启动时生成并写入 `<appdata>/push-token`（随进程重启轮换）。比对为常量时间实现。
- **端口**：默认 `47310`，走设置镜像 `notifications.pushPort`（1–65535，越界回默认）。
- **开关**：需 `notifications.pushEnabled`（回环服务本身）与 `notifications.ingestEnabled`（摄取端点）**同时**开启。两者都默认关；关态下摄取端点回 `403 {"ok":false,"error":"ingest disabled"}`，不泄漏路由以外的信息。
- **限额**：请求头 ≤ 8KB；Body：`/api/ingest/plan` ≤ 1MB（`INGEST_BODY_LIMIT`），其余端点 ≤ 64KB，超限 413。任何分支都保证先回响应再关连接。
- **自描述端点**（两个，分工互补，都是只读 GET、无请求体、同受 token / Host / Origin 校验与摄取开关门控）：
  - `GET /api/ingest/schema` 回批次形状的 JSON Schema（编译期嵌入 `docs/specs/ingest-schema.json`，与前端 zod 契约同源同文件；前端 `schedule-ingest.test.ts` 用同一份文件做一致性校验）——回答**「字段长什么样」**。
  - `GET /api/ingest/guide` 回接入说明 markdown（编译期嵌入 `docs/specs/ingest-guide.md`，`Content-Type: text/markdown`）——回答**「整条链路怎么用」**：token 在哪个文件、端点清单、投递 / 轮询流程、错误码对照、硬约束。Rust 侧 `schedule_ingest.rs` 有用例断言该文件没退化成残篇（覆盖 token 文件名、四个端点、默认端口、三类条目与「写入须人工确认」）。
  - 合起来的意义：外部 Agent 只凭**「端口 + token 文件」**两个信息就能自助接入（先拉 guide 看怎么用、再拉 schema 定字段），用户不必把规格或提示词人工塞进 Agent 的上下文。

## §4 输入形态与 JSON Schema

### §4.1 批次信封

```jsonc
{
  "version": 1, // 必填，必须为 1
  "source": "agent:my-cli", // 必填，非空，≤100 字符（来源标识，回显用）
  "batchId": "2026-10-10-a", // 必填，非空，≤200 字符（幂等键，见 §6）
  "timezone": "Asia/Shanghai", // 必填，非空，≤64 字符，必须是有效 IANA 时区名
  "timetable": {
    // 可选；含 kind:"course" 条目时必填
    "semesterStart": "2026-09-07", // yyyy-mm-dd，且必须是周一
    "totalWeeks": 16 // 整数 1–60
  },
  "items": [/* 见 §4.2，至少 1 条 */]
}
```

- 顶层为 **strict object**：出现未列出的字段 → 整批拒绝（不静默忽略）。
- `timetable.semesterStart` 必须是**周一**：它是「第 N 周」周号的锚点，不是周一会让整学期周号整体偏移——宁可整批拒绝，不做静默吸附。

### §4.2 条目（`items[]`，三类判别联合，按 `kind` 区分）

**course（课程）**

```jsonc
{
  "kind": "course",
  "name": "高等数学", // 必填，1–300 字符
  "day": 1, // 整数 1–7（1=周一）
  "startSection": 1, // 整数 1–30
  "endSection": 2, // 整数 1–30，且必须 ≥ startSection
  "weeks": [1, 2, 3, 5, 7], // 绝对周号数组，1–60；缺省 [] = 每周生效
  "weeksLabel": "1-3,5,7周", // 可选，展示用原文；缺省 ""
  "location": "教三 201", // 可选；缺省 ""
  "teacher": "张老师" // 可选；缺省 ""
}
```

`weeks` 由前端归一化为**去重 + 升序**（保持绝对周号语义，不做区间压缩）。

**event（日历事件）**

```jsonc
{
  "kind": "event",
  "title": "组会", // 必填，1–300 字符
  "date": "2026-10-12", // 必填，yyyy-mm-dd，且必须是真实存在的日期
  "startTime": "14:00", // 必填，HH:MM（24 小时制）
  "endTime": "15:30", // 可选，HH:MM；缺省 "" = 展示层默认时长
  "location": "", // 可选；缺省 ""
  "repeat": "none", // none|daily|weekly|monthly|yearly；缺省 "none"
  "note": "" // 可选；缺省 ""
}
```

**deadline（截止日期）**

```jsonc
{
  "kind": "deadline",
  "title": "交实验报告", // 必填，1–300 字符
  "dueAt": "2026-10-15T23:59:00+08:00", // 必填，RFC3339 且**必须带时区偏移**
  "repeat": "none" // none|daily|weekly|monthly|yearly；缺省 "none"
}
```

**条目约束**：

- 每个条目同样是 strict object，出现未知字段 → **该条**被拒（不影响其余条目）。
- `dueAt` 必须自带偏移：Agent **不得自造「当前时间」**——拿不到可信的本地时刻时，宁可不投递该条，也不要用近似值污染用户的截止提醒。
- 各条目的枚举白名单、日期是否存在、节次范围等**语义**校验，一律由前端契约判定（单一事实来源），Rust 只校验信封。

### §4.3 校验分工（为何是两级）

| 层级     | 判定方        | 覆盖                                                                     | 失败后果                          |
| -------- | ------------- | ------------------------------------------------------------------------ | --------------------------------- |
| 信封     | Rust          | version / 必填 / 类型 / 顶层未知字段 / 「含 course 则 timetable 必填」   | 整批 400（`error` 为首个原因）    |
| 条目     | 前端 zod 契约 | 三类条目的字段约束、枚举、日期、节次范围、时区名                         | 该条进 `rejected`，其余照常进预览 |
| 批次语义 | 前端 zod 契约 | `timezone` 有效性、`semesterStart` 是否周一、含 course 时 timetable 存在 | 整批 `rejected` 回执              |

**单一事实来源**：条目级与批次语义校验只在前端 `src/domain/schedule-ingest.ts` 实现一次；Rust 不重复实现，避免两份校验各改各的而漂移。

## §5 Vela 侧消费流程

1. **草稿进通知中心**。Rust 把 `ingest:plan` 定向投给 settings 与**全部 widget-\* 窗口**（通知中心小组件 / dock 面板可能挂在任意一块屏；载荷含课表内容，故不投 web-preview 等远程页 webview）。
   - **主动拉取**：通知中心的 `PendingIngestSection` 打开时调 `list_pending_ingest_plans` 拉清单——不能只等事件，草稿到达那一刻通知中心很可能压根没开（应用常态是「托盘 + 桌面层」），事件无人接收就永远看不到待确认项。事件只在窗口开着时用来即时刷新。
   - **到达提示**：主小组件窗的 `ScheduleIngestHost` 收 `ingest:plan` 弹一条 toast「收到一批外部日程，在通知中心确认」。提示只有这一窗消费（`App.tsx` 按 `usePrimaryWidgetWindow()` 挂载），不担心多窗重复弹。
2. **可编辑清单**（`IngestPlanEditor`）：按 course / event / deadline 三类分组；逐条勾选剔除、全选；含 course 时展示可改的「第一周周一 / 总周数」并明示「将覆盖当前课表」；未识别条目分区如实列出（分类 + 下标）。**本组件不碰存储、不提交**（纯受控）。
   - 批次级校验失败（zod 整批拒绝）的草稿没有可写内容，卡片只给「不同意」。
3. **同意 / 不同意**（`pending-ingest.ts`）：
   - **同意** → `invoke apply_ingest_plan`：把用户改过的最终条目交给 Rust，Rust 定向投给**主小组件窗**（唯一写者，见第 4 步）。返回 `false`（无 widget 窗可落盘）时提示用户并**保留草稿**，不让它静默消失；
   - **不同意** → 不落盘，直接 `emit ingest:commit { status:"discarded" }` 释放计划。
4. **唯一写者 = 主小组件窗**（`ScheduleIngestHost` 消费 `ingest:apply`）：
   - `course` 批次是**整表覆盖**语义，多窗并发落盘会互相覆盖同一份课表；通知中心可能同时开在多块屏的窗口里，故写者固定为现存 widget-\* 中槽位最小的那一窗（Rust `primary_widget_label`，不是写死的 `widget-0`——槽位映射里可能没有 slot 0）；
   - 落盘载荷跨了一次 JSON 往返，仍按同一份 zod 契约复核（`applyPayloadToBatch` + `parseIngestBatch`，口径唯一）。
5. **落盘**（`ingest-writer.applyIngestItems`）：复用各组件既有写路径，不新开存储通道。
   - course → 课程表小组件激活方案的 `data`（`saveWidgetConfig`，同窗经 CHANGE_EVENT 即时重读，跨窗由既有 `sync:widget-config` 广播）；
   - event → 日历小组件 localStorage 事件表（`appendCalendarEvents`，经 `normalizeCalendarEvent` 与手工/ICS 同口径，写盘后广播 `CALENDAR_EXTERNAL_WRITE_EVENT` 让日历重读）；
   - deadline → `app-store.addDeadline`（写穿由 store 负责）。
   - 目标小组件不存在时就地补建（否则「让 Agent 配好我的课表」在空画布上无法落地）。
6. **回执**：无论同意 / 不同意 / 失败，都 `emit ingest:commit { planId, batchId, status, written, skipped, error }`；Rust 记录处置结果，供 `/api/ingest/commit` 轮询。

`status` 取值：`committed`（已写入）/ `discarded`（用户取消，整批丢弃）/ `rejected`（批次级失败或落盘首个错误）。

## §6 失败回退策略

| 情形                                                               | 处置                                                                                                   | 调用方可见结果                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| 未开推送 / 未开摄取开关                                            | 直接 403                                                                                               | `{"ok":false,"error":"ingest disabled"}`    |
| Host / Origin 非回环、token 不符                                   | 403 / 401                                                                                              | 对应错误体                                  |
| 非 POST / 未知路径 / Body 超限                                     | 405 / 404 / 413                                                                                        | 对应状态码                                  |
| 信封非法（缺字段 / 未知字段 / version≠1 / 含 course 无 timetable） | 整批 400，`error` 为首个校验原因                                                                       | 400 + 原因                                  |
| 批次语义非法（时区名无效 / semesterStart 非周一）                  | 前端整批拒绝                                                                                           | 202 → 200 `status:"rejected"` + `error`     |
| 个别条目非法                                                       | 该条进 `rejected` 清单（分区展示），其余照常进预览                                                     | 200 `written/skipped`，`skipped` 含被剔条目 |
| 用户在预览里取消                                                   | 整批丢弃，不写入                                                                                       | 200 `status:"discarded"`                    |
| 落盘首个错误（写盘异常等）                                         | 已写入的保留，其余计 `skipped`，`error` 记首个原因                                                     | 200 `status:"rejected"` + `error`           |
| 重复提交同一 `batchId`                                             | 幂等：复用同一计划；已完结的重投直接回放结果                                                           | 200（`reused:true`）或直接回放 `outcome`    |
| 无窗口消费（主屏未开 / 已关）                                      | 计划 TTL 24h 到期作废，**不写入**                                                                      | `/api/ingest/commit` 返回 410               |
| 计划表溢出（> 64）                                                 | 优先丢最早的**未完结**计划；已完结计划在保留期内不参与容量淘汰（幂等回放依据），`batchId` 索引同步清出 | 旧 planId → 410                             |

**重启语义**：计划表是进程内存（R10-P3 明示）——应用重启后全部未决草稿作废（轮询方得 410），需要重新投递；已完结结果同样不跨重启。

**超限分批**：Body 超 1MB 时调用方应自行分批投递，每批一个独立 `batchId`——同一份课表的多个批次请勿拆分（course 是整表覆盖，后批会覆盖前批）；拆分应发生在**语义独立**的单元之间（如不同学期）。

## §7 安全与开关约束

1. **仅回环**：服务只绑 `127.0.0.1`，Host / Origin 双重校验，局域网与远程不可达。
2. **Bearer token**：token 随进程轮换并落盘供本机工具读取；比对常量时间，未认证请求不泄漏任何业务分支信息。
3. **摄取独立门控**：`ingestEnabled` 与 `pushEnabled` 分离且默认关——摄取能写用户数据，风险高于 `notify`，不允许「开了推送就顺带开了摄取」。
4. **两阶段提交**：Rust 只保管待确认计划，**绝不落盘**；写入一律由前端在人工确认后执行（course / event 的权威源在前端 localStorage，Rust 直写镜像会被下一次 hydrate 覆盖，也破坏单一事实来源）。
5. **审计日志**：登记 / 重投 / 回执 / 过期均有 `log::info` / `log::warn` 记录。

## §8 可复用命令清单

token 取值：`<appdata>/push-token` 首行（Windows 通常为 `%APPDATA%\com.cleanroom.focusdesk\push-token`，以实际 `app_data_dir` 为准；R10-P3 修正此前误写的 com.vela.app）。端口以设置页显示为准，下文用 `47310`。

```bash
# 0) 读 token（示例：PowerShell）
$TOKEN = (Get-Content "$env:APPDATA\com.cleanroom.focusdesk\push-token" -TotalCount 1).Trim()

# 1) 投递一批草稿（课程 + 日程 + 截止日期混装）
curl -X POST "http://127.0.0.1:47310/api/ingest/plan" `
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" `
  -d '{
    "version": 1,
    "source": "agent:my-cli",
    "batchId": "2026-10-10-fall-timetable",
    "timezone": "Asia/Shanghai",
    "timetable": { "semesterStart": "2026-09-07", "totalWeeks": 16 },
    "items": [
      { "kind": "course", "name": "高等数学", "day": 1, "startSection": 1, "endSection": 2, "weeks": [1,2,3,4,5,6,7,8] },
      { "kind": "event", "title": "组会", "date": "2026-10-12", "startTime": "14:00", "endTime": "15:30" },
      { "kind": "deadline", "title": "交实验报告", "dueAt": "2026-10-15T23:59:00+08:00" }
    ]
  }'
# → 200 {"ok":true,"planId":"<id>","batchId":"...","reused":false,"expiresAt":<epoch ms>}
# 用户在通知中心待确认卡上点「同意」后，才会真正写入本地。

# 2) 轮询处置结果（用上一步的 planId）
curl -X POST "http://127.0.0.1:47310/api/ingest/commit" `
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" `
  -d '{"planId":"<id>"}'
# → 202 {"ok":true,"status":"pending",...}                      仍在等用户确认
# → 200 {"ok":true,"status":"committed","written":3,"skipped":0,"error":""}
# → 410 {"ok":false,"error":"unknown or expired planId"}        计划过期（TTL 24h）

# 3) 幂等重投：同 batchId 再投一次不会新建计划
#    → 200 {"ok":true,"planId":"<同一 id>","reused":true}
```

**轮询建议**：`planId` 的有效期 24h（待确认与已完结同长——已完结保留期不得短于待确认期，否则「410 → 重投」会把已消费的批次复活成新草稿）；建议 1–2s 间隔轮询，超时（410）即放弃并提示用户重投。

## §9 校验与门禁

| 层   | 位置                                                    | 覆盖                                                                |
| ---- | ------------------------------------------------------- | ------------------------------------------------------------------- |
| 契约 | `src/domain/schedule-ingest.ts`                         | zod schema、`parseIngestBatch`、`normalizeWeeks`、`isValidTimeZone` |
| 接收 | `src-tauri/src/schedule_ingest.rs`                      | 计划保管、TTL、容量、幂等、回执监听（`cargo test` 覆盖）            |
| 路由 | `src-tauri/src/push_server.rs`                          | 鉴权 / 路由 / 限额 / 信封校验 / 响应码（表驱动测试覆盖）            |
| 消费 | `src/features/ingest/*`                                 | 宿主排队与回执、确认弹层、落盘层                                    |
| 设置 | `src/features/settings/configs/notification-center.tsx` | `ingestEnabled` 开关（随推送开关展开）                              |
| 文档 | `docs/API.md` §4b / §12                                 | 端点与 `ingest:plan` / `ingest:commit` 事件登记                     |

改动本链路后应至少跑：`npm run check`（tsc）、`npm run lint:i18n`、`npm run lint:layering`、`npm run lint:api`、`npm test`，以及 `src-tauri` 下的 `cargo test --lib`；全量门禁走 `npm run ci:local`。
