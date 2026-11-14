# Vela ← Todoist 单向镜像规格

> 版本：v1 ｜ 日期：2026-10-15 ｜ 状态：已落地（单向镜像 + 双向写回；2026-10-24 复核，命令面见 `docs/API.md` §8a）
> 关联：`docs/specs/schedule-ingest.md`（摄取管道）、`docs/specs/ingest-schema.json`（批次契约）、`docs/specs/ingest-guide.md`（外部接入说明）

## 0. 结论

- Todoist **有** webhook（`item:added` / `item:updated` / `item:completed` / `item:uncompleted` / `item:deleted` 等），但回调 URL 必须是**公网可达的 HTTPS** 端点（配在 App Management Console），且只对经该 app OAuth 授权的账号生效（app 创建者自己的账号也要走一遍 OAuth），用 client_secret 做 HMAC-SHA256 验签。Vela 是本机桌面应用，唯一入站端口只听 127.0.0.1（push_server D-2 设计）——**没有公网端点，webhook 不可用**。Todoist 官方自己也建议 webhook 只当通知、配轮询兜底（投递不保证有序、不保证送达）。
- 因此 Todoist → Vela **只能轮询拉取**。反向 Vela → Todoist 的写接口（`POST /api/v1/tasks`、`/tasks/{id}/close`、`/reopen`）齐全——**已于 2026-10-15 落地，见 `docs/specs/todoist-writeback.md`**（A/B/C 三档：新建回写、勾选回写、改名/删除回传 + sync_token 增量 + 冲突仲裁）。
- **本期实现对拉取端点的修正**：原计划用 REST `GET /api/v1/tasks`，但它只回 active 任务，**「完成」与「删除」无法区分**——勾选回传后任务移出 active，下一轮拉取会把它当删除，用户刚勾的行凭空消失。故已切到 sync API（`POST /sync` + `is_deleted` 墓碑 + `sync_token` 增量）。本文档 §3 描述的 `GET /tasks` 分页实现已被写回阶段的 sync 实现取代，`fetch_all_tasks` 仅保留供 token 连接测试使用。
- 限流测算：REST v1 约 450–1000 次/15 分钟/用户（不同资料口径不一，按最保守 450 计）。60s 轮询 = 15 次/15 分钟 ≈ 3.3%；30s = 30 次 ≈ 6.7%。**轮询成本可忽略**，且本镜像单账号单线程，不可能触顶。
- 认证用**个人 API token**（Todoist 设置 → Integrations → Developer 获取，不过期），不走 OAuth app——新注册 app 的 access token 1 小时过期 + refresh token 轮换，对单机单人场景是纯负担。
- 落地形态：**复用既有 ingest 摄取管道**，新增 `kind: "task"` 条目类型；人工确认门做成设置开关（默认开）。

### 已拍板决策（2026-10-15）

1. **镜像范围 = 全部 active 任务**（含无截止日的 inbox 任务）。日期过滤等展示策略后置——接口层先做全，用不用以后再说。
2. **覆盖策略做成设置项** `todoistConflictPolicy`：`poll-wins`（轮询权威，本地勾选/编辑被下一轮覆盖，默认）与 `local-wins`（本地修改优先保留，镜像跳过覆盖被本地改过的行）。两种策略的行为差异见 §4。

## 1. 数据流

```
settings（todoistEnabled / todoistIntervalSec / todoistConfirmGate / token）
  │ 设置镜像（≤2s 监视线程，同 push_server read_config 模式）
  ▼
todoist.rs 轮询线程（std thread + reqwest blocking，15s 超时）
  │ GET https://api.todoist.com/api/v1/tasks?limit=200（Bearer，next_cursor 翻页）
  │ 映射为 Task 形状：本地 id = "todoist:" + <todoist task id>
  ▼
  ├─ confirmGate = ON ：schedule_ingest::register(env) + emit ingest:plan
  │      → 通知中心待确认（可逐条剔除）→ 用户同意 → emit ingest:apply
  └─ confirmGate = OFF：直接 emit ingest:apply（全量条目）
                        │
                        ▼
              ingest-writer.ts :: writeTasks（前端，主小组件窗执行）
                 upsert / delete 对账 → app-store 动作（SQLite 写穿 + sync:app 跨窗同步）
                        ▼
              今日待办小组件 / 速记窗即时可见
```

关键复用点：`ingest:apply` 事件通道对两种门模式完全相同——门开时由 `apply_ingest_plan` 命令在用户确认后发射，门关时由轮询线程直接发射。前端 writer 不关心事件来源，确认门因此只是"apply 之前要不要过人"。

## 2. ingest 契约扩展：kind: "task"

三层同源改动（缺一不可，`schedule-ingest.test.ts` 有一致性用例把关）：

1. `docs/specs/ingest-schema.json`：`items.oneOf` 加第四支（`additionalProperties: false`）：
   - `kind: "task"`（const）
   - `title`（1–300 字符）
   - `externalId`（Todoist 任务 id，镜像稳定键）
   - `dueAt?`（ISO 字符串；空 = 无截止）
   - `priority?`（0–3）
   - `completed?`（bool，默认 false）
   - `tags?`（字符串数组）
