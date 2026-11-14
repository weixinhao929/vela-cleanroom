/**
 * 编组设置页（R5：从 widget-configs.tsx 搬出）：成员管理 + 组级透明度 + 解散。
 */

import { useEffect } from "react";
import { Check, LayoutGrid, Trash2 } from "lucide-react";
import { getWidgetMeta } from "../../widget/registry";
import { useWidgetUIStore, useWidgetStore } from "../../widget/widget-store";
import { useT } from "../../i18n-lite";
import { confirmDialog } from "../../components/PromptDialog";
import { widgetDisplayName } from "../../widget/display-name";
import { promptRenameGroup, promptRenameInstance } from "../../widget/rename";
import { type Page, SectionTitle, SettingRow } from "./shared";
import { addGroupMember, moveGroupMember } from "../../widget/store/domain/group-member-ops";
import { M3Slider as Slider } from "../../components/ui/M3Slider";

export function GroupConfigPage({ groupId, onNavigate }: { groupId: string; onNavigate: (p: Page) => void }) {
  const tr = useT();
  const group = useWidgetStore((s) => s.groups.find((g) => g.id === groupId));
  const instances = useWidgetStore((s) => s.instances);
  const previewOpacity = useWidgetUIStore((s) =>
    s.opacityPreview && s.opacityPreview.id === groupId ? s.opacityPreview.value : null
  );

  /* T-9（第三轮审查修复）：组级透明度滑条同款卸载兜底——拖动中导航离开
     本页时 onCommitEnd 不再触发，按预览值落盘防预览残留。 */
  useEffect(
    () => () => {
      const st = useWidgetStore.getState();
      const pv = useWidgetUIStore.getState().opacityPreview;
      if (pv && pv.id === groupId) {
        st.setOpacityPreview(null);
        st.updateGroup(groupId, { opacity: pv.value });
      }
    },
    [groupId]
  );

  /* 组被解散/删除后配置页失去主体：回当前视图小组件列表。 */
  useEffect(() => {
    if (!group) onNavigate("widgets");
  }, [group, onNavigate]);

  if (!group) return null;

  const members = group.memberIds
    .map((id) => instances.find((i) => i.id === id))
    .filter((i): i is NonNullable<typeof i> => !!i);

  /* R8：把当前视图未编组的小组件加入本编组（此前只能靠桌面拖拽）。走
     mergeIntoGroup 的并入分支（脉冲 + 激活标签切到新成员，与拖入同语义）。 */
  const ungrouped = instances.filter((i) => !i.groupId);
  const addMember = (id: string) => addGroupMember(groupId, id);
  /* R8：设置页成员重排（与桌面拖标签同一 store 写入，桌面侧 FLIP 让位）。
     §2.2：骨架收口在 group-member-ops，与就地编组面板共用一份。 */
  const moveMember = (idx: number, dir: -1 | 1) => moveGroupMember(groupId, idx, dir);

  return (
    <section className="tm-section">
      <SectionTitle>
        {group.name?.trim() || tr("编组")} · {tr("{n} 个成员", { n: members.length })}
      </SectionTitle>

      {/* R9：组名——侧栏 / 本页标题 / 无障碍标签显示用；留空回落「编组」。 */}
      <SettingRow title={tr("组名")} desc={tr("用于设置侧栏与无障碍标签；留空显示「编组」")}>
        <button className="tm-btn-secondary" data-interactive onClick={() => void promptRenameGroup(groupId, tr)}>
          {group.name?.trim() || tr("重命名")}
        </button>
      </SettingRow>

      {/* 组级：透明度（容器壳背景；成员自身透明度仍在各自配置页，逐级相乘） */}
      <SettingRow title={tr("透明度")} desc={tr("作用于编组容器背景，与成员自身透明度逐级相乘")}>
        <Slider
          label={tr("透明度")}
          value={Math.round((previewOpacity ?? group.opacity ?? 1) * 100)}
          min={0}
          max={100}
          step={1}
          suffix="%"
          onChange={(v) => useWidgetStore.getState().setOpacityPreview({ id: groupId, value: v / 100 })}
          onCommitEnd={() => {
            const st = useWidgetStore.getState();
            const pv = useWidgetUIStore.getState().opacityPreview;
            st.setOpacityPreview(null);
            if (pv && pv.id === groupId) st.updateGroup(groupId, { opacity: pv.value });
          }}
        />
      </SettingRow>

      {/* 成员（下一级）：切换显示 / 重命名标签 / 移出编组；成员深度设置走各自配置页。
          名称走 widgetDisplayName（含重命名 label）——与桌面标签/花瓣/卡片标题同源同步。 */}
      <div className="tm-setting-row" style={{ display: "block" }}>
        <div className="tm-setting-label" style={{ marginBottom: 8 }}>
          {tr("成员")}
        </div>
        <div className="tm-widget-list">
          {members.map((m, idx) => {
            const meta = getWidgetMeta(m.type);
            const Icon = meta?.icon ?? LayoutGrid;
            const active = m.id === group.activeId;
            return (
              <div className="tm-widget-row" key={m.id}>
                <span className="tm-widget-name" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Icon size={15} />
                  {widgetDisplayName(m.type, m.id, instances, tr)}
                  {active && (
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        fontSize: 12,
                        color: "var(--accent)"
                      }}
                    >
                      <Check size={12} /> {tr("显示中")}
                    </span>
                  )}
                </span>
                {/* R8：设置页重排（上移/下移）——桌面拖标签的同一 store 写入。 */}
                <button
                  className="tm-btn-secondary"
                  disabled={idx === 0}
                  aria-label={tr("上移")}
                  title={tr("上移")}
                  onClick={() => moveMember(idx, -1)}
                  data-interactive
                >
                  ↑
                </button>
                <button
                  className="tm-btn-secondary"
                  disabled={idx === members.length - 1}
                  aria-label={tr("下移")}
                  title={tr("下移")}
                  onClick={() => moveMember(idx, 1)}
                  data-interactive
                >
                  ↓
                </button>
                {/* S10：直达成员自身配置页（此前只有侧栏绕行一跳）。 */}
                <button
                  className="tm-btn-secondary"
                  onClick={() => onNavigate(`widget-config-${m.id}`)}
                  data-interactive
                >
                  {tr("设置")}
                </button>
                {/* R3：重命名统一入口（与桌面标签/配置弹层同一实现，含撤销）。 */}
                <button
                  className="tm-btn-secondary"
                  onClick={() => void promptRenameInstance(m.id, tr)}
                  data-interactive
                >
                  {tr("重命名")}
                </button>
                {!active && (
                  <button
                    className="tm-btn-secondary"
                    onClick={() => useWidgetStore.getState().switchGroupTab(groupId, m.id)}
                    data-interactive
                  >
                    {tr("设为显示")}
                  </button>
                )}
                <button
                  className="tm-btn-danger"
                  onClick={() => useWidgetStore.getState().removeGroupMember(groupId, m.id)}
                  data-interactive
                >
                  {tr("移出编组")}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* R8：添加成员——当前视图未编组的小组件一键并入（此前只能桌面拖拽）。 */}
      <SettingRow stack title={tr("添加成员")} desc={tr("把当前视图未编组的小组件加入本编组")}>
        {ungrouped.length === 0 ? (
          <div className="tm-setting-desc">{tr("没有未编组的小组件可添加")}</div>
        ) : (
          <div className="tm-shortcut-builtin">
            {ungrouped.map((u) => {
              const uMeta = getWidgetMeta(u.type);
              const UIcon = uMeta?.icon ?? LayoutGrid;
              return (
                <button
                  key={u.id}
                  className="tm-builtin-chip"
                  onClick={() => addMember(u.id)}
                  title={widgetDisplayName(u.type, u.id, instances, tr)}
                  data-interactive
                >
                  <UIcon size={13} />
                  {widgetDisplayName(u.type, u.id, instances, tr)}
                </button>
              );
            })}
          </div>
        )}
      </SettingRow>

      <div className="tm-config-danger">
        <button
          className="tm-btn-danger"
          onClick={async () => {
            if (
              await confirmDialog({
                title: tr("解散编组"),
                message: tr("解散后成员回到编组前的原位（不删除小组件）。确定继续？"),
                confirmLabel: tr("解散编组"),
                danger: true
              })
            ) {
              useWidgetStore.getState().disbandGroup(groupId);
              onNavigate("widgets");
            }
          }}
          data-interactive
        >
          <Trash2 size={14} /> {tr("解散编组")}
        </button>
        {/* R8：与桌面右键/配置弹层对等——设置页此前只有「解散」，更重的
            「删除整组」（N 个组件进回收站）反而无入口。 */}
        <button
          className="tm-btn-danger"
          onClick={async () => {
            if (
              await confirmDialog({
                title: tr("删除整组"),
                message: tr("将删除组内全部小组件并移入回收站（可撤销）。确定继续？"),
                confirmLabel: tr("删除整组"),
                danger: true
              })
            ) {
              useWidgetStore.getState().removeGroup(groupId);
              onNavigate("widgets");
            }
          }}
          data-interactive
        >
          <Trash2 size={14} /> {tr("删除整组")}
        </button>
      </div>
    </section>
  );
}
