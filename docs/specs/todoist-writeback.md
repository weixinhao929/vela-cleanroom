# Vela ⇄ Todoist 双向同步：写回规格

> 版本：v1 ｜ 日期：2026-10-15 ｜ 状态：已落地（A/B/C 三档；2026-10-24 复核，命令面见 `docs/API.md` §8a）
> 上游：`docs/specs/todoist-mirror.md`（单向镜像，已落地于 69f5a92）
> 本文档描述**反方向**（Vela → Todoist）的写回，按 A/B/C 三档递进交付。

## 0. 结论先行

写回代码全部落在 Rust 侧 `todoist.rs`，沿用已有的 DPAPI token 与写队列思路。理由：

1. **token 不能出 Rust**。已在 settings KV 的 DPAPI 密文里，前端只拿得到掩码。写请求若由前端编排，等于把明文 token 交给 5 个以上入口（速记窗、托盘、任务面板、日历源、任务看板、命令行）。
2. **入口分散**。实测 `addTask/toggleTask/deleteTask` 的调用点横跨 6 个文件（`TodayTasksPanel` / `tray-events` / `palette-payload` / `TaskOverview` / `TodayOverviewWidget` / `use-calendar-sources`）。前端各自编排 HTTP 意味着 6 份重试/退避/去重逻辑，而它们必须口径一致才不会互相打架。
3. **幂等与配额只能在服务端保证**。sync 命令的 uuid 幂等、429 共享配额退避都需要跨入口的单一裁决点。

前端只做一件事：**把用户动作翻译成一条 `WriteOp` 投进 Rust 队列**（`todoist_queue_write` IPC，fire-and-forget）。这不是「前端编排 HTTP」——前端不知道 token、不发请求、不处理重试。

### 0.1 一个必须先解决的前置问题（改变了原定档位设计）

原计划 A 档「只推新建」可以在现有 REST 拉取上直接加。但**档 B（勾选回写）不能**，原因：

> 现有轮询走 `GET /api/v1/tasks`，该端点只返回 **active** 任务。任务在 Todoist 侧完成后即移出 active 集合。

于是勾选回传后会发生这样的循环：

```
用户在 Vela 勾选 → close 推给 Todoist → 任务移出 active
下一轮轮询 → GET /tasks 不含该任务 → diff 判为「消失」
→ removed 标记 → writeTasks 删除本地行 → 用户刚勾的行凭空消失
```

这不是「完成 vs 删除」的措辞问题，而是**数据丢失**。要正确处理，必须能区分两者：

| Todoist 侧动作     | REST `GET /tasks`                  | sync API（`items` + `is_deleted`） |
| ------------------ | ---------------------------------- | ---------------------------------- |
| 完成任务（非周期） | 从 active 消失（**无法区分删除**） | `is_deleted: true` 墓碑            |
| 删除任务           | 从 active 消失（同上）             | `is_deleted: true` 墓碑            |

两者在 sync 里同样是墓碑，但语义由**本地状态**消歧：本地行已勾选 → 墓碑即「完成」，保留行并置 completed；本地行未勾选 → 墓碑即「远端删除」，走删除对账。这是本地-wins 基线机制的自然延伸，不需要新概念。

**因此实现顺序调整为：**

1. **档 0（前置）**：轮询端点从 REST `GET /tasks` 切到 sync `POST /sync`，用 `sync_token` 做增量 + `is_deleted` 做墓碑。这是档 B/C 的地基，不做则 B/C 都会造成数据丢失。
2. 档 A → 档 B → 档 C 原序推进。

sync API 的官方口径（已核实）：任务资源类型为 `items`；首次 `sync_token=*` 全量，之后带上次 token 增量；响应含 `items` / `full_sync` / `sync_token`；写命令走 `commands` 数组，每条带顶层 `uuid`（幂等 + 结果关联）与可选 `temp_id`（同批次内引用新建资源，响应 `temp_id_mapping` 给出真实 id）。

## 1. 数据流