2. `src/domain/schedule-ingest.ts`：加 `TaskItemSchema`，并入 `IngestItemSchema` 的 discriminatedUnion
3. `src/features/ingest/ingest-writer.ts`：加 `writeTasks`（见 §4）

Rust 侧**零改动**：条目级校验的单一事实来源是前端 zod，`push_server` / `schedule_ingest` 只做信封校验与透传（既有设计，`schedule_ingest.rs` 模块注释明示）。`GET /api/v1/tasks` 只回 active 任务，故快照条目的 `completed` 实际恒为 false——该字段保留是为了表达"Todoist 侧的未完成权威态"（覆盖本地勾选，见 §4 单向边界）。

## 3. 轮询线程（src-tauri/src/todoist.rs，新增 ~250 行 + 测试）

- 生命周期复刻 push_server 监视线程：约每 2s 读一次设置镜像；`todoistEnabled && token 就绪` → 进入轮询循环，否则空闲睡眠。关开关 / 清 token 即停，无独立命令面。
- 循环内睡眠按 1s 粒度检查启停（heartbeat Condvar 同款思路，关停不必等满一个间隔）；到达 `next_poll_at` 才发请求，间隔每次循环从设置重读（改间隔下次生效）。首次启用立即 poll 一次。
- HTTP：reqwest blocking（依赖已在，native-tls），Bearer 头，15s 超时；分页 `limit=200` + `next_cursor` 翻到底。
- 状态：`TodoistState { last_poll_at, task_count, last_error }`（Mutex 持有），IPC `todoist_sync_status` 供设置页状态行读取。
- token 存取：**复刻 email.rs C-5**——DPAPI（CryptProtectData，当前用户 scope）加密后入 settings KV（键 `todoist:token`，`dpapi:` base64 前缀）；IPC `save_todoist_token` / `load_todoist_token`（回掩码，明文绝不回前端）/ `test_todoist_token`（打一次 `GET /tasks?limit=1` 验证）。token **不进** settings-store localStorage——它与 IMAP 密码同级别。评估：email.rs 的 DPAPI helper 目前私有，倾向提取 `dpapi.rs` 小模块供两处复用，而非复制 60 行。
- 日志铁律：token 值绝不写日志（同 push token）。

## 4. 镜像语义（writeTasks，单向的核心规则）

| 场景                                                                        | 动作                                                                                         |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 快照条目本地不存在（id = `todoist:<id>`）                                   | `upsertTask` 插入                                                                            |
| 已存在且 title/dueAt/priority/tags/completed 有异                           | `upsertTask` 更新（completed 差异也走 upsert，不走 toggleTask——toggle 的语义是用户手动勾选） |
| 本地 `todoist:` 前缀任务不在快照中（Todoist 侧删除；已完成实例移出 active） | `deleteTask`                                                                                 |
| 本地无 `todoist:` 前缀的任务                                                | **绝不触碰**（镜像只管辖自己前缀的行）                                                       |

- `upsertTask`：新增 store 动作 + `upsert_task` IPC（`INSERT … ON CONFLICT(id) DO UPDATE`），走既有 writeThrough / 广播模式，保证 sync:app 跨窗同步与浏览器模式（localStorage 适配器）双通道可用。比给 `addTask` 加 id 参数更贴合镜像语义，且不动现有命令契约。
- 字段映射：`content → title`；`due → dueAt`（due 对象 / 字符串归一化为 ISO，实现时定）；Todoist priority 1–4 → 本地 0–3（4→3、3→2、2→1、1→0）；`labels → tags`；tags 恒附加 `"Todoist"` 供 UI 区分来源。
- **覆盖策略**（`todoistConflictPolicy`，默认 `poll-wins`）：
  - `poll-wins`：上表即全部行为，Todoist 状态无条件覆盖本地。
  - `local-wins`：写前比较「本地行 vs 上一次成功镜像的基线快照」（基线 = 上一轮全量 poll 落地后的条目集合，存 localStorage 键 `todoist:lastMirror`）。本地行与基线一致（用户没动过）→ 正常 upsert；本地行被改过（标题/勾选/截止任一不同）而 Todoist 侧同项也有变化 → **跳过该行**（保留本地），仅在 Todoist 侧无变化时把本地改动视为最终态。基线每轮成功落地后更新。删除对账同理：本地被改过的行即使从快照消失也不删。
  - 策略只影响「本地改过」的行；两策略对未改动行行为完全一致。
