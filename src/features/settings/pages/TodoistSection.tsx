/**
 * 设置页 · 连接页的「外部待办（Todoist）」区（docs/specs/todoist-mirror.md §5）。
 *
 * 与邮件账户（configs/connect.tsx 的 EmailConfig）同形态：外部服务凭据 +
 * 开关 + 测试连接 + 状态行。差异点：
 *  - token 不走 settings-store——Rust KV DPAPI 加密（与 IMAP 密码同级别），
 *    前端只拿得到掩码，保存/测试/清除全经 IPC；
 *  - 轮询线程生命周期由设置镜像驱动（todoist.rs 监视线程 ≤2s 生效），
 *    本区没有「立即应用」按钮——翻开关即生效；
 *  - 覆盖策略（轮询权威 / 本地优先）是镜像特有的设置，语义见规格 §4。
 */
import { useEffect, useRef, useState } from "react";
import { useSettingsStore, type TodoistConflictPolicy } from "../../../store/settings-store";
import { invoke, isTauri } from "../../../lib/tauri";
import { useTextDraft } from "../../../lib/use-text-draft";
import { useSliderDraft } from "../../../lib/use-slider-draft";
import { useT } from "../../../i18n-lite";
import { Segmented, Toggle, SectionTitle } from "../shared";
import { M3Slider as Slider } from "../../../components/ui/M3Slider";

import { SettingRow } from "../../../components/ui/settings-row";
/** todoist_sync_status 的返回形状（Rust TodoistSyncStatus 的 camelCase 线协议）。 */
type SyncStatus = {
  lastPollAt: number;
  taskCount: number;
  lastError: string;
  running: boolean;
  conflictPolicy: string;
  confirmGate: boolean;
};

/** todoist_write_status 的返回形状（Rust WriteStatus 的 camelCase 线协议）。 */
type WriteStatus = {
  pending: number;
  lastWriteAt: number;
  lastError: string;
  writtenTotal: number;
  droppedTotal: number;
  skippedTotal: number;
  rateLimitedUntil: number;
  running: boolean;
};

