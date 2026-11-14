/**
 * 连接类小组件的设置页配置表单（天气/邮件/蓝牙等）：
 * 城市解析、IMAP 凭据（DPAPI 加密存本地数据库，见 email.rs C-5）与设备
 * 过滤选项。
 */
import { useEffect, useState } from "react";
import { ClipboardList, Trash2 } from "lucide-react";
import { clearClipboardHistory } from "../../../lib/clipboard-history";
import { loadEmailAccounts, saveEmailAccounts, testEmailAccount, type EmailAccount } from "../../../lib/email";
import { invoke, isTauri } from "../../../lib/tauri";
import { useSafeTimeout } from "../../../lib/use-safe-timeout";
import { useSliderDraft } from "../../../lib/use-slider-draft";
import { useShallow } from "zustand/react/shallow";
import { useSettingsStore, type ClipboardPrivacySettings } from "../../../store/settings-store";
import { useT } from "../../../i18n-lite";
import { confirmDialog } from "../../../components/PromptDialog";
import type { WidgetConfigFieldProps } from "../widget-configs";
import { Dropdown, Segmented, SettingToggleRow } from "../shared";
import { M3Slider as Slider } from "../../../components/ui/M3Slider";

import { SettingRow } from "../../../components/ui/settings-row";
const EMPTY_EMAIL_ACCOUNT: EmailAccount = {
  server: "imap.gmail.com",
  port: 993,
  email: "",
  password: "",
  use_tls: true
};

/**
 * RM-03：IMAP 端口白名单，与 `src-tauri/src/email.rs` 的 `ALLOWED_IMAP_PORTS`
 * 同口径。Rust 侧是安全闸门（防受信窗被注入后拿任意 host:port 扫内网），
 * UI 侧同口径是为了让用户在保存前就知道限制，而不是存下一个永远连不上的账户。
 *
 * P2-12：除标准端口外补上同族的两个常见自定义端口——1993（993 同族，隐式
 * TLS）、1430（143 同族，明文）。此前它们被硬拒且没有自救入口；其余端口
 * 仍拒绝，但走下面那条可见的行内提示而不是静默失败。
 */
const IMAP_PORTS = [993, 1993, 143, 1430];

/**
 * P2-12：端口 → 加密方式（与 `email.rs` 的 `port_implies_tls` 同一事实源）。
 * 993 / 1993 = 隐式 TLS；143 / 1430 = 明文 IMAP（后端没有 STARTTLS 实现）。
 * 后端入口也按端口推导并忽略传入的 `use_tls`，两边口径必须一致。
 */
const portUsesTls = (port: number) => !(port === 143 || port === 1430);

/**
 * 多账户 IMAP 管理：已配置账户列表（可删除）+ 新增账户表单，
 * 整体保存到 email:accounts 键。旧版单账户数据由 Rust 端 load_email_accounts
 * 自动迁移为单元素列表。
 */