```
                     ┌─────────────────── Rust 侧（唯一持有 token） ───────────────────┐
                     │                                                              │
 轮询线程 ──── POST /sync (sync_token 增量) ──→ items[] ──→ 墓碑消歧 ──→ diff          │
                     │                                            │                     │
                     │                                     MirrorItem 批             │
                     │                                            ↓                     │
                     │              schedule_ingest::register / emit_apply              │
                     └──────────────────────────┬───────────────────────────────────┘
                                                ↓
                     ┌──────────── Rust 侧写队列（另一线程，与轮询互不阻塞）───────────┐
 用户动作 ──→ 前端 store 拦截 ──→ todoist_queue_write(WriteOp) ──→ VecDeque 积压      │
                                                ↓                                    │
                     批取出队（≤N 条/批）──→ POST /sync (commands[], uuid 幂等)        │
                                                ↓                                    │
                     逐条查 sync_status → 成功则写 task_external_refs（正向映射）      │
                                                ↓                                    │
                     429/5xx → 指数退避重排队尾（不丢、不阻塞轮询）                    │
                     └──────────────────────────────────────────────────────────────┘
```

两条线程**共享同一个 token 读取路径**（DPAPI），但各持有独立的退避计数——写侧连续失败不该拖慢读侧，反之亦然。配额是共享的（同一 token 1000 次/15 分钟），故 429 时**两边都要退**，用一个共享的 `rate_limit_until: Mutex<Instant>` 闸门实现（见 §4.3）。

## 2. 数据模型

### 2.1 task_external_refs（新增表，migration v12）

单向镜像只有**反向**映射：本地 id 内嵌 `todoist:<id>`。写回需要**正向**映射：本地随机 id（`uid()`）→ Todoist id。

```sql
CREATE TABLE IF NOT EXISTS task_external_refs (
    local_id     TEXT PRIMARY KEY,
    source       TEXT NOT NULL,              -- 'todoist'
    external_id  TEXT NOT NULL,              -- Todoist 任务 id
    created_at   TEXT NOT NULL,
    UNIQUE (source, external_id)             -- 同一远端 id 不得被两个本地行映射
);
CREATE INDEX IF NOT EXISTS idx_task_external_refs_local ON task_external_refs(local_id);
```

`UNIQUE(source, external_id)` 是**防重放的关键**：两次推送同一本地行时，第二次插入会撞唯一约束，从而不会产生两个远端任务。

### 2.2 镜像行 vs 推上行（两种来源，语义不同）

|          | 镜像行（pull）                 | 推上行（push）                                     |
| -------- | ------------------------------ | -------------------------------------------------- |
| 本地 id  | `todoist:<ext>`（自带外部 id） | `uid()` 随机（靠表反查）                           |
| 表内记录 | 有（仅记映射，不需反查）       | 有（必须反查）                                     |
| 删除语义 | 远端墓碑 → 走删除对账          | 本地删 → 推 `item_delete`                          |
| UI 标签  | `Todoist`                      | `Todoist`（同标签，另加 ↩ 标记不可行，用 tooltip） |

**镜像行不需要新表也能拿到外部 id**（id 前缀即可），但为了统一的 `resolve_external_id()` 入口与「防重复推送」校验，两者都登记进表。

## 3. 写队列

```rust
struct WriteOp {
    kind: WriteKind,          // Create / Update / Close / Uncomplete / Delete
    local_id: String,         // 本地任务 id（幂等键 + 映射回填）
    external_id: Option<String>, // 非 Create 时必填（解析后）
    payload: Option<TaskPayload>, // Create 用：title / dueAt / priority / labels
    attempts: u32,            // 退避计数
}

enum WriteKind { Create, Update, Close, Uncomplete, Delete }
```

- **队列**：`Mutex<VecDeque<WriteOp>>` + Condvar，独立线程消费。容量上限 500，溢出时**丢弃最旧的 Close/Uncomplete**（幂等重放代价低，堆积无意义），保留 Create/Update/Delete（不可丢）。丢弃时 `log::warn!` + 状态行计数。
- **批处理**：每轮取最多 25 条（sync 端点单请求 25 命令是官方上限，保守取 20），合并为一次 `POST /sync`。
- **幂等**：`uuid = Uuid::new_v4()` 在**入队时**生成并随 op 存下，重试时复用同一 uuid。这是 sync 幂等的唯一凭据——网络超时后重发不会重复创建。**注意：`uuid` 必须在入队时生成，不能在发送时生成**（否则超时重试等于新命令）。
- **顺序保证**：同一 `local_id` 的 op 在队列内保持相对顺序。Create 必须在同行的 Update 之前——同键的后续 op 入队即`blocked = true`，由 `release_blocked(local_id)` 在 **Create 确认成功**后放行。两条实现约束：
  - **不能在取批时提前放行**。Create 发出 ≠ 成功；若提前放行，Create 失败被重排到队尾后，已放行的 Update 会在下一批抢先发出，而远端尚无该任务，`item_update`/`item_close` 必然失败。
  - **Create 被放弃时必须放行**（命令失败不重试 / 映射被别行占用 / 未返回 temp_id）——否则队列被永久挂死。这些路径各自显式调 `release_blocked`。
  - Create 的失败重试路径（`Err` → `requeue_or_drop`）**不**放行：它会重来，等它确认成功再放。
