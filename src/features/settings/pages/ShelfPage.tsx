/**
 * 设置页 · 悬浮球（原「组件环绕球 / 组件侧栏 / 悬浮文件夹」）。
 *
 * 悬浮球是桌面层形态，没有「实例」可依附，所以全部配置都在这一个页面里：
 * 开关 / 悬浮最上方 / 展开方式 / 固定弹开 / 球的大小 / 引力 / 卡片大小 /
 * 字号 / 位置 / 成员清单。
 *
 * 「引力」是环绕半径的 UI 形态：滑条往右 = 卡片离中间的球更近（半径更小），
 * 配置里仍存 px 半径——不迁移旧载荷，也不出现“配置显示 ≠ 实际生效”。
 *
 * 位置本体不在这里调：桌面上拖球即移动（直接落盘）。这里只给「回到默认位置」
 * ——把比例写回默认值，比两个滑条更符合“拖”的直觉。
 *
 * 跨窗：改动走 widget-store 的 setShelf（按 (屏, 视图) 落盘到后端权威）→
 * state:layout 即时投影到桌面层，不等重启。
 *
 * 成员清单只做「移出成员表」——不在这里改几何。「移回画布」在桌面环绕的
 * 右键菜单里做，因为只有桌面层能判定「原位是否被占用」并挑最近空位；
 * 设置窗若自己写实例坐标，会和桌面层的在途布局互相覆盖。
 */
import { useMemo } from "react";
import {
  ArrowUpToLine,
  ChevronsLeftRight,
  CircleDot,
  CornerUpLeft,
  Droplets,
  GlassWater,
  Globe,
  Hash,
  Layers,
  Magnet,
  Orbit,
  Palette,
  Pin,
  Type
} from "lucide-react";
import { useT } from "../../../i18n-lite";
import { useSliderDraft } from "../../../lib/use-slider-draft";
import { useWidgetStore } from "../../../widget/widget-store";
import { getWidgetMeta } from "../../../widget/registry";
import { widgetDisplayName } from "../../../widget/display-name";
import { shelfScopeInstances } from "../../../widget/store/persist/shelf";
import {
  SHELF_BALL_ALPHA_MAX,
  SHELF_BALL_ALPHA_MIN,
  SHELF_BALL_BLUR_MAX,
  SHELF_BALL_BLUR_MIN,
  SHELF_BALL_SAT_MAX,
  SHELF_BALL_SAT_MIN,
  SHELF_BALL_MAX,
  SHELF_BALL_MIN,
  SHELF_FONT_SCALE_MAX,
  SHELF_FONT_SCALE_MIN,
  SHELF_GRAVITY_MAX,
  SHELF_GRAVITY_MIN,
  SHELF_MINI_W_MAX,
  SHELF_MINI_W_MIN,
  SHELF_X_DEFAULT,
  SHELF_Y_DEFAULT,
  shelfGravityFromRadius,
  shelfRadiusFromGravity
} from "../../../widget/shelf/shelf-config";
import { Segmented, SettingRow, SettingToggleRow, SectionTitle } from "../shared";
import { M3Slider as Slider } from "../../../components/ui/M3Slider";