- **删除对账的安全规则**：仅当本批次 = 全量快照时执行删除（confirmGate=OFF 恒真；confirmGate=ON 时若用户在通知中心剔除了任何条目，该轮只 upsert 不删除——"剔除"不代表"这些该删"）。
- **关→开 = 全新同步**：开关从关切到开（或进程内首次启用）时清空上一拍快照，下轮对 Todoist 全量重投。既是直觉语义，也是「上一轮投递成功但前端落盘失败、快照已推进」卡死状态的恢复手段（关一下再开即可重放；重启同效）。
- confirmGate=ON 的批次：`batchId = "todoist:mirror"`（稳定键）。计划待确认期间同 batchId 重投幂等回放（`schedule_ingest::register_in`：同批返回原计划、不更新条目）——用户处理完当前批次前，通知中心只有一条 Todoist 计划；处理完（同意/丢弃）后下一轮 poll 以新 diff 重新登记。diff 为空（无增删改）则不登记，不打扰。
- 丢弃非粘性：用户丢弃后，下一轮 diff 仍包含这些条目（镜像忠实于 Todoist 现状）。
- **单向边界**（UI 必须明示）：本地对 `todoist:` 任务的勾选/编辑，会被下一轮 poll 的 Todoist 状态覆盖——**该边界已于 2026-10-15 解除**：写回阶段（`todoist-writeback.md`）落地后，勾选与改名会回传 Todoist，且拉取端切到 sync API 以区分「完成」与「删除」（墓碑消歧）。覆盖策略（poll-wins / local-wins）的仲裁语义不变。

## 5. 设置面（连接页新增「Todoist」区，复刻 EmailConfig 模式）

新开 `src/features/settings/configs/todoist.tsx`（或并入 connect.tsx），复用 `SettingToggleRow` / `Segmented` / `M3Slider` / 行内提示等既有组件：

| 控件                                       | 设置键（notifications 切片）                          | 默认        |
| ------------------------------------------ | ----------------------------------------------------- | ----------- |
| 启用 Todoist 同步                          | `todoistEnabled`                                      | false       |
| 轮询间隔                                   | `todoistIntervalSec`（钳 30–600）                     | 60          |
| 人工确认门                                 | `todoistConfirmGate`                                  | true        |
| 覆盖策略                                   | `todoistConflictPolicy`（`poll-wins` / `local-wins`） | `poll-wins` |
| API token（密码式输入 + 测试连接按钮）     | 不走 settings-store，Rust KV DPAPI                    | —           |
| 状态行（上次同步时间 / 任务数 / 最近错误） | `todoist_sync_status` IPC                             | —           |

三个设置键的落地照 `pushEnabled` / `ingestEnabled` 三连：settings-store 类型声明 + `DEFAULT_NOTIFICATIONS` + sanitize；Rust 侧 todoist.rs 自带 read 函数（同款读设置镜像，不混入 PushConfig）。

## 6. 错误处理

- **401**：token 失效/填错 → 该轮记 last_error，暂停后续 poll（线程保留），设置页红字引导重新填 token。
- **429**：尊重 `Retry-After`；正常轮询不可能触发（预算占用约 3%）。
- **网络失败 / 超时 / 5xx**：指数退避 30s→60s→120s→300s 封顶，线程不休眠退出；网络恢复后下一轮自然续上。
- 拉取成功但 diff 为空：正常轮转，无事件、无打扰。

## 7. 改动文件清单

Rust（新增 `src-tauri/src/todoist.rs`）：

- 轮询线程 + 设置监听 + TodoistState + 退避
- DPAPI 加解密（或提取 `dpapi.rs` 公共模块，见 §3）
- IPC：`save_todoist_token` / `load_todoist_token` / `test_todoist_token` / `todoist_sync_status` / `upsert_task`
- `lib.rs`：mod 声明 + `generate_handler!` 注册 + setup 起线程
- `docs/API.md` 对账（`npm run lint:api` 机器门禁）

前端：

- `src/domain/schedule-ingest.ts`：TaskItemSchema + 归一化
- `docs/specs/ingest-schema.json`：task 分支
- `src/features/ingest/ingest-writer.ts`：writeTasks（upsert/delete 对账 + 安全删除规则）
- `src/features/ingest/IngestPlanEditor.tsx`：task 行渲染（标题 + 截止 + 来源）
- `src/features/settings/configs/todoist.tsx`（新）：设置区
- `src/store/settings-store.ts`：三键 + 默认 + sanitize；`src/store/app-store.ts`：upsertTask 动作
- `src/i18n.ts`：中英文案
- 测试：`schedule-ingest.test.ts` 一致性用例、writeTasks 对账单测（增/改/删/有剔除跳删除四路径）、todoist.rs 映射与退避单测

## 8. 工作量估算

Rust 1.5–2 人日 ｜ ingest 契约 + writer 1 人日 ｜ 设置 UI 0.5–1 人日 ｜ 测试 0.5–1 人日 ｜ **合计约 3.5–4.5 人日**

## 9. 本期明确不做

- 双向写回（Vela → Todoist 的创建/勾选/删除）
- webhook（公网端点不可行；且官方建议轮询兜底）
- Todoist completed 历史（只镜像 active；`GET /tasks/completed` 留给二期）
- 项目 / 分区结构映射（只取任务级字段）
- 多账号

## 10. 已定问题（2026-10-15 评审）

1. ~~显示范围~~ → **全量镜像**：active 任务一律入镜（含无截止日），展示层过滤后置。
2. ~~覆盖策略~~ → **可设置**：`todoistConflictPolicy`（`poll-wins` 默认 / `local-wins`），行为见 §4。