- **截止字段三态**（易错点）：Todoist 的 `item_update` **省略** due 字段 = 保留远端原值，故本地清空截止必须显式传 `due_datetime: null`，否则"Vela 里删了日期、Todoist 里还挂着"这类静默发散会长期存在。all-day（无 `T`）走 `due_date`，带时刻走 `due_datetime`——字段名写错会被当作无操作静默丢弃。Create 侧无截止则省略该字段。

## 4. 档 A：只推新建

### 4.1 拦截点

`app-store.ts` 的 `addTask` 动作。**不在 UI 组件里拦**——`addTask` 是唯一入口，`tray-events` / `palette-payload` / 速记窗全都走它。

```ts
// addTask 内，写入成功后（fire-and-forget，不阻塞 UI）
if (settings.notifications.todoistPushEnabled && !extra?.noPush) {
  void invoke("todoist_queue_write", { op: { kind: "create", localId: t.id, ... } });
}
```

- **开关**：`todoistPushEnabled`（默认 **false**）。默认关是硬要求——写回是外发动作，用户必须显式开启。
- **`upsertTask` 不推**：那是镜像落盘路径（ingest-writer 调用），推回去会与轮询打架。
- **`deleteMirrorRow` 不推**（P1 修复，与上一条对称）：镜像删除对账同样走 ingest 落盘路径，
  **绝不能投 delete**。理由不只是「与轮询打架」——`source` 是外部投递方完全可控的自由串，
  同时又是 task 条目的本地 id 前缀。外部批次冒用 `source:"todoist"` 时，其条目会落进真实
  镜像命名空间，与轮询写入的行无法区分；此时 `removed` 若经通用 `deleteTask` 触发
  `maybeQueueDelete`，在「写回总闸 + 删除闸都开 + 标签前缀为空 + 无基线（poll-wins 下基线
  表恒空 ⇒ 判『未被本地改过』）」的默认组合下四条件全过，会对用户**真实**的 Todoist 任务
  发出 delete op——而用户在确认卡上只看到一行「移除：xxx」。镜像删除的语义是
  「远端已把它移出 active 集合」，远端删除只由**用户手动删本地行**触发。
- **镜像来源行不推 Create**：id 带 `todoist:` 前缀的行本就有远端实体。
- **外部投递通道按新建口径推 Create**：`source !== "todoist"` 的 ingest `task` 条目
  语义是「用户委托创建的新待办」（区别于 Vela 自家轮询的镜像行），远端尚无实体，故按
  `addTask` 的口径外发。前提三缺一不可：①用户在确认卡逐条勾选；②`todoistPushEnabled`
  总闸 + 标签前缀过滤放行；③独立外发闸 `ingestPushToTodoist`（默认关）放行。已存在映射
  的重投由 `task_external_refs` 反查转 Update，不会重复建。**镜像通道恒不外发**——远端才是
  权威，往回推会与轮询成环（同一原则同时堵住了外部方冒名 `todoist` 的越权外发路径）。

### 4.2 成功后的映射回填

Create 成功 → 响应 `temp_id_mapping[temp_id] = <真实 id>` → 写 `task_external_refs`。**映射写入失败必须重试**，否则该行会永久成为「无映射的孤儿」：下次改它时无处可推。故 Create 的成功判定包含映射回填，回填失败则整条 op 重试（同 uuid，sync 幂等保证不会重复建任务）。

### 4.3 429 / 配额

写与轮询共用 token 配额（1000 次/15 分钟）。策略：

- 任一侧收到 429 → 写共享闸门 `rate_limit_until = now + Retry-After`（缺省 60s），两侧的下一跳都跳到该时刻之后。
- 闸门期间**不发任何 Todoist 请求**（轮询与写都等），避免惩罚性放大。
- 闸门是 `Mutex<Instant>` 单点，读侧每次发请求前检查一次即可。
- 设置页状态行展示「配额暂停至 HH:MM」。