export function ShelfPage() {
  const tr = useT();
  const shelf = useWidgetStore((s) => s.shelf);
  const setShelf = useWidgetStore((s) => s.setShelf);
  const instances = useWidgetStore((s) => s.instances);
  const activeView = useWidgetStore((s) => s.activeView);
  const views = useWidgetStore((s) => s.views);

  /* 三根滑条走草稿（拖动期只进本地草稿，松手一次落盘）——与 DockPage 同款：
     逐 input 事件落盘会连带写 SQLite 镜像 + 跨窗广播 + 窗口对账。 */
  const gravity = useSliderDraft((v) => setShelf({ radius: shelfRadiusFromGravity(v) }));
  const ballSize = useSliderDraft((v) => setShelf({ ballSize: v }));
  const miniW = useSliderDraft((v) => setShelf({ miniW: v }));
  const fontScale = useSliderDraft((v) => setShelf({ fontScale: v / 100 }));
  /* 玻璃参数：显示 %（着色 / 饱和）与 px（模糊），存原值（0–1 / px）。 */
  const ballAlpha = useSliderDraft((v) => setShelf({ ballAlpha: v / 100 }));
  const ballBlur = useSliderDraft((v) => setShelf({ ballBlur: v }));
  const ballSat = useSliderDraft((v) => setShelf({ ballSat: v / 100 }));

  const triggers = [
    { id: "hover" as const, label: tr("悬停") },
    { id: "click" as const, label: tr("单击") }
  ];
  const scopes = [
    { id: "view" as const, label: tr("跟随视图") },
    { id: "global" as const, label: tr("全局共用") }
  ];

  /* 全局环绕的成员可能来自别的视图（本窗内存态只有活动视图），列表要按
     作用域取实例池，否则跨视图成员会显示成「组件缺失」。 */
  const scopeInstances = useMemo(
    () => shelfScopeInstances({ scope: shelf.scope }, views, activeView, instances),
    [shelf.scope, views, activeView, instances]
  );
  const viewNames = useMemo(() => new Map(views.map((v) => [v.id, v.name] as const)), [views]);

  const rows = useMemo(
    () =>
      shelf.members.map((m) => {
        const view = m.view ?? activeView;
        return {
          id: m.instanceId,
          view,
          inst: scopeInstances.find((i) => i.id === m.instanceId)
        };
      }),
    [shelf.members, scopeInstances, activeView]
  );

  const viewName = views.find((v) => v.id === activeView)?.name ?? tr("当前视图");

  return (
    <>
      <section className="tm-section">
        <SectionTitle text={tr("悬浮球")} />
        <p className="tm-setting-desc">
          {tr("桌面上的悬浮球：弹开后迷你小组件沿弧线展开、静止落位（成员多或空间不足自动切网格）")}
          {" · "}
          {shelf.scope === "global" ? tr("全局共用") : `${tr("当前视图")}：${tr(viewName)}`}
        </p>
        <SettingToggleRow
          icon={Orbit}
          id="shelf.enabled"
          title="启用悬浮球"
          desc="在桌面上放一颗悬浮球：悬停或单击弹开，迷你小组件围着它展开"
          on={shelf.enabled}
          onChange={(v) => setShelf({ enabled: v })}
        />
        <SettingRow
          icon={Globe}
          id="shelf.scope"
          title="作用范围"
          desc="跟随视图：每个视图一颗球、各管各的成员；全局共用：所有视图共用一颗球，可把不同视图的组件收进同一个环绕"
        >
          <Segmented value={shelf.scope} options={scopes} onChange={(v) => setShelf({ scope: v })} />
        </SettingRow>
        <SettingToggleRow
          icon={ArrowUpToLine}
          id="shelf.float"
          title="悬浮最上方"
          desc="悬浮球显示在其他应用窗口上方；关闭时贴在桌面层，普通窗口可以盖住它"
          on={shelf.float}
          onChange={(v) => setShelf({ float: v })}
        />
        <SettingRow
          icon={Orbit}
          id="shelf.trigger"
          title="展开方式"
          desc="悬停即弹开（单击=钉住常驻）；或只在单击时开合"
        >
          <Segmented value={shelf.trigger} options={triggers} onChange={(v) => setShelf({ trigger: v })} />
        </SettingRow>
        <SettingToggleRow
          icon={Pin}
          id="shelf.pin"
          title="固定弹开"
          desc="固定后环绕常驻展开，重启与切视图都保持；不固定时指针移开即合上"
          on={shelf.pinnedOpen}
          onChange={(v) => setShelf({ pinnedOpen: v })}
        />
        <SettingRow
          icon={CircleDot}
          id="shelf.ball-size"
          title="球的大小"
          desc="悬浮球的直径；越大越醒目好点，越小越不挡桌面。球心位置与拖拽边界会一起跟随"
        >
          <Slider
            label="球的大小"
            value={ballSize.draft ?? shelf.ballSize}
            min={SHELF_BALL_MIN}
            max={SHELF_BALL_MAX}
            step={2}
            suffix="px"
            onChange={ballSize.slide}
            onCommitEnd={ballSize.commitEnd}
          />
        </SettingRow>
        <SettingToggleRow
          icon={Hash}
          id="shelf.ball-count"
          title="球面数字"
          desc="在球心显示环绕里的组件数量；关掉后只剩玻璃球面（空悬停球的轨道图标仍保留）"
          on={shelf.ballShowCount}
          onChange={(v) => setShelf({ ballShowCount: v })}
        />
        <SettingRow
          icon={Droplets}
          id="shelf.ball-alpha"
          title="玻璃着色"
          desc="球面颜色的不透明度：调低接近清玻璃（只剩高光和描边），100% 回到不透明"
        >
          <Slider
            label="玻璃着色"
            value={ballAlpha.draft ?? Math.round(shelf.ballAlpha * 100)}
            min={Math.round(SHELF_BALL_ALPHA_MIN * 100)}
            max={Math.round(SHELF_BALL_ALPHA_MAX * 100)}
            step={1}
            suffix="%"
            onChange={ballAlpha.slide}
            onCommitEnd={ballAlpha.commitEnd}
          />
        </SettingRow>
        <SettingRow
          icon={GlassWater}
          id="shelf.ball-blur"
          title="玻璃磨砂"
          desc="磨砂球背后的内容（组件、面板等页面内容；悬在纯桌面上方时是清玻璃透视，磨不到系统桌面）"
        >
          <Slider
            label="玻璃磨砂"
            value={ballBlur.draft ?? shelf.ballBlur}
            min={SHELF_BALL_BLUR_MIN}
            max={SHELF_BALL_BLUR_MAX}
            step={1}
            suffix="px"
            onChange={ballBlur.slide}
            onCommitEnd={ballBlur.commitEnd}
          />
        </SettingRow>
        <SettingRow
          icon={Palette}
          id="shelf.ball-saturate"
          title="玻璃饱和"
          desc="透过球看到的颜色更鲜艳还是更灰：100% 不变，调高提亮、调低去色"
        >
          <Slider
            label="玻璃饱和"
            value={ballSat.draft ?? Math.round(shelf.ballSat * 100)}
            min={Math.round(SHELF_BALL_SAT_MIN * 100)}
            max={Math.round(SHELF_BALL_SAT_MAX * 100)}
            step={5}
            suffix="%"
            onChange={ballSat.slide}
            onCommitEnd={ballSat.commitEnd}
          />
        </SettingRow>
        <SettingRow
          icon={Magnet}
          id="shelf.gravity"
          title="引力"
          desc="越大，周围的小组件离中间的球越近；越小越松散。布局总会避开屏幕边缘，不会把卡片甩出去"
        >
          <Slider
            label="引力"
            value={gravity.draft ?? shelfGravityFromRadius(shelf.radius)}
            min={SHELF_GRAVITY_MIN}
            max={SHELF_GRAVITY_MAX}
            step={1}
            suffix="%"
            onChange={gravity.slide}
            onCommitEnd={gravity.commitEnd}
          />
        </SettingRow>
        <SettingRow
          icon={ChevronsLeftRight}
          id="shelf.card-size"
          title="卡片大小"
          desc="绕球转的迷你卡宽度；高度按同款比例走"
        >
          <Slider
            label="卡片大小"
            value={miniW.draft ?? shelf.miniW}
            min={SHELF_MINI_W_MIN}
            max={SHELF_MINI_W_MAX}
            step={4}
            suffix="px"
            onChange={miniW.slide}
            onCommitEnd={miniW.commitEnd}
          />
        </SettingRow>
        <SettingRow
          icon={CornerUpLeft}
          id="shelf.position"
          title="位置"
          desc="桌面上拖球即可移动到任何位置（包括屏幕四边与角落），位置按比例记住"
        >
          <button
            type="button"
            className="tm-btn-secondary"
            onClick={() => setShelf({ x: SHELF_X_DEFAULT, y: SHELF_Y_DEFAULT })}
          >
            {tr("回到默认位置")}
          </button>
        </SettingRow>
        <SettingRow icon={Type} id="shelf.font-scale" title="字号" desc="只作用于环绕子树，不影响画布上的组件">
          <Slider
            label="字号"
            value={fontScale.draft ?? Math.round(shelf.fontScale * 100)}
            min={Math.round(SHELF_FONT_SCALE_MIN * 100)}
            max={Math.round(SHELF_FONT_SCALE_MAX * 100)}
            step={5}
            suffix="%"
            onChange={fontScale.slide}
            onCommitEnd={fontScale.commitEnd}
          />
        </SettingRow>
      </section>

      <section className="tm-section">
        <SectionTitle id="shelf.members">
          {tr("当前成员")} <span className="tm-sidebar-count">{rows.length}</span>
        </SectionTitle>
        <p className="tm-setting-desc">
          {shelf.scope === "global"
            ? tr("全局环绕：所有视图共用这颗球，成员可来自不同视图；切换视图不会改变成员")
            : tr("环绕里的组件仍属于当前视图，切换视图会换一整套成员与顺序")}
        </p>
        {shelf.scope === "global" && (
          <p className="tm-setting-desc">
            {tr("把别的视图的成员拖到桌面时会询问：放到当前视图，还是移回它原来的视图")}
          </p>
        )}
        {rows.length === 0 && <p className="tm-setting-desc">{tr("还没有组件")}</p>}
        {rows.map(({ id, inst, view }) => (
          <SettingRow
            key={id}
            icon={inst ? (getWidgetMeta(inst.type)?.icon ?? Layers) : Layers}
            title={inst ? widgetDisplayName(inst.type, id, scopeInstances, tr) : tr("组件缺失")}
            desc={
              inst
                ? [
                    tr(getWidgetMeta(inst.type)?.name ?? inst.type),
                    shelf.scope === "global" ? viewNames.get(view) : null
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : tr("组件缺失")
            }
          >
            <button
              type="button"
              className="tm-btn-secondary"
              onClick={() =>
                setShelf({ members: useWidgetStore.getState().shelf.members.filter((m) => m.instanceId !== id) })
              }
            >
              {tr("移除")}
            </button>
          </SettingRow>
        ))}
        {rows.length > 0 && (
          <SettingRow
            icon={CornerUpLeft}
            title={tr("全部移回画布")}
            desc="只移出成员表，组件回到画布原位；不删除任何数据"
          >
            <button type="button" className="tm-btn-secondary" onClick={() => setShelf({ members: [] })}>
              {tr("全部移回画布")}
            </button>
          </SettingRow>
        )}
      </section>

      <section className="tm-section">
        <p className="tm-setting-desc">
          {tr("关掉悬浮球不会解散收纳：组件只是回到画布原位。拖动球可以把它挪到任何位置。")}
        </p>
      </section>
    </>
  );
}