export function EmailConfig({ config, update }: WidgetConfigFieldProps<"email">) {
  const tr = useT();
  const safeTimeout = useSafeTimeout();
  const [accounts, setAccounts] = useState<EmailAccount[]>([]);
  const [draft, setDraft] = useState<EmailAccount>(EMPTY_EMAIL_ACCOUNT);
  /* P2-1：刷新间隔 / 每账户条数拖动期草稿、松手一次 update()（同
     widget-configs TimetableConfig 的 useSliderDraft 用法）。 */
  const refreshInterval = useSliderDraft((v) => update({ refreshInterval: v }));
  const maxItems = useSliderDraft((v) => update({ maxItems: v }));
  /* P2-4：端口走字符串草稿、提交（blur/回车）时校验再入 draft
     （notification-center 推送端口同款）——此前 Number(v)||993 让清空瞬间
     跳回 993，且无范围校验（0 / 超大数都能进表单）。非法输入回退旧值时
     闪一条行内提示（否则用户以为改成功了）。
     RM-03 / P2-12：校验口径与 Rust 侧对齐——`email.rs` 的 IMAP 端口白名单
     放行 993 / 1993（IMAPS）与 143 / 1430（IMAP），此前表单允许 1–65535，
     用户能存下一个永远连不上的端口（保存成功、轮询报「端口不在允许范围」）。
     这里同口径拦截，且拦截时给可见提示（不是静默回退）。 */
  const [portDraft, setPortDraft] = useState(String(draft.port));
  const [portRejected, setPortRejected] = useState(false);
  useEffect(() => setPortDraft(String(draft.port)), [draft.port]);
  const commitPort = () => {
    const parsed = Number.parseInt(portDraft, 10);
    const ok = IMAP_PORTS.includes(parsed);
    const port = ok ? parsed : draft.port;
    /* P2-10 / P2-12：端口决定加密方式，不能各自独立选。
       993 / 1993 = 隐式 TLS（连上即握手）；143 / 1430 = 明文 IMAP，后端**没有**
       STARTTLS 实现（imap 3.0-alpha 的 ClientBuilder 才提供，见 email.rs 注释）。
       此前 UI 放行 143 但默认 use_tls=true → 存下永远连不上的账户；反过来选 993
       又关 TLS 也一样连不上。这里按端口强制推导，用户改端口即同步开关；后端
       入口同样以端口为准（忽略传入的 use_tls），两边不会出现两套事实。 */
    const tls = portUsesTls(port);
    setDraft({ ...draft, port, use_tls: tls });
    setPortDraft(String(port));
    if (!ok) {
      setPortRejected(true);
      window.setTimeout(() => setPortRejected(false), 2500);
    }
  };
  const [saving, setSaving] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  /* IMAP 连接测试（test_email_account）：配完当场验证，不用等轮询才发现
     密码/端口错。测试中的账户草稿与服务端校验互不干扰。 */
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<string | null>(null);
  const [testOk, setTestOk] = useState(false);

  const testAccount = () => {
    const payload = { ...draft, email: draft.email.trim(), server: draft.server.trim() };
    if (!payload.server || !payload.email || !payload.password) {
      setTestOk(false);
      setTestMsg(tr("请填写服务器、邮箱与密码"));
      return;
    }
    setTesting(true);
    setTestMsg(null);
    testEmailAccount(payload)
      .then(() => {
        setTestOk(true);
        setTestMsg(tr("连接成功"));
        safeTimeout(() => setTestMsg(null), 3000);
      })
      .catch((e) => {
        setTestOk(false);
        setTestMsg(String(e));
      })
      .finally(() => setTesting(false));
  };

  // Load saved accounts on mount (Tauri only)
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    loadEmailAccounts()
      .then((saved) => {
        if (cancelled || !saved) return;
        setAccounts(saved);
      })
      .catch((e) => console.warn("[connect] 加载邮件账户失败", e));
    return () => {
      cancelled = true;
    };
  }, []);

  /* F7-09：落库失败必须回滚本地列表。此前「先改 accounts、后 invoke 落库」，
     失败只显示错误文案，界面停留在已删/已加的状态，而磁盘仍是旧列表——重进
     页面（load_email_accounts）就被「复活」，展示与实际长期不一致。 */
  const persist = (list: EmailAccount[], rollback?: EmailAccount[]) => {
    setSaving(true);
    setAccountError(null);
    setSavedMsg(null);
    return saveEmailAccounts(list)
      .then(() => {
        setSavedMsg(tr("账户列表已保存"));
        safeTimeout(() => setSavedMsg(null), 2000);
      })
      .catch((e) => {
        setAccountError(String(e));
        if (rollback) setAccounts(rollback);
      })
      .finally(() => setSaving(false));
  };

  /** 追加账户：同地址去重后整体落库。 */
  const addAccount = () => {
    const trimmed = { ...draft, email: draft.email.trim(), server: draft.server.trim() };
    if (!trimmed.server || !trimmed.email || !trimmed.password) {
      setAccountError(tr("请填写服务器、邮箱与密码"));
      return;
    }
    if (accounts.some((a) => a.email === trimmed.email)) {
      setAccountError(tr("该邮箱已配置"));
      return;
    }
    const prev = accounts;
    const next = [...accounts, trimmed];
    setAccounts(next);
    setDraft(EMPTY_EMAIL_ACCOUNT);
    persist(next, prev);
  };

  /** 删除账户：确认后从列表移除并落库。 */
  const removeAccount = (email: string) => {
    const prev = accounts;
    const next = accounts.filter((a) => a.email !== email);
    setAccounts(next);
    persist(next, prev);
  };

  const dndHour = config.doNotDisturbHour;
  const hourOptions = [
    { id: "-1", label: tr("关闭") },
    ...Array.from({ length: 24 }, (_, h) => ({ id: String(h), label: `${String(h).padStart(2, "0")}:00` }))
  ];

  return (
    <>
      <SettingRow title={tr("刷新间隔")} desc={tr("邮件自动刷新间隔（分钟）")}>
        <Slider
          label="刷新间隔"
          value={refreshInterval.draft ?? config.refreshInterval}
          min={1}
          max={60}
          step={1}
          suffix={tr("分钟")}
          onChange={refreshInterval.slide}
          onCommitEnd={refreshInterval.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("每账户条数")} desc={tr("每个账户最多拉取的邮件数")}>
        <Slider
          label="每账户条数"
          value={maxItems.draft ?? config.maxItems}
          min={5}
          max={50}
          step={5}
          suffix={tr("封")}
          onChange={maxItems.slide}
          onCommitEnd={maxItems.commitEnd}
        />
      </SettingRow>
      <SettingToggleRow
        title="显示预览"
        desc="在列表中显示邮件预览文本"
        on={config.showPreview}
        onChange={(v) => update({ showPreview: v })}
      />
      <SettingToggleRow
        title="显示邮件时间"
        desc="在邮件列表中显示接收时间"
        on={config.showTime}
        onChange={(v) => update({ showTime: v })}
      />
      <SettingToggleRow
        title="仅显示未读"
        desc="列表中只显示未读邮件"
        on={config.showUnreadOnly}
        onChange={(v) => update({ showUnreadOnly: v })}
      />
      <SettingToggleRow
        title="新邮件通知"
        desc="收到新邮件时推送系统通知"
        on={config.notifyNewMail}
        onChange={(v) => update({ notifyNewMail: v })}
      />
      <SettingRow title={tr("免打扰时段")} desc={tr("该小时内不自动检查、不推送通知")}>
        <Dropdown
          value={String(dndHour)}
          options={hourOptions}
          onChange={(v) => update({ doNotDisturbHour: Number(v) })}
        />
      </SettingRow>

      <div className="tm-setting-group-title">{tr("IMAP 账户")}</div>
      {!isTauri() ? (
        <p className="tm-note">{tr("真实 IMAP 连接仅在桌面应用（Tauri）中可用。当前显示演示数据。")}</p>
      ) : (
        <>
          {accounts.length > 0 && (
            <div className="tm-email-account-list">
              {accounts.map((a) => (
                <div className="tm-email-account-row" key={a.email}>
                  <div className="tm-setting-text">
                    <span className="tm-setting-title">{a.email}</span>
                    <span className="tm-setting-desc">
                      {a.server}:{a.port}
                      {portUsesTls(a.port) ? " (TLS)" : ""}
                    </span>
                  </div>
                  <button
                    className="tm-shortcut-del"
                    onClick={async () => {
                      /* B1：删除账户会清空其保存的连接配置（不可撤销），补确认。 */
                      if (
                        await confirmDialog({
                          title: tr("删除账户"),
                          message: tr("将移除该邮箱账户及其配置，确定继续？"),
                          confirmLabel: tr("删除"),
                          danger: true
                        })
                      )
                        removeAccount(a.email);
                    }}
                    aria-label={tr("删除账户")}
                    title={tr("删除账户")}
                    data-interactive
                    disabled={saving}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {accounts.length === 0 && <p className="tm-note">{tr("尚未配置账户，添加后即可收取真实邮件。")}</p>}

          <SettingRow title={tr("服务器")} desc={tr("IMAP 服务器地址")}>
            <input
              className="tm-text-input"
              style={{ width: 200 }}
              value={draft.server}
              onChange={(e) => setDraft({ ...draft, server: e.target.value })}
              placeholder="imap.gmail.com"
              spellCheck={false}
              autoComplete="off"
              aria-label={tr("IMAP 服务器地址")}
              data-interactive
            />
          </SettingRow>
          <SettingRow title={tr("端口")} desc={tr("仅支持 993 / 1993（IMAPS）与 143 / 1430（IMAP）")}>
            <input
              className="tm-text-input"
              style={{ width: 96 }}
              type="number"
              value={portDraft}
              inputMode="numeric"
              onChange={(e) => setPortDraft(e.target.value)}
              onBlur={commitPort}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitPort();
              }}
              autoComplete="off"
              aria-label={tr("IMAP 端口")}
              aria-invalid={portRejected}
              data-interactive
            />
          </SettingRow>
          {portRejected && (
            <p className="tm-setting-error">
              {tr("端口仅支持 993 / 1993（IMAPS）与 143 / 1430（IMAP），已还原为上次保存的值")}
            </p>
          )}
          <SettingRow title={tr("邮箱")} desc={tr("用于登录的邮箱地址")}>
            <input
              className="tm-text-input"
              style={{ width: 220 }}
              type="email"
              value={draft.email}
              inputMode="email"
              onChange={(e) => setDraft({ ...draft, email: e.target.value })}
              placeholder="your@email.com"
              spellCheck={false}
              autoComplete="off"
              aria-label={tr("登录邮箱")}
              data-interactive
            />
          </SettingRow>
          <SettingRow title={tr("密码")} desc={tr("应用专用密码（App Password）")}>
            <input
              className="tm-text-input"
              style={{ width: 220 }}
              type="password"
              value={draft.password}
              onChange={(e) => setDraft({ ...draft, password: e.target.value })}
              placeholder={tr("应用专用密码")}
              autoComplete="new-password"
              aria-label={tr("应用专用密码")}
              data-interactive
            />
          </SettingRow>
          {/* P2-10 / P2-12：TLS 由端口决定（993 / 1993 隐式 TLS，143 / 1430 无
              STARTTLS），因此不提供独立开关——两个独立控件必然产生「143 + TLS」
              这种连不上的组合。 */}
          <SettingToggleRow
            title="TLS 加密"
            desc={
              portUsesTls(draft.port)
                ? tr("该端口使用隐式 SSL/TLS 加密（端口决定加密方式，如需明文请改用 143 / 1430 端口）")
                : tr("143 / 1430 端口为明文 IMAP（本版不支持 STARTTLS），口令将以明文经过网络，仅建议在可信内网使用")
            }
            on={portUsesTls(draft.port)}
            onChange={(v) => setDraft({ ...draft, use_tls: v })}
            disabled
          />
          <div className="tm-setting-row">
            <button className="tm-btn-secondary" onClick={testAccount} disabled={testing || saving} data-interactive>
              {testing ? (
                <>
                  <span className="tm-spinner" />
                  {tr("测试中…")}
                </>
              ) : (
                tr("测试连接")
              )}
            </button>
            <button className="tm-btn-primary" onClick={addAccount} disabled={saving} data-interactive>
              {saving ? tr("保存中…") : tr("添加账户")}
            </button>
            {savedMsg && <span className="tm-setting-saved">{savedMsg}</span>}
          </div>
          {testMsg && (
            <p className={testOk ? "tm-setting-saved" : "tm-setting-error"} role="status">
              {testMsg}
            </p>
          )}
          {accountError && <p className="tm-setting-error">{accountError}</p>}
          <p className="tm-note">
            {tr("使用应用专用密码（App Password），不要使用主密码。Gmail 需开启 IMAP 并生成应用专用密码。")}
          </p>
        </>
      )}
    </>
  );
}

export function BluetoothConfig({ config, update }: WidgetConfigFieldProps<"bluetooth">) {
  const tr = useT();
  const filterType = config.filterType;
  const sortBy = config.sortBy;
  /* FSet-06：三条滑条此前 onChange 直连 update——拖动一帧一次 JSON.parse +
     sanitize + 整包落盘 + 广播。改草稿提交（松手 / 键盘步进才写盘）。 */
  const gap = useSliderDraft((v) => update({ gap: v }));
  const autoRefresh = useSliderDraft((v) => update({ autoRefreshSeconds: v }));
  const lowBattery = useSliderDraft((v) => update({ lowBatteryThreshold: v }));
  return (
    <>
      <SettingToggleRow
        title="显示已断开设备"
        desc="同时显示已断开连接的蓝牙设备"
        on={config.showDisconnected}
        onChange={(v) => update({ showDisconnected: v })}
      />
      <SettingToggleRow
        title="显示设备类型"
        desc="悬停时同时显示设备类型"
        on={config.showDeviceType}
        onChange={(v) => update({ showDeviceType: v })}
      />
      <SettingToggleRow
        title="显示电池数字"
        desc="在圆环底部显示电池百分比"
        on={config.showBatteryLabel}
        onChange={(v) => update({ showBatteryLabel: v })}
      />
      <SettingToggleRow
        title="显示设备名"
        desc="在圆环下方显示设备名称"
        on={config.showName}
        onChange={(v) => update({ showName: v })}
      />
      <SettingRow title={tr("布局方式")} desc={tr("设备圆环的排列方式")}>
        <Segmented
          value={config.layout}
          onChange={(v) => update({ layout: v })}
          options={[
            { id: "grid", label: "网格" },
            { id: "list", label: "列表" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("圆环间距")} desc={tr("设备圆环之间的空隙")}>
        <Slider
          label="圆环间距"
          /* F7-05 / §2.4：此前这里按布局回落 12/16 三元兜底（第二套默认值），
             与 schema 的 gap 默认 16 形成「设置页 16 / 卡片 12」双源；现直接取
             清洗后的 config.gap（默认值只在 config-spec 声明一次）。 */
          value={gap.draft ?? config.gap}
          min={4}
          max={40}
          step={2}
          suffix="px"
          onChange={gap.slide}
          onCommitEnd={gap.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("自动刷新")} desc={tr("定期重新读取设备状态；0 为关闭")}>
        <Slider
          label="自动刷新"
          value={autoRefresh.draft ?? config.autoRefreshSeconds}
          min={0}
          max={300}
          step={10}
          suffix={tr("秒")}
          onChange={autoRefresh.slide}
          onCommitEnd={autoRefresh.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("低电量提醒")} desc={tr("电量低于该值时通知；0 为关闭")}>
        <Slider
          label="低电量提醒"
          value={lowBattery.draft ?? config.lowBatteryThreshold}
          min={0}
          max={50}
          step={5}
          suffix="%"
          onChange={lowBattery.slide}
          onCommitEnd={lowBattery.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("类型筛选")} desc={tr("只显示某一类设备")}>
        <Dropdown
          value={filterType}
          onChange={(v) => update({ filterType: v })}
          options={[
            { id: "all", label: tr("全部") },
            { id: "音频", label: tr("音频") },
            { id: "鼠标", label: tr("鼠标") },
            { id: "键盘", label: tr("键盘") },
            { id: "手表", label: tr("手表") },
            { id: "手柄", label: tr("手柄") },
            { id: "打印机", label: tr("打印机") },
            { id: "手机", label: tr("手机") },
            { id: "触控笔", label: tr("触控笔") },
            /* F7-06：这两类是 Rust 侧真实会返回的类型（bluetooth.rs
               device_type_from_cod：0x05 → 外设、0x07 → 穿戴；名称推断不出
               类型时才走 CoD 兜底），下拉里没有它们时这些设备永远筛不出来。
               与 BluetoothWidget 的 `device_type === filterType` 精确比对同口径。 */
            { id: "外设", label: tr("外设") },
            { id: "穿戴", label: tr("穿戴") },
            { id: "其他", label: tr("其他") }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("排序方式")} desc={tr("设备列表的排序规则")}>
        <Dropdown
          value={sortBy}
          onChange={(v) => update({ sortBy: v })}
          options={[
            { id: "default", label: tr("默认顺序") },
            { id: "battery", label: tr("按电量") },
            { id: "name", label: tr("按名称") },
            { id: "type", label: tr("按类型") }
          ]}
        />
      </SettingRow>
      <p className="tm-note">{tr("提示：单击设备圆环可快速连接/断开（经典蓝牙）；右键圆环或空白处有更多操作。")}</p>
    </>
  );
}

/* ------------------------------------------------------------------ *
 * 剪贴板历史组件的设置（原「常规 → 隐私」区整体迁入）：三个采集开关只写
 * settings-store 的 general.clipboard，Rust 监听线程每次捕获前从 SQLite
 * 镜像实时读取，位置变化不影响生效链路；目录/清空操作一并跟过来。
 * ------------------------------------------------------------------ */
export function ClipboardConfig() {
  const tr = useT();
  const clip = useSettingsStore(useShallow((s) => s.general.clipboard));
  const safeTimeout = useSafeTimeout();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [clearing, setClearing] = useState(false);
  const flash = (ok: boolean, text: string) => {
    setMsg({ ok, text });
    safeTimeout(() => setMsg(null), 2600);
  };
  /* MF-6（MF-1 同型，单写者潜伏面）：整节切片写前现取最新基底，与 media
     切片口径统一——防未来新增写者（如跨窗快捷开关）时复发整节回退。 */
  const patch = (p: Partial<ClipboardPrivacySettings>) => {
    const cur = useSettingsStore.getState().general.clipboard;
    useSettingsStore.getState().setGeneral({ clipboard: { ...cur, ...p } });
  };

  const clearAll = async () => {
    if (clearing) return;
    const ok = await confirmDialog({
      title: tr("清空剪贴板历史"),
      message: tr("将删除全部已记录的文本与图片条目（含置顶），不可恢复。"),
      confirmLabel: tr("清空"),
      danger: true
    });
    if (!ok) return;
    setClearing(true);
    try {
      await clearClipboardHistory();
      flash(true, tr("剪贴板历史已清空"));
    } catch (err) {
      flash(false, tr("清空失败：{err}", { err: String(err) }));
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <SettingToggleRow
        icon={ClipboardList}
        title="剪贴板历史"
        desc="记录复制的文本与图片"
        on={clip.enabled}
        onChange={(v) => patch({ enabled: v })}
      />
      {clip.enabled && (
        <>
          <SettingToggleRow
            id="general.clipboard-images"
            title="记录图片"
            desc="图片条目转存到本地 clip 目录"
            on={clip.captureImages}
            onChange={(v) => patch({ captureImages: v })}
          />
          <SettingToggleRow
            id="general.clipboard-files"
            title="记录文件"
            desc="文件资源管理器里复制的文件记为文件条目"
            on={clip.captureFiles}
            onChange={(v) => patch({ captureFiles: v })}
          />
          <SettingToggleRow
            id="general.clipboard-source"
            title="记录来源进程"
            desc="同时记下复制时所在应用的进程名（默认关闭）"
            on={clip.recordSource}
            onChange={(v) => patch({ recordSource: v })}
          />
          <SettingToggleRow
            id="general.clipboard-link-open"
            title="复制链接快捷打开"
            desc="复制纯链接时灵动岛弹出点击即开的提示条"
            on={clip.linkPopup}
            onChange={(v) => patch({ linkPopup: v })}
          />
        </>
      )}
      <SettingRow title={tr("剪贴板数据目录")} desc={tr("只保存在本机，不上传；最多保留 500 条、30 天")}>
        {isTauri() && (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              className="tm-btn-secondary"
              data-interactive
              onClick={() => {
                void invoke("open_clipboard_dir").catch(() => {});
              }}
            >
              {tr("打开目录")}
            </button>
            <button className="tm-btn-danger" data-interactive disabled={clearing} onClick={clearAll}>
              {clearing ? tr("清空中…") : tr("清空历史")}
            </button>
          </div>
        )}
      </SettingRow>
      {msg && (
        <span className={msg.ok ? "tm-setting-saved" : "tm-setting-error"} role="status">
          {msg.text}
        </span>
      )}
    </>
  );
}
