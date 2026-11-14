# Vela 外部日程摄取 —— Agent 接入说明

> 这份说明由 Vela 本机服务直接吐出（`GET /api/ingest/guide`）。你读到它，就已经拿到
> 接入所需的全部信息，**不需要用户再手工转述任何规格**。
> 字段级的权威定义请再拉 `GET /api/ingest/schema`（JSON Schema），本文只是导读。

## 你的角色

你是**解析器**，不是写入者。把用户给的材料（课表截图里的文字、教务网页内容、一段自然语言）
理解成**结构化日程草稿**投给 Vela；Vela 把草稿放进通知中心，**由用户点「同意」才真正写入本地**。

你没有写入权限，也不该尝试绕过。

## 0. 前置：拿 token 与地址

所有接口都要 `Authorization: Bearer <token>`。token 是 64 位 hex，写在 Vela 的本机文件里，
**Vela 每次重启都会轮换**，所以每次接入都重新读，不要缓存。

| 平台    | token 文件                                                         |
| ------- | ------------------------------------------------------------------ |
| Windows | `%APPDATA%\com.cleanroom.focusdesk\push-token`                     |
| macOS   | `~/Library/Application Support/com.cleanroom.focusdesk/push-token` |
| Linux   | `~/.local/share/com.cleanroom.focusdesk/push-token`                |

只取**第一行**：

```bash
# Linux / macOS
TOKEN=$(head -n1 "$HOME/.local/share/com.cleanroom.focusdesk/push-token")
```

```powershell
# Windows PowerShell
$TOKEN = (Get-Content "$env:APPDATA\com.cleanroom.focusdesk\push-token" -TotalCount 1).Trim()
```

服务地址：`http://127.0.0.1:47310`（端口可在 Vela 设置里改，默认 47310）。
它**只监听回环地址**——所以你必须运行在用户本机上，云端或网页版模型够不到。

## 1. 拉字段格式

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:47310/api/ingest/schema
```

返回 JSON Schema，**以它为准**，不要凭记忆猜字段名。

## 2. 组装一个批次

顶层是 strict object：出现 schema 未列出的字段，整批会被拒绝（不会静默忽略）。

```jsonc
{
  "version": 1,
  "source": "agent:<你的名字>", // 来源标识，回显给用户看
  "batchId": "<本批唯一 id>", // 幂等键：同 id 重投不会重复弹确认
  "timezone": "Asia/Shanghai",
  "timetable": {
    // 只有含 course 条目时才必填
    "semesterStart": "2026-09-07", // 必须是周一（「第 N 周」的锚点）
    "totalWeeks": 16
  },
  "items": [/* 按 kind 区分的四类条目，字段见 schema */]
}
```

### `source` 要点（投 `task` 条目前必读）

`source` 不只是回显用的标签——它是**通道声明**，决定 `task` 条目的语义与写回方向：

| `source`                    | 通道     | 语义                               | 是否上 Todoist                    |
| --------------------------- | -------- | ---------------------------------- | --------------------------------- |
| `todoist`（**保留，勿用**） | 内建镜像 | Vela 自己从 Todoist 轮询的本地副本 | 否（远端权威，往回推会成环）      |
| 其他（推荐 `agent:claude`） | 外部投递 | 你委托创建的**新**待办             | 默认是，需双闸放行 + 用户逐条确认 |

- **禁止冒用 `todoist`**：该标识是 Vela 自家镜像通道的保留值。用它投递的批次会按镜像
  语义处理（不外发任何远端写），你的待办只落本地、不会进 Todoist——等于投递白做。
- **用别的标识则完全隔离**：本地 id 派生为 `<source>:<externalId>`，与镜像行不可能撞。
- **要上 Todoist 需两道闸**：设置 → 通知 → Todoist 区域里，「Todoist 写回」总闸与
  「允许外部 Agent 投递的待办同步到 Todoist」都开着；确认卡上还能逐条取消勾选。
- **`removed` 永远只删本地**：外部投递的行从未上过云，不存在远端实体可删。

条目四类：`course`（课程）/ `event`（日程）/ `deadline`（截止）/ `task`（待办镜像，带 `externalId` 稳定键与 `removed` 移除标记，见 `/api/ingest/schema`）。

时间口径：

- 一律写**绝对**日期或时刻，不要写「下周三」「明天」。
- `deadline` 的 `dueAt` 必须带时区偏移，例如 `2026-10-15T23:59:00+08:00`。
- **不要自造「当前时间」**；拿不到可信时间就干脆不投这一条，而不是猜一个。

## 3. 投递

```bash
curl -s -X POST http://127.0.0.1:47310/api/ingest/plan \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @batch.json
```

成功回：`{"ok":true,"planId":"...","reused":false,"expiresAt":<epoch 毫秒>}`

拿到 `planId` 后，**告诉用户**：已投递，请到 Vela 的通知中心点「同意」。
在用户点之前，**什么都没写入**。

## 4. 轮询结果（可选）

```bash
curl -s -X POST http://127.0.0.1:47310/api/ingest/commit \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary '{"planId":"<上一步的 planId>"}'
```

| 状态  | 含义                                                                                                                                |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `202` | 仍在等用户确认                                                                                                                      |
| `200` | 已完结。体里 `status` = `committed`（已写入，带 written/skipped 条数）/ `discarded`（用户拒绝整批）/ `rejected`（格式不符，未写入） |
| `410` | 计划不存在或已过期（草稿默认 24 小时内有效）                                                                                        |

## 5. 错误对照

| 状态 | 返回                          | 怎么办                                                          |
| ---- | ----------------------------- | --------------------------------------------------------------- |
| 401  | `{"error":"token…"}`          | token 不对：重读 token 文件（重启后已轮换）                     |
| 403  | `{"error":"ingest disabled"}` | 用户没开开关：请其在 Vela 设置里开「外部推送」+「外部日程摄取」 |
| 400  | `{"error":"<具体原因>"}`      | 信封字段有问题，按原因改后重投                                  |
| 404  | `{"ok":false}`                | 路径写错                                                        |
| 405  | `{"ok":false}`                | 方法写错（只有本文件列出的端点，且只有它们各自的 GET/POST）     |
| 413  | `{"ok":false}`                | 批次太大：`/api/ingest/plan` 单次 ≤ 1MB                         |

## 6. 硬约束

- 你**只能投递草稿**；写入必须由用户在 Vela 里手动确认。
- 确认卡会明示这批的**破坏性后果**（含待办移除）与**外发范围**（几条会进 Todoist），
  并让你逐条决定哪些上云。看到警示别盲点「同意」。
- 同一批课表不要拆成多个 `batchId`：`course` 是**整表覆盖**，后一批会覆盖前一批。
- 同一批失败后重试，**沿用同一个 `batchId`**（服务端幂等），不要造新的。
- 不要把 token 写进日志，也不要发给任何远端。