### 4.4 批量导出的分批

一次 `POST /sync` 最多 25 命令。批量场景（如导入 500 条课程任务）会积压 500 条 op → 队列按 20/批消费，约 25 个请求 ≈ 配额 2.5%。加上 4.3 的闸门，不会触顶。**队列容量 500 的丢弃策略只丢 Close/Uncomplete**，导入场景无丢失风险。

## 5. 档 B：镜像行写回（勾选）

- 拦截 `toggleTask`。解析 `local_id`：带 `todoist:` 前缀 → 外部 id 直接取后缀；否则查 `task_external_refs`（推上行的反向）。
- 映射缺失 → 静默跳过并计数（该行无远端实体，无可推）。
- `completed: false→true` → `item_close`；`true→false` → `item_uncomplete`。
- **不做确认门**：勾选是用户明确动作，逐条弹确认是噪音。设置页明示即可。
- **墓碑消歧**（§0.1 的核心）：下一轮 sync 收到墓碑时——

  | 本地行状态        | 墓碑含义 | 动作                           |
  | ----------------- | -------- | ------------------------------ |
  | completed = true  | 远端完成 | 保留行（completed 已对），不删 |
  | completed = false | 远端删除 | 走既有 removed 对账            |

  这复用 writeTasks 的 baseline 机制：`poll-wins` 策略下勾选行会被远端墓碑「删掉」的旧 bug 由此根除。

## 6. 档 C：改名/删除回传 + 冲突仲裁

### 6.1 改名回传

拦截 `updateTask`，仅当 patch 含 `title`/`dueAt`/`priority` 且该行有映射时推 `item_update`。纯 `sortOrder` 变化（拖拽排序）不推——Todoist 无排序语义。

去重：与队列中同 `external_id` 的未发 `item_update` 合并（取最新 patch），避免用户连续改名发 5 个请求。

### 6.2 删除回传（破坏性，规则收紧）

删除**不可撤销**，故默认**不推**，仅在同时满足下列全部条件时才推：

1. 设置 `todoistPushDelete` 显式开启（默认 **false**，独立于 `todoistPushEnabled`）；
2. 该行有 `task_external_refs` 映射；
3. 该行**未被本地手工改过**——以 writeTasks 存的 baseline 判定（`locallyTouched` 为 false）；
4. 不是刚由镜像 upsert 的行（避免「拉下来即删」的抖动）。

任一不满足 → 只删本地，`log::info!` 记原因。用户改过的镜像行被本地删除时，Todoist 侧保留（保守方向：宁可远端多一条，不可误删用户的远端数据）。

### 6.3 sync_token 增量

- 轮询改用 `POST /sync`，`resource_types=["items"]`，带持久化的 `sync_token`（存 settings KV `todoist:sync_token`，明文非敏感）。
- 首次（无游标）→ `sync_token=*` 全量；之后带游标增量。**游标失效 → 回退全量 `*` 重同步**，这是与既有「关→开 = 全新同步」同族的恢复手段。
- **两份状态（实现要点）**：
  - `remote_cell` = 远端视图，sync 增量合并后的当前全貌，每轮拉取都变；
  - `snapshot_cell` = 已同步基线，**只在投递成功后**推进到远端视图。
  - diff 必须在「已同步基线」与「远端视图」之间算。若直接拿远端视图当 diff 的两侧，投递失败（确认门关时无 widget 窗可写）会让这轮变化被下一轮当成「已同步」而永久丢失，用户看到的待办再也补不回来。
- 墓碑集合在每轮投递成功后清空——它只用于**当轮**消歧消失的条目，留着会让未来的新增被误判成删除。

### 6.4 冲突仲裁（三方合并）

采用 `sync:app` 的 `mergeRows` 思路，三方为：**基线 B**（上次成功镜像后本地行的形态，即 baseline）+ **本地 L** + **远端 R**。

| 本地 | 远端 | 结论                                                                                      |
| ---- | ---- | ----------------------------------------------------------------------------------------- |
| 未改 | 未改 | 无操作                                                                                    |
| 已改 | 未改 | 推本地到远端（回传方向）                                                                  |
| 未改 | 已改 | 落远端到本地（镜像方向）                                                                  |
| 已改 | 已改 | **冲突**，按 `todoistConflictPolicy`：`poll-wins` 取远端、`local-wins` 取本地（并推远端） |