export function TodoistSection() {
  const tr = useT();
  const n = useSettingsStore((s) => s.notifications);
  const setN = useSettingsStore((s) => s.setNotifications);
  const [tokenDraft, setTokenDraft] = useState("");
  const [tokenSet, setTokenSet] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [writeStatus, setWriteStatus] = useState<WriteStatus | null>(null);
  /* P2-40：标签前缀此前逐键 `setNotifications`——每次按键都走「全量序列化 +
     localStorage 写 + SQLite IPC」的即时落盘链（中文 IME 组合期每个拼音字母
     一次）。与设置页其它文本输入一致：输入期只进草稿，blur / Enter 提交一次。 */
  const labelPrefix = useTextDraft(n.todoistPushLabelPrefix, (v) => setN({ todoistPushLabelPrefix: v }));
  /* F6-07：轮询间隔滑条此前 onChange 直连 setNotifications——逐格一次
     「全量快照序列化 + localStorage 写 + SQLite IPC」，还会经设置镜像行唤醒
     全部 settings_mirror 等待线程重读。与同页「标签前缀」口径对齐：拖动期
     只进草稿，松手（onCommitEnd）提交一次。 */
  const interval = useSliderDraft((v) => setN({ todoistIntervalSec: v }));
  /* 卸载守卫：异步 IPC 回来时页面可能已切走，晚到回包不再 setState。 */
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    []
  );

  const loadStatus = () => {
    if (!isTauri()) return;
    void invoke<SyncStatus>("todoist_sync_status")
      .then((v) => {
        if (mountedRef.current) setStatus(v);
      })
      .catch(() => {});
  };
  const loadTokenSet = () => {
    if (!isTauri()) return;
    void invoke<string>("load_todoist_token")
      .then((v) => {
        if (mountedRef.current) setTokenSet(!!v);
      })
      .catch(() => {});
  };
  const loadWriteStatus = () => {
    if (!isTauri()) return;
    void invoke<WriteStatus>("todoist_write_status")
      .then((v) => {
        if (mountedRef.current) setWriteStatus(v);
      })
      .catch(() => {});
  };
  useEffect(() => {
    loadTokenSet();
  }, []);
  /* 开启期间每 10s 刷状态行（单次 IPC，纯读内存态，开销可忽略）；关闭即停。 */
  useEffect(() => {
    if (!n.todoistEnabled) return;
    loadStatus();
    const iv = window.setInterval(loadStatus, 10_000);
    return () => window.clearInterval(iv);
  }, [n.todoistEnabled]);
  /* 写回队列状态同款：写回开着才轮询（写队列可能为空，纯读内存）。 */
  useEffect(() => {
    if (!n.todoistPushEnabled) return;
    loadWriteStatus();
    const iv = window.setInterval(loadWriteStatus, 10_000);
    return () => window.clearInterval(iv);
  }, [n.todoistPushEnabled]);

  /* 三个异步动作（保存 / 测试 / 清除）共用同一状态机：busy 置位 → 清消息 →
     成功回调（卸载后丢弃）→ 失败落消息 → finally 复位（§1.7）。 */
  function runTodoist<T>(work: () => Promise<T>, onOk: (v: T) => void) {
    setBusy(true);
    setMsg(null);
    void work()
      .then((v) => {
        if (!mountedRef.current) return;
        onOk(v);
      })
      .catch((e) => {
        if (mountedRef.current) setMsg({ ok: false, text: String(e) });
      })
      .finally(() => {
        if (mountedRef.current) setBusy(false);
      });
  }

  const saveToken = () => {
    const t = tokenDraft.trim();
    if (!t) return;
    runTodoist(
      () => invoke("save_todoist_token", { token: t }),
      () => {
        setTokenSet(true);
        setTokenDraft("");
        setMsg({ ok: true, text: tr("token 已保存（加密存于本机）") });
        loadStatus();
      }
    );
  };

  const testToken = () => {
    runTodoist(
      () => invoke<string>("test_todoist_token", { token: tokenDraft.trim() }),
      (v) => {
        const count = Number(v.split(":")[1] ?? 0);
        setMsg({ ok: true, text: tr("连接成功，共 {n} 个活跃任务", { n: Number.isFinite(count) ? count : 0 }) });
      }
    );
  };

  const clearToken = () => {
    runTodoist(
      () => invoke("clear_todoist_token"),
      () => {
        setTokenSet(false);
        setMsg({ ok: true, text: tr("token 已清除") });
        loadStatus();
      }
    );
  };

  const fmtTime = (ms: number) => (ms > 0 ? new Date(ms).toLocaleString() : tr("从未"));

  return (
    <section className="tm-section">
      <SectionTitle id="connection.todoist" text={tr("外部待办（Todoist）")} />
      <SettingRow
        id="connection.todoist-enabled"
        title={tr("启用 Todoist 同步")}
        desc={tr("定时拉取 Todoist 活跃任务并镜像进本地待办；webhook 需要公网端点，本机应用只能轮询")}
      >
        <Toggle
          on={n.todoistEnabled}
          onChange={(v) => setN({ todoistEnabled: v })}
          ariaLabel={tr("启用 Todoist 同步")}
        />
      </SettingRow>
      {n.todoistEnabled && (
        <>
          <SettingRow
            title={tr("API token")}
            desc={tr("Todoist 设置 → 集成 → 开发者 中获取；DPAPI 加密保存在本机，不上传不同步")}
          >
            <div className="tm-location-controls">
              <input
                className="tm-text-input"
                type="password"
                value={tokenDraft}
                placeholder={tokenSet ? tr("已保存，输入新值可替换") : tr("粘贴 token")}
                aria-label={tr("API token")}
                onChange={(e) => setTokenDraft(e.target.value)}
              />
              <button className="tm-btn-secondary" onClick={saveToken} disabled={busy || !tokenDraft.trim()}>
                {tr("保存")}
              </button>
              <button className="tm-btn-secondary" onClick={testToken} disabled={busy}>
                {tr("测试连接")}
              </button>
              {tokenSet && (
                <button className="tm-btn-secondary" onClick={clearToken} disabled={busy}>
                  {tr("清除")}
                </button>
              )}
            </div>
          </SettingRow>
          {msg && <div className={`tm-geo-msg${msg.ok ? "" : " err"}`}>{msg.text}</div>}
          <SettingRow title={tr("轮询间隔")} desc={tr("30–600 秒。Todoist 限流约 450–1000 次/15 分钟，60 秒约仅占 3%")}>
            <Slider
              label="轮询间隔"
              value={interval.draft ?? n.todoistIntervalSec}
              min={30}
              max={600}
              step={30}
              suffix="s"
              onChange={interval.slide}
              onCommitEnd={interval.commitEnd}
            />
          </SettingRow>
          <SettingRow
            title={tr("人工确认门")}
            desc={tr("开：每轮变更先到通知中心，确认后才写入；关：轮询结果直接写入，实时显示")}
          >
            <Toggle
              on={n.todoistConfirmGate}
              onChange={(v) => setN({ todoistConfirmGate: v })}
              ariaLabel={tr("人工确认门")}
            />
          </SettingRow>
          <SettingRow
            title={tr("覆盖策略")}
            desc={tr("轮询权威：Todoist 状态覆盖本地勾选与编辑；本地优先：保留你在 Vela 里改过的行")}
          >
            <Segmented<TodoistConflictPolicy>
              value={n.todoistConflictPolicy}
              options={[
                { id: "poll-wins", label: tr("轮询权威") },
                { id: "local-wins", label: tr("本地优先") }
              ]}
              onChange={(v) => setN({ todoistConflictPolicy: v })}
            />
          </SettingRow>
          <SettingRow
            title={tr("同步状态")}
            desc={
              status
                ? `${tr("上次同步")} ${fmtTime(status.lastPollAt)} · ${tr("任务数")} ${status.taskCount}${
                    status.lastError ? ` · ${tr("错误")} ${status.lastError}` : ""
                  }`
                : tr("开启后自动轮询，此处显示最近一次同步情况")
            }
          >
            <button className="tm-btn-secondary" onClick={loadStatus}>
              {tr("刷新")}
            </button>
          </SettingRow>
          <SettingRow
            title={tr("写回 Todoist（双向）")}
            desc={tr(
              "开启后：在 Vela 新建的待办会同步到 Todoist，镜像行的勾选与改名也会写回；凭据不出本机，失败自动重试"
            )}
          >
            <Toggle
              on={n.todoistPushEnabled}
              onChange={(v) => setN({ todoistPushEnabled: v })}
              ariaLabel={tr("写回 Todoist（双向）")}
            />
          </SettingRow>
          {n.todoistPushEnabled && (
            <>
              <SettingRow
                title={tr("只推送带此标签的待办")}
                desc={tr("留空 = 全部待办都推送；填入标签名则只有带该标签的待办会被推送")}
              >
                <div className="tm-location-controls">
                  <input
                    className="tm-text-input"
                    type="text"
                    placeholder={tr("例如：工作")}
                    aria-label={tr("只推送带此标签的待办")}
                    {...labelPrefix.inputProps}
                  />
                </div>
              </SettingRow>
              <SettingRow
                title={tr("删除也同步到 Todoist")}
                desc={tr("Todoist 的删除不可撤销。仅对「你没手动改过」的镜像行生效；改过的行只删本地、保留远端")}
              >
                <Toggle
                  on={n.todoistPushDelete}
                  onChange={(v) => setN({ todoistPushDelete: v })}
                  ariaLabel={tr("删除也同步到 Todoist")}
                />
              </SettingRow>
              <SettingRow
                title={tr("允许外部 Agent 投递的待办同步到 Todoist")}
                desc={tr(
                  "外部 Agent 投递的待办默认会同时创建到 Todoist（需同时开启上方「写回总闸」）。确认卡上可逐条取消。"
                )}
              >
                <Toggle
                  on={n.ingestPushToTodoist}
                  onChange={(v) => setN({ ingestPushToTodoist: v })}
                  ariaLabel={tr("允许外部 Agent 投递的待办同步到 Todoist")}
                />
              </SettingRow>
              <SettingRow
                title={tr("写回队列")}
                desc={
                  writeStatus
                    ? `${tr("待发送")} ${writeStatus.pending} · ${tr("已写回")} ${writeStatus.writtenTotal}${
                        writeStatus.droppedTotal > 0 ? ` · ${tr("已丢弃")} ${writeStatus.droppedTotal}` : ""
                      }${
                        writeStatus.rateLimitedUntil > Date.now() ? ` · ${tr("配额暂停中")}` : ""
                      }${writeStatus.lastError ? ` · ${tr("错误")} ${writeStatus.lastError}` : ""}`
                    : tr("写回已开启，此处显示队列状态")
                }
              >
                <button className="tm-btn-secondary" onClick={loadWriteStatus}>
                  {tr("刷新")}
                </button>
              </SettingRow>
            </>
          )}
          <SettingRow
            desc={
              n.todoistPushEnabled
                ? tr("镜像任务带「Todoist」标签；勾选、改名与新建会写回 Todoist，删除需单独开启")
                : tr("镜像任务带「Todoist」标签；当前为单向同步——在 Vela 里的勾选与编辑不会写回 Todoist")
            }
          />
        </>
      )}
    </section>
  );
}