「已改」= 与基线 B 不一致。基线沿用 writeTasks 的 localStorage 键，唯一写者是主小组件窗的落盘流程，不新增存储。

## 7. 设置面（TodoistSection 扩写）

| 控件                      | 设置键                     | 默认              |
| ------------------------- | -------------------------- | ----------------- |
| 写回开关（总闸）          | `todoistPushEnabled`       | **false**         |
| 推送到 Todoist 的标签前缀 | `todoistPushLabelPrefix`   | `""`（空 = 全推） |
| 删除回传（破坏性）        | `todoistPushDelete`        | **false**         |
| 写队列深度（状态行）      | `todoist_write_status` IPC | —                 |

`todoistPushLabelPrefix` 的作用：允许只把某些标签的待办推上去（如 `push` 标签），避免把全部本地待办倒进 Todoist。空串 = 全推。

## 8. 错误处理

- **401**：与轮询共用 `AUTH_FAILED` 闭锁——写侧也停，且解除条件同前（重存 token / 真实设置变更）。
- **429**：§4.3 共享闸门。
- **网络失败 / 5xx**：单条 op 退避重排（30→60→120→300s 封顶，与既有 `backoff_duration` 同口径），达到 5 次仍失败则丢弃该 op 并计数到状态行（不无限重试——反复失败的操作会卡住队列）。
- **单条命令失败**（`sync_status[uuid]` 返回 error_code）：**不重试**（参数错误重试无意义），丢弃并计数。
- **队列满**：§3 丢弃策略。

## 9. 改动文件清单

Rust：

- `src-tauri/src/todoist.rs`：sync 端点切换、写队列 + 写线程、429 闸门、`task_external_refs` 仓储、映射解析、新命令（`todoist_queue_write` / `todoist_write_status`）、墓碑消歧、扩 `TodoistSyncStatus`
- `src-tauri/src/db.rs`：migration v12（`task_external_refs`）
- `src-tauri/src/lib.rs`：mod / generate_handler / setup 起写线程
- `docs/API.md`：新命令登记（`npm run lint:api` 门禁）

前端：

- `src/lib/todoist-push.ts`（新）：WriteOp 线协议类型 + `queueWrite()` 薄封装（不含 token / HTTP）
- `src/store/app-store.ts`：`addTask` / `toggleTask` / `updateTask` / `deleteTask` 拦截
- `src/store/settings-store.ts`：4 个新键 + 默认 + sanitize
- `src/features/settings/pages/TodoistSection.tsx`：写回区 UI + 状态行
- `src/features/ingest/ingest-writer.ts`：墓碑消歧（completed 行不删）+ 删除回传判定
  （P1 修复：删除对账改走 `deleteMirrorRow`，不回传远端）
- `src/i18n.ts`：文案
- 测试：写队列批处理/去重/幂等 uuid、映射表唯一约束、墓碑消歧四路径、三方合并四象限

## 10. 工作量

| 档   | 内容                                        | 量级     |
| ---- | ------------------------------------------- | -------- |
| 档 0 | sync 端点切换 + token 持久化 + 快照合并     | 0.5–1 天 |
| 档 A | 新建回写 + 正向映射表 + 队列骨架 + 429 闸门 | 0.5–1 天 |
| 档 B | 勾选回写 + 墓碑消歧                         | 1–1.5 天 |
| 档 C | 改名/删除回传 + 三方合并 + 删除安全规则     | 3–5 天   |

## 11. 三个坑的处置

1. **完成周期任务会在 Todoist 侧生成下一个实例（新 id）**，我们的 diff 会把它当新增 → 确认门开着时点一下同意即可。**处置**：sync API 下周期实例的生成会带 `is_deleted` 墓碑（旧 id）+ 新 item（新 id），墓碑消歧后表现为「旧行完成、新行新增」，语义正确；确认门仍按既有策略询问。
2. **删除破坏性且不可撤销** → §6.2 的四条件收紧，默认不推。
3. **写操作和轮询共用 1000 次/15 分钟配额**，批量导出必须分批 → §4.3 共享闸门 + §4.4 每批 20 命令。

## 12. 本期明确不做

- 子任务（subtasks）层级：Todoist 的 `parent_id` 结构不镜像。
- 项目 / 分区映射：写入落在 Inbox（不指定 `project_id`）。
- 提醒（reminders）双向。
- 多账号（写队列单 token）。
- 附件 / 评论。
