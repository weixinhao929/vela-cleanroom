/**
 * 课程表小组件：Excel/CSV 导入解析、周视图网格 + 列表双视图、当前课程
 * 高亮（30s tick）、冲突检测、节假日调休标注与周次导航。列表分桶排序
 * 已收敛为 byDay memo（P-perf）。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  CalendarArrowDown,
  CalendarDays,
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Copy,
  Ellipsis,
  Eraser,
  FileSpreadsheet,
  Layers,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  Upload
} from "lucide-react";
import { openContextMenu, type ContextMenuItem } from "../../components/ContextMenu";
import { invoke, isTauri } from "../../lib/tauri";
import { commandErrorMessage } from "../../lib/command-error";
import { pickFilePath } from "../../lib/file-dialog";
import { useT } from "../../i18n-lite";
import { confirmDialog, promptDialog } from "../../components/PromptDialog";
import { useWidgetConfigValues } from "../widget-config";
import {
  activeProfileIdOf,
  formatWeeks,
  inferTotalWeeks,
  loadProfiles,
  mondayOf,
  parseISODate,
  parseTimetableRows,
  profilesWrite,
  sessionColors,
  sessionsInWeek,
  toISODate,
  weekNumberFor,
  type TimetableData,
  type TimetableSemesterPatch,
  type TimetableSession
} from "../timetable";
import { resolveSectionTimes } from "../timetable-clock";
import {
  downloadIcs,
  draftConflicts,
  findConflicts,
  todayClassSlots,
  weekHolidayMarks,
  type TimetableConflict
} from "../timetable-extras";
import { WidgetSelect } from "../../components/WidgetSelect";
import { DatePicker } from "../../components/DatePicker";
import { useDismissable } from "../../lib/use-dismissable";
import { downloadTimetableXlsx } from "../timetable-xlsx";
import { DAY_NAMES, dialogKeyDown, type Preview } from "./timetable-shared";
import { TimetableImportPreview, TimetableSessionEditor } from "./timetable-dialogs";
import { useNow } from "../../lib/use-now";
import { useSafeTimeout } from "../../lib/use-safe-timeout";
import { uiZoom } from "../../lib/ui-zoom";

/**
 * 课程表小组件（Wakeup 风格周视图）。
 *
 * 数据流：小组件配置里的 `data` 字段（useWidgetConfig 持久化 + 跨窗口同步）。
 * 导入：pick_file → Rust read_excel_sheet（xlsx/xls/ods/csv → 字符串矩阵）。
 * parseTimetableRows 语义解析（网格式/清单式自适应）→ 预览确认 → 写入配置。
 */
export function TimetableWidget({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const { config, update } = useWidgetConfigValues(instanceId, "timetable");
  const safeTimeout = useSafeTimeout();
  /* W-019 多方案：profiles 持有全部课表，data 始终镜像激活方案（旧读取方式零改动）。 */
  const profiles = useMemo(
    () => loadProfiles(config),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- config 整体即失效信号
    [config.profiles, config.data, config.activeProfile]
  );
  const activeId = activeProfileIdOf(config, profiles);
  const activeProfile = profiles.find((p) => p.id === activeId) ?? null;
  const data = activeProfile?.data ?? null;
  /** 写入当前方案（含镜像 data / cleared 标记）：唯一出口在 timetable.profilesWrite。 */
  const writeActive = (next: TimetableData | null) => {
    update(profilesWrite(config, { kind: "data", data: next }));
  };
  /** 切换激活方案。 */

  const switchProfile = (id: string) => {
    if (id === activeId) return;
    update(profilesWrite(config, { kind: "activate", profileId: id }));
  };

  const showLocation = config.showLocation;
  const showWeeksBadge = config.showWeeksBadge;
  const showTimes = config.showTimes;
  const compact = config.compact;
  /* 固定每日节次数（0=跟随课表数据自动）与课程格尺寸（px，0=自适应）。
     P1-7：cellWidth 的「非 0 但不足 24」死区值由 schema 统一吸附到 24。 */
  const totalSections = config.totalSections;
  const cellHeight = config.cellHeight;
  const cellWidth = config.cellWidth;
  /* 节次起止：显示 / ICS / 提醒统一走 resolveSectionTimes（唯一推导入口，
     结束时间缺失按「开始 + 45 分钟」逐节回退）。 */
  const { starts: sectionTimes, ends: sectionTimesEnd } = useMemo(
    () => resolveSectionTimes({ sectionTimes: config.sectionTimes, sectionTimesEnd: config.sectionTimesEnd }),
    [config.sectionTimes, config.sectionTimesEnd]
  );
  /* ---- 派生数据（hooks 必须全部先于早退 return，否则切空态会崩） ---- */
  // useNow 共享 ticker 每 30s 刷新：today 冻结于挂载时刻会在跨零点后错乱（G-审计）。
  const now = useNow();
  const today = now;
  const currentWeek = data ? weekNumberFor(today, data.semesterStart, data.totalWeeks) : 1;
  /* 假期门控：钳制口径会把学期前/后压进 [1,totalWeeks]，寒暑假期间「第 1 周」
     会伪装成本周——今天高亮 / 回到本周 / 实时状态条必须以 `clamp: false` 的
     原始周号判定（与今日课程 / 日历同步 / 上课提醒同源同口径）。 */
  const rawWeek = data ? weekNumberFor(today, data.semesterStart, { clamp: false }) : null;
  const inSemester = !!data && rawWeek !== null && rawWeek >= 1 && rawWeek <= data.totalWeeks;
  const [viewWeek, setViewWeek] = useState(currentWeek);
  useEffect(() => {
    setViewWeek(currentWeek);
  }, [currentWeek]);
  /* P3：切到总周数更少的方案时，浏览中的 viewWeek 可能越过新方案上限
     （currentWeek 数值恰好相同时上面的 effect 不触发），徽标/空表按越界
     周渲染。切换方案或总周数变化时钳到边界内。 */
  useEffect(() => {
    if (!data) return;
    setViewWeek((w) => Math.min(w, data.totalWeeks));
  }, [data, activeId]);

  const [preview, setPreview] = useState<Preview | null>(null);
  const [importError, setImportError] = useState("");
  /** 正在编辑的课程：null=关闭弹层，"new"=新建；否则为已有课程 id。 */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteSession, setConfirmDeleteSession] = useState(false);

  /** 悬停「同格多课」/「冲突计数」时的浮层：list = 该时段课程清单；
   *  pairs = 全表冲突对（点条目可直接跳去编辑）。Portal 到 body。 */
  const [conflictHover, setConflictHover] = useState<{
    x: number;
    y: number;
    list: TimetableSession[];
    pairs?: TimetableConflict[];
  } | null>(null);
  /** 冲突浮层退场：先播 120ms 缩放淡出再卸载（动画机会 #117）。 */
  const [tipClosing, setTipClosing] = useState(false);
  /* 退场定时器代数：120ms 内又悬停到别的冲突格时，旧定时器不得把新浮层卸掉。 */
  const tipCloseSeq = useRef(0);
  const showConflictTip = (cell: { x: number; y: number; list: TimetableSession[]; pairs?: TimetableConflict[] }) => {
    tipCloseSeq.current++;
    setTipClosing(false);
    setConflictHover(cell);
  };
  const closeConflictTip = () => {
    const seq = ++tipCloseSeq.current;
    setTipClosing(true);
    // 200ms：浮层条目可点击后需要留出从课程格移入浮层的指针飞行时间。
    safeTimeout(() => {
      if (tipCloseSeq.current !== seq) return;
      setConflictHover(null);
      setTipClosing(false);
    }, 200);
  };
  /** 指针移入浮层本体：取消已排定的退场（悬停意图链）。 */
  const holdConflictTip = () => {
    tipCloseSeq.current++;
    setTipClosing(false);
  };
  /** 点击浮层条目：立即卸载并打开对应课程的编辑弹层。 */
  const pickTipSession = (id: string) => {
    tipCloseSeq.current++;
    setConflictHover(null);
    setTipClosing(false);
    openEditing(id);
  };
  /* 触控板横向手势一次会连发几十个 wheel 事件，不节流会一口气跳多周。 */
  const lastWheelWeekAt = useRef(0);

  /** 切周方向：+1 前进左入，-1 后退右入；纯淡入（节次/时间列变化，#115/#122）。 */
  const weekDir = useRef(0);

  /** 弹层退场：先播 150ms 淡出再卸载（#116）。R10-P3：带代数——退场期间若
      新弹层打开，代数自增使旧定时器回调失效（此前 150ms 内新开的弹层会被
      旧的 setEditingId(null)/setPreview(null) 误杀，点击静默丢失）。 */
  const [modalClosing, setModalClosing] = useState(false);
  const modalGen = useRef(0);
  const closeModalSoon = (fn: () => void) => {
    if (modalClosing) return;
    setModalClosing(true);
    const gen = ++modalGen.current;
    safeTimeout(() => {
      if (modalGen.current === gen) fn();
      setModalClosing(false);
    }, 150);
  };
  /** 打开弹层：作废在飞的退场定时器（配合 closeModalSoon 的代数闸）。 */
  const cancelModalClose = () => {
    modalGen.current += 1;
    setModalClosing(false);
  };
  const openEditing = (id: string) => {
    cancelModalClose();
    setEditingId(id);
  };

  /** 网格滚动边缘渐隐状态（顶/底还能滚则提示「下方还有节次」，#118）。 */
  const [scrollEdge, setScrollEdge] = useState({ top: false, bottom: false });

  /** 触摸/拖拽横向滑动切周的起点（无手势时为空）。 */
  const swipeStart = useRef<{ x: number; y: number } | null>(null);

  /** 网格滚动容器：纵向滚轮始终翻看节次（12+ 节课表在悬浮窗里靠它
      上下滚动），并阻止 Chromium 在仅有横向溢出时把纵滚轮转成横滚。
      网格用 key 重挂载来重触发切周动画，监听需随挂载重绑。 */
  const gridRef = useRef<HTMLDivElement>(null);

  /** 切换查看周次（越界自动 clamp）。 */
  const changeWeek = (dir: 1 | -1) => {
    if (!data) return;
    weekDir.current = dir;
    setViewWeek((w) => Math.max(1, Math.min(data.totalWeeks, w + dir)));
  };

  /* ---- 学期设置弹层（开学日期 / 总周数）：周次徽标即入口 ----
     此前小组件本体没有任何改开学日期的地方，只能进设置窗口找「学期第一周
     周一」；而周次算错（导入默认本周为第 1 周）是导入后第一件要改的事。 */
  const [semOpen, setSemOpen] = useState(false);
  const [semPos, setSemPos] = useState({ x: 0, y: 0 });
  const semBtnRef = useRef<HTMLButtonElement>(null);
  const semPopRef = useRef<HTMLDivElement>(null);
  const openSemEdit = () => {
    const r = semBtnRef.current?.getBoundingClientRect();
    /* gBCR 视觉坐标 → 布局单位：÷uiZoom（.tt-sem-pop 为 fixed 定位，消费处
       还与 innerWidth/innerHeight 布局值钳制比较；+6 偏移在布局空间不换算）。 */
    setSemPos(r ? { x: r.left / uiZoom(), y: r.bottom / uiZoom() + 6 } : { x: 12, y: 12 });
    setSemOpen((v) => !v);
  };
  useDismissable(semOpen, semPopRef, () => setSemOpen(false), { anchors: [semBtnRef], restoreFocus: true });
  /** 学期字段写入当前方案（沿用 writeActive 的 profiles + 镜像双写）。 */
  const writeSemester = (patch: TimetableSemesterPatch) => {
    if (!data) return;
    writeActive({ ...data, ...patch });
  };

  /** 保存新建/编辑的课程（与现有课时间重叠时先确认）。 */
  const saveSession = async (draft: Omit<TimetableSession, "id">) => {
    // 空态（无任何方案）不早退：profilesWrite 有「首次写入先落默认方案」的
    // 专门分支，下方 base 兜底同样为其准备。此前 `if (!activeProfile) return`
    // 让空态「手动添加课程」保存后静默无效——弹层不关、课程不写入。
    const base = data ?? {
      semesterStart: toISODate(mondayOf(new Date())),
      totalWeeks: 16,
      sessions: [],
      importedAt: Date.now()
    };
    const editing = editingId && editingId !== "new" ? base.sessions.find((s) => s.id === editingId) : undefined;
    const clean: TimetableSession = {
      id: editing ? editing.id : crypto.randomUUID(),
      name: draft.name,
      rawName: draft.rawName,
      day: draft.day,
      startSection: draft.startSection,
      endSection: draft.endSection,
      weeks: draft.weeks,
      weeksLabel: draft.weeksLabel,
      location: draft.location,
      teacher: draft.teacher,
      colorOverride: draft.colorOverride
    };
    const clashes = draftConflicts(clean, base.sessions, editing?.id);
    if (clashes.length) {
      const names = clashes
        .slice(0, 3)
        .map((c) => c.name)
        .join("、");
      const ok = await confirmDialog({
        title: tr("课程时间冲突"),
        message:
          tr("与以下课程在部分周次重叠：") + names + (clashes.length > 3 ? ` ${tr("等")}` : "") + tr("。仍要保存吗？"),
        confirmLabel: tr("仍要保存"),
        cancelLabel: tr("返回修改")
      });
      if (!ok) return;
    }
    const sessions = editing ? base.sessions.map((s) => (s.id === editing.id ? clean : s)) : [...base.sessions, clean];
    writeActive({ ...base, sessions });
    closeModalSoon(() => setEditingId(null));
    setConfirmDeleteSession(false);
  };

  const removeSession = () => {
    if (!data || !editingId || editingId === "new") return;
    if (!data.sessions.some((s) => s.id === editingId)) {
      setEditingId(null);
      setConfirmDeleteSession(false);
      return;
    }
    if (!confirmDeleteSession) {
      setConfirmDeleteSession(true);
      safeTimeout(() => setConfirmDeleteSession(false), 2000);
      return;
    }
    const sessions = data.sessions.filter((s) => s.id !== editingId);
    writeActive({ ...data, sessions });
    closeModalSoon(() => setEditingId(null));
    setConfirmDeleteSession(false);
  };

  /* W-023 总览模式：开启后不按周次过滤，单双周课程全部可见。 */
  const showAllWeeks = config.showAllWeeks;
  const weekSessions = useMemo(
    () => (data ? (showAllWeeks ? data.sessions : sessionsInWeek(data.sessions, viewWeek)) : []),
    [data, viewWeek, showAllWeeks]
  );
  const maxSection = useMemo(
    () => Math.min(30, Math.max(6, totalSections, ...(data ? data.sessions.map((s) => s.endSection) : []))),
    [data, totalSections]
  );
  /** 节次/时间列变化属于布局调整，不做方向化位移（#122）
      （必须在 maxSection 声明之后，避免 TDZ。） */
  useEffect(() => {
    weekDir.current = 0;
  }, [maxSection, showTimes]);

  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (el.scrollHeight <= el.clientHeight + 1) return;
      e.preventDefault();
      el.scrollTop += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [viewWeek, maxSection, showTimes]);
  const todayDay = ((today.getDay() + 6) % 7) + 1;
  /* 假期/学期外不算「本周」（见 rawWeek 注释）；仅工作日列与节假日弱化为展示开关。 */
  const isThisWeek = inSemester && viewWeek === currentWeek;
  const dayNames = config.hideWeekday ? DAY_NAMES.slice(0, 5) : DAY_NAMES;
  const dimRestDay = config.dimRestDay;
  const weekDates = useMemo(() => {
    if (!data) return null;
    const start = parseISODate(data.semesterStart);
    if (!start) return null;
    const base = mondayOf(start);
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(base);
      d.setDate(d.getDate() + (viewWeek - 1) * 7 + i);
      return d.getDate();
    });
  }, [data, viewWeek]);

  const byCell = useMemo(() => {
    const map = new Map<string, TimetableSession[]>();
    for (const s of weekSessions) {
      const key = `${s.day}:${s.startSection}`;
      const list = map.get(key) ?? [];
      list.push(s);
      map.set(key, list);
    }
    return map;
  }, [weekSessions]);

  /** 被跨节课程覆盖的格子（这些格子渲染 null，避免空格子压在课程块上）。 */
  const covered = useMemo(() => {
    const set = new Set<string>();
    for (const s of weekSessions) {
      for (let sec = s.startSection + 1; sec <= Math.min(s.endSection, maxSection); sec++) {
        set.add(`${s.day}:${sec}`);
      }
    }
    return set;
  }, [weekSessions, maxSection]);

  /** P-perf：列表视图按日分桶（已按起始节次排序）。此前渲染期对 7 天各做
      一遍 filter+sort（O(7n + Σk·logk)），随每次 30s tick / 状态变化重跑；
      收敛为数据变化时一次 O(n log n) 分桶排序。 */
  const byDay = useMemo(() => {
    const map = new Map<number, TimetableSession[]>();
    for (const s of weekSessions) {
      const list = map.get(s.day);
      if (list) list.push(s);
      else map.set(s.day, [s]);
    }
    for (const list of map.values()) list.sort((a, b) => a.startSection - b.startSection);
    return map;
  }, [weekSessions]);

  /** 全表冲突：涉事课程的 id 集合（周视图中以红色描边提示）+ 冲突对
      （头部计数按钮悬停时逐对列出）。 */
  const conflicts = useMemo(() => findConflicts(data?.sessions ?? []), [data]);
  const conflictIds = useMemo(() => {
    const set = new Set<string>();
    for (const c of conflicts) {
      set.add(c.a.id);
      set.add(c.b.id);
    }
    return set;
  }, [conflicts]);

  /** 当前视图周的节假日标注（休/班）。 */
  const holidayMarks = useMemo(
    () => (data ? weekHolidayMarks(data.semesterStart, viewWeek) : Array.from({ length: 7 }, () => null)),
    [data, viewWeek]
  );

  const startImport = async () => {
    if (!isTauri()) {
      setImportError(tr("导入需要桌面版"));
      return;
    }
    setImportError("");
    try {
      const path = await pickFilePath({
        title: tr("选择课表文件"),
        filters: [
          { name: tr("Excel 工作簿"), extensions: ["xlsx", "xlsm", "xls", "ods"] },
          { name: "CSV / TSV", extensions: ["csv", "tsv"] }
        ]
      });
      if (!path) return;
      if (!/\.(xlsx|xlsm|xls|ods|csv|tsv)$/i.test(path)) {
        setImportError(tr("请选择 Excel 或 CSV 文件"));
        return;
      }
      const rows = await invoke<string[][]>("read_excel_sheet", { path });
      if (!Array.isArray(rows) || !rows.length) {
        setImportError(tr("文件内容为空"));
        return;
      }
      const result = parseTimetableRows(rows);
      if (!result.sessions.length) {
        setImportError(tr("未识别到课程，请检查表格格式"));
        return;
      }
      const inferredWeeks = inferTotalWeeks(result.sessions);
      cancelModalClose();
      setPreview({
        rows,
        sessions: result.sessions,
        mode: result.mode,
        skipped: result.skipped,
        excluded: [],
        semesterStart: data?.semesterStart ?? toISODate(mondayOf(new Date())),
        /* R10-P3：重新导入取旧值与推断值的较大者——沿用旧 totalWeeks 会让超出
           旧周数的课程写入成功却永远被 sessionsInWeek 滤掉（静默不可见）。 */
        totalWeeks: Math.max(data?.totalWeeks ?? 0, inferredWeeks),
        /* 沿用旧值且未超出时不是推断；首导 / 旧值缺失 / 推断值超出旧值时提示「请确认」。 */
        inferred: {
          semesterStart: !data?.semesterStart,
          totalWeeks: !data?.totalWeeks || inferredWeeks > (data?.totalWeeks ?? 0)
        }
      });
    } catch (e) {
      // `read_excel_sheet` 的 db 形状拒绝是 `{ message }`（docs/API.md §1a），
      // `instanceof Error` 判不出来；commandErrorMessage 覆盖四种形状，空值
      // 回空串时仍落到「读取文件失败」。
      setImportError(commandErrorMessage(e) || tr("读取文件失败"));
    }
  };

  const confirmImport = () => {
    if (!preview) return;
    const keep = preview.sessions.filter((s) => !preview.excluded.includes(s.id));
    if (!keep.length) return;
    const next: TimetableData = {
      semesterStart: preview.semesterStart,
      totalWeeks: preview.totalWeeks,
      sessions: keep,
      importedAt: Date.now()
    };
    writeActive(next);
    setPreview(null);
    setViewWeek(weekNumberFor(new Date(), next.semesterStart, next.totalWeeks));
  };

  const clearAll = async () => {
    if (!data) return;
    const ok = await confirmDialog({
      title: tr("清空课表"),
      message: tr("将移除当前方案的全部 {n} 门课程（学期设置保留）。", { n: data.sessions.length }),
      confirmLabel: tr("清空"),
      cancelLabel: tr("取消")
    });
    if (!ok) return;
    // 「清空课表」清空的是课程条目，保留方案本身（学期起始/总周数）——
    // writeActive(null) 的语义是删除整个激活方案，多方案下清空当前课表会
    // 连带把方案删掉；删方案走方案管理的专门入口。
    writeActive({ ...data, sessions: [] });
  };

  /* ---- W-019 方案管理：新建（复制当前）/ 重命名 / 删除 ---- */
  const addProfile = async () => {
    const name = await promptDialog({
      title: tr("新建课表方案（复制当前课程）"),
      placeholder: tr("下学期 / 单周课表"),
      confirmLabel: tr("创建")
    });
    if (name === null) return;
    const id = crypto.randomUUID();
    const base = data ?? {
      semesterStart: toISODate(mondayOf(new Date())),
      totalWeeks: 16,
      sessions: [],
      importedAt: Date.now()
    };
    update(
      profilesWrite(config, {
        kind: "add",
        profile: { id, name: name.trim() || tr("新方案"), data: { ...base, sessions: [...base.sessions] } }
      })
    );
  };

  const renameProfile = async () => {
    if (!activeProfile) return;
    const name = await promptDialog({
      title: tr("重命名方案"),
      placeholder: activeProfile.name,
      initialValue: activeProfile.name,
      confirmLabel: tr("保存")
    });
    if (name === null || !name.trim()) return;
    update(profilesWrite(config, { kind: "rename", profileId: activeProfile.id, name: name.trim() }));
  };

  const deleteProfile = async () => {
    if (!activeProfile || profiles.length <= 1) return;
    const ok = await confirmDialog({
      title: tr("删除方案"),
      message: tr("将删除「{name}」的全部课程，不可恢复！", { name: activeProfile.name }),
      confirmLabel: tr("删除"),
      cancelLabel: tr("取消")
    });
    if (!ok) return;
    update(profilesWrite(config, { kind: "remove", profileId: activeProfile.id }));
  };

  /* ---- W-021/022 今日课程：每 30s 对表一次当前节次与下节课 ---- */
  const todaySlots = useMemo(
    () => (data ? todayClassSlots(data, sectionTimes, sectionTimesEnd, now) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- now 每分钟级变化
    [data, sectionTimes, sectionTimesEnd, Math.floor(now.getTime() / 30000)]
  );
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const currentSlot = todaySlots.find((s) => s.startMin <= nowMin && nowMin < s.endMin) ?? null;
  const nextSlot = todaySlots.find((s) => s.startMin > nowMin) ?? null;
  const liveId = currentSlot?.session.id ?? null;
  /** 课间（尚无正在上的课）时标出下一节，周视图里一眼找到「接下来去哪」。 */
  const nextId = !currentSlot ? (nextSlot?.session.id ?? null) : null;
  /** 当节课已进行比例（0-1），驱动课程格底部进度条。 */
  const liveProgress = currentSlot
    ? Math.min(1, Math.max(0, (nowMin - currentSlot.startMin) / Math.max(1, currentSlot.endMin - currentSlot.startMin)))
    : 0;

  /** 「更多」菜单：导入/导出/清空与方案管理等低频操作统一收纳，头部只留高频按钮。
   *  复用全局右键菜单（ContextMenuHost），锚在按钮左下角。 */
  const openMoreMenu = (e: MouseEvent<HTMLButtonElement>) => {
    if (!data) return;
    const r = e.currentTarget.getBoundingClientRect();
    const items: ContextMenuItem[] = [
      { label: tr("重新导入课表…"), icon: <Upload size={14} />, onSelect: () => void startImport() },
      {
        label: tr("导出为 Excel (.xlsx)"),
        icon: <FileSpreadsheet size={14} />,
        onSelect: () => downloadTimetableXlsx(data, sectionTimes, viewWeek)
      },
      {
        label: tr("导出为日历 (.ics)"),
        icon: <CalendarArrowDown size={14} />,
        onSelect: () => downloadIcs(data, sectionTimes, sectionTimesEnd)
      },
      { type: "separator" },
      { label: tr("新建方案（复制当前）"), icon: <Copy size={14} />, onSelect: () => void addProfile() },
      { label: tr("重命名方案"), icon: <Pencil size={14} />, onSelect: () => void renameProfile() },
      ...(profiles.length > 1
        ? [
            {
              label: tr("删除当前方案"),
              icon: <Trash2 size={14} />,
              danger: true,
              onSelect: () => void deleteProfile()
            }
          ]
        : []),
      { type: "separator" },
      {
        label: tr("清空课表"),
        icon: <Eraser size={14} />,
        danger: true,
        disabled: data.sessions.length === 0,
        onSelect: () => void clearAll()
      }
    ];
    openContextMenu({ clientX: r.left, clientY: r.bottom + 4, preventDefault() {}, stopPropagation() {} }, items);
  };

  /* W-021 上课提醒：已上移为 App 级单驱动（FW1-02，见
     calendar-reminders.ts 的 scanTimetableReminders / TimetableReminderHost）——
     组件内的 30s tick 在切视图卸载时会让提醒整段静默，且与宿主形成双驱动。
     组件只负责展示「正在上 / 下节课」与课表编辑。 */

  /* ---- 弹层（导入预览 / 课程编辑）在空态与周视图中都要渲染。
     首次导入解析成功后 data 仍为 null，若只在周视图渲染弹层，
     预览永远不会出现，表现为「选完文件没反应」。 ---- */
  const modals = (
    <>
      {preview && (
        <TimetableImportPreview
          preview={preview}
          closing={modalClosing}
          onChange={setPreview}
          onCancel={() => closeModalSoon(() => setPreview(null))}
          onConfirm={confirmImport}
        />
      )}

      {editingId && (data || editingId === "new") && (
        <TimetableSessionEditor
          key={editingId}
          session={editingId === "new" ? null : (data?.sessions.find((s) => s.id === editingId) ?? null)}
          confirmDelete={confirmDeleteSession}
          closing={modalClosing}
          onSave={saveSession}
          onDelete={removeSession}
          onCancel={() => {
            closeModalSoon(() => setEditingId(null));
            setConfirmDeleteSession(false);
          }}
        />
      )}
    </>
  );

  /* ---- 空态：引导导入 / 手动添加 ---- */
  if (!data) {
    return (
      <div className="tt tt-empty" key="tt-empty">
        <CalendarDays size={28} />
        <div className="tt-empty-title">{tr("课程表")}</div>
        <div className="tt-empty-desc">{tr("导入教务导出的 Excel 课表")}</div>
        <button className="tt-import-btn" onClick={() => void startImport()} data-interactive>
          <CalendarPlus size={14} /> {tr("导入课表")}
        </button>
        <button className="tt-add-btn" onClick={() => openEditing("new")} data-interactive>
          <Plus size={14} /> {tr("手动添加课程")}
        </button>
        {importError && (
          <div className="tt-error" key={importError}>
            <CircleAlert size={12} /> {importError}
          </div>
        )}
        {modals}
      </div>
    );
  }

  /* ---- 周视图 ---- */
  const sections = Array.from({ length: maxSection }, (_, i) => i + 1);
  const todayCount = isThisWeek ? (byDay.get(todayDay)?.length ?? 0) : 0;
  /** 节次文案：单节「第 n 节」/ 连堂「第 a-b 节」。 */
  const secLabel = (s: TimetableSession) =>
    s.startSection === s.endSection
      ? tr("第 {n} 节", { n: s.startSection })
      : tr("第 {a}-{b} 节", { a: s.startSection, b: s.endSection });

  /** 键盘切周：焦点在小组件内（且不在输入控件上）时 ←/→ 翻周、Home 回本周。 */
  const onRootKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (t.closest("input, textarea, [contenteditable], [role='dialog'], [role='listbox'], .wsel, .tt-preview-overlay"))
      return;
    /* R10-P3：周徽标带 key={viewWeek}（切周重挂播淡入），焦点原在徽标上时会被
       重挂丢到 body——连续翻周实际只能按一次。重挂后把焦点还给新节点。 */
    const restoreBadgeFocus = () => {
      if (t !== semBtnRef.current) return;
      requestAnimationFrame(() => semBtnRef.current?.focus());
    };
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      changeWeek(-1);
      restoreBadgeFocus();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      changeWeek(1);
      restoreBadgeFocus();
    } else if (e.key === "Home" && inSemester) {
      e.preventDefault();
      weekDir.current = 0;
      setViewWeek(currentWeek);
      restoreBadgeFocus();
    }
  };

  return (
    <div className="tt" key="tt-grid" onKeyDown={onRootKeyDown}>
      {/* W-019 方案栏：仅在存在多套方案时出现（单方案时方案管理收进「更多」菜单，
          不再常驻占一整行）。 */}
      {profiles.length > 1 && (
        <div className="tt-profile-bar">
          <WidgetSelect
            value={activeId}
            onChange={switchProfile}
            options={profiles.map((p) => ({ value: p.id, label: p.name }))}
            ariaLabel={tr("课表方案")}
            align="left"
          />
        </div>
      )}
      <div className="tt-header">
        <div className="tt-week-nav">
          <button
            className="tt-nav-btn"
            disabled={viewWeek <= 1}
            onClick={() => changeWeek(-1)}
            aria-label={tr("上一周")}
            data-interactive
          >
            <ChevronLeft size={14} />
          </button>
          <button
            type="button"
            key={viewWeek}
            ref={semBtnRef}
            className={`tt-week-badge${isThisWeek ? " now" : ""}`}
            onClick={openSemEdit}
            data-interactive
            title={tr("学期设置：第一周周一 / 总周数")}
            aria-label={tr("学期设置：第一周周一 / 总周数")}
            aria-haspopup="dialog"
            aria-expanded={semOpen}
          >
            {tr("第 {n} 周", { n: viewWeek })}
          </button>
          <button
            className="tt-nav-btn"
            disabled={viewWeek >= data.totalWeeks}
            onClick={() => changeWeek(1)}
            aria-label={tr("下一周")}
            data-interactive
          >
            <ChevronRight size={14} />
          </button>
        </div>
        <div className="tt-header-actions">
          {/* W-023 总览开关：不按周次过滤，单双周全部课程同屏。 */}
          <button
            className={`tt-mini-btn${showAllWeeks ? " on" : ""}`}
            onClick={() => update({ showAllWeeks: !showAllWeeks })}
            data-interactive
            title={showAllWeeks ? tr("总览已开启：显示全部周次课程") : tr("总览模式：不按周次过滤，显示全部课程")}
            aria-label={showAllWeeks ? tr("总览已开启：显示全部周次课程") : tr("总览模式：不按周次过滤，显示全部课程")}
          >
            <Layers size={12} />
          </button>
          {/* W-024 视图切换：网格 / 列表。 */}
          <button
            className={`tt-mini-btn${config.layout === "list" ? " on" : ""}`}
            onClick={() => update({ layout: config.layout === "list" ? "grid" : "list" })}
            data-interactive
            title={config.layout === "list" ? tr("切换为周网格视图") : tr("切换为列表视图（窄尺寸更易读）")}
            aria-label={config.layout === "list" ? tr("切换为周网格视图") : tr("切换为列表视图（窄尺寸更易读）")}
          >
            {config.layout === "list" ? <LayoutGrid size={12} /> : <List size={12} />}
          </button>
          {conflictIds.size > 0 && (
            <button
              className="tt-mini-btn conflict"
              data-interactive
              title={tr("存在时间冲突的课程，红色描边标记")}
              aria-label={tr("课程冲突")}
              aria-expanded={!!conflictHover?.pairs}
              onMouseEnter={(e) => {
                /* gBCR 视觉坐标 → 布局单位：÷uiZoom（.tt-conflict-tooltip 为
                   fixed 定位；+6 偏移在布局空间不换算）。 */
                const r = e.currentTarget.getBoundingClientRect();
                const z = uiZoom();
                showConflictTip({ x: r.left / z, y: r.bottom / z + 6, list: [], pairs: conflicts.slice(0, 12) });
              }}
              onMouseLeave={() => closeConflictTip()}
              onFocus={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                const z = uiZoom();
                showConflictTip({ x: r.left / z, y: r.bottom / z + 6, list: [], pairs: conflicts.slice(0, 12) });
              }}
              onBlur={() => closeConflictTip()}
            >
              <CircleAlert size={12} />{" "}
              <span className="tt-conflict-num" key={conflictIds.size}>
                {conflictIds.size}
              </span>
            </button>
          )}
          {!isThisWeek && inSemester && (
            <button
              className="tt-mini-btn"
              onClick={() => {
                weekDir.current = 0;
                setViewWeek(currentWeek);
              }}
              data-interactive
              title={tr("回到本周 (Home)")}
              aria-label={tr("回到本周")}
            >
              <RotateCcw size={12} />
            </button>
          )}
          <button
            className="tt-mini-btn"
            onClick={() => openEditing("new")}
            data-interactive
            title={tr("添加课程")}
            aria-label={tr("添加课程")}
          >
            <Plus size={12} />
          </button>
          <button
            className="tt-mini-btn"
            onClick={openMoreMenu}
            data-interactive
            title={tr("更多：导入 / 导出 / 方案管理")}
            aria-label={tr("更多操作")}
            aria-haspopup="menu"
          >
            <Ellipsis size={13} />
          </button>
        </div>
      </div>

      {/* 学期设置弹层：开学日期 / 总周数。Portal 出卡片（WidgetCard 会裁剪
          溢出内容）；DatePicker 的日历弹层 absolute 定位在其内，容器不得裁剪。 */}
      {semOpen &&
        data &&
        createPortal(
          (() => {
            const left = Math.max(8, Math.min(semPos.x, window.innerWidth - 250));
            const top = Math.max(8, Math.min(semPos.y, window.innerHeight - 250));
            return (
              <div
                className="tt-sem-pop"
                ref={semPopRef}
                role="dialog"
                aria-label={tr("学期设置")}
                style={{ left, top }}
                onKeyDown={(e) => dialogKeyDown(e, () => setSemOpen(false))}
              >
                <div className="tt-sem-title">{tr("学期设置")}</div>
                <div className="tt-sem-row">
                  <span className="tt-sem-label">{tr("第一周周一")}</span>
                  <DatePicker
                    value={data.semesterStart}
                    onChange={(v) => {
                      /* R10-P3：统一语义「取所选日期所在周的周一」——存储值恒为
                         周一，读取侧 mondayOf 吸附成为无操作，周号/今日课程/
                         节假日标注不再因选到周中而静默偏移（字段随即显示吸附值）。 */
                      const d = parseISODate(v);
                      if (d) writeSemester({ semesterStart: toISODate(mondayOf(d)) });
                    }}
                    ariaLabel={tr("第一周周一")}
                    dismissAnchorRef={semPopRef}
                  />
                </div>
                <div className="tt-sem-row">
                  <span className="tt-sem-label">{tr("总周数")}</span>
                  <input
                    type="number"
                    min={1}
                    max={60}
                    className="tt-sem-weeks"
                    value={data.totalWeeks}
                    aria-label={tr("总周数")}
                    onChange={(e) =>
                      writeSemester({ totalWeeks: Math.max(1, Math.min(60, Number(e.target.value) || 1)) })
                    }
                    data-interactive
                  />
                </div>
                <button
                  type="button"
                  className="tt-sem-quick"
                  onClick={() => writeSemester({ semesterStart: toISODate(mondayOf(new Date())) })}
                  data-interactive
                >
                  {tr("以本周为第 1 周")}
                </button>
                <div className="tt-sem-hint">{tr("开学日期决定当前是第几周")}</div>
              </div>
            );
          })(),
          document.body
        )}

      {/* 第 1 行为星期表头，节次从第 2 行起；所有格子显式定位，跨节课程
          用 grid-row span 占位，被覆盖的格子渲染 null。 */}
      {/* W-024 列表视图：按天分组的清单（窄尺寸小组件更易读）。 */}
      {config.layout === "list" ? (
        <div
          className={`tt-list${compact ? " compact" : ""}`}
          key={`tt-list:${viewWeek}:${showAllWeeks ? 1 : 0}`}
          style={{ ["--tt-dir" as string]: String(weekDir.current) }}
        >
          {dayNames.map((d, di) => {
            const daySessions = byDay.get(di + 1) ?? [];
            const isTodayCol = isThisWeek && todayDay === di + 1;
            const offday = dimRestDay && holidayMarks[di] === "rest";
            return (
              <div
                key={d}
                className={`tt-list-day${isTodayCol ? " today" : ""}${daySessions.length === 0 ? " empty" : ""}`}
              >
                <div className="tt-list-day-head">
                  <span className="tt-list-day-name">{tr(`星期${d}`)}</span>
                  {weekDates && <span className="tt-list-day-date">{weekDates[di]}</span>}
                  {holidayMarks[di] === "rest" && <span className="tt-holiday-badge rest">{tr("休")}</span>}
                  {holidayMarks[di] === "work" && <span className="tt-holiday-badge work">{tr("班")}</span>}
                  {daySessions.length === 0 && <span className="tt-list-day-none">{tr("无课")}</span>}
                </div>
                {daySessions.map((s, li) => {
                  const [c1, c2] = sessionColors(s);
                  const start = sectionTimes[s.startSection - 1] ?? "";
                  const end = sectionTimesEnd[s.endSection - 1] ?? "";
                  return (
                    <div
                      key={s.id}
                      className={`tt-list-item${liveId === s.id && isTodayCol ? " live" : ""}${nextId === s.id && isTodayCol ? " next" : ""}${offday ? " offday" : ""}`}
                      style={{
                        background: `linear-gradient(135deg, color-mix(in srgb, ${c1} 18%, transparent), color-mix(in srgb, ${c2} 27%, transparent))`,
                        borderColor: `color-mix(in srgb, ${c1} 40%, transparent)`,
                        ["--sti" as string]: li,
                        ["--tt-prog" as string]: liveId === s.id && isTodayCol ? liveProgress.toFixed(3) : "0"
                      }}
                      onClick={() => setEditingId(s.id)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openEditing(s.id);
                        }
                      }}
                      title={tr("点击编辑课程") + (offday ? ` · ${tr("法定节假日，课程可能停课")}` : "")}
                      data-interactive
                    >
                      <span className="tt-list-item-bar" style={{ background: c1 }} />
                      <span className="tt-list-item-sec">{secLabel(s)}</span>
                      {(start || end) && (
                        <span className="tt-list-item-time">
                          {start}
                          <em>–{end}</em>
                        </span>
                      )}
                      <span className="tt-list-item-name">{s.name}</span>
                      {showLocation && s.location && <span className="tt-list-item-loc">{s.location}</span>}
                      {showWeeksBadge && s.weeksLabel && (
                        <span className="tt-list-item-weeks">{formatWeeks(s.weeks)}</span>
                      )}
                      {liveId === s.id && isTodayCol && <span className="tt-progress" aria-hidden />}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      ) : (
        <div
          ref={gridRef}
          key={`${viewWeek}:${maxSection}:${showTimes ? 1 : 0}`}
          className={`tt-grid${compact ? " compact" : ""}${showTimes ? " show-times" : ""}${scrollEdge.top ? " sc-top" : ""}${scrollEdge.bottom ? " sc-bot" : ""}`}
          style={{
            ["--tt-rows" as string]: String(maxSection),
            ["--tt-row-h" as string]: `${cellHeight}px`,
            ["--tt-dir" as string]: String(weekDir.current),
            ...(cellWidth ? { ["--tt-col-w" as string]: `${cellWidth}px` } : {})
          }}
          title={tr("滚轮上下翻看节次，左右滑动切换周次")}
          data-testid="tt-grid"
          onScroll={(e) => {
            const el = e.currentTarget;
            const room = el.scrollHeight - el.clientHeight;
            const top = el.scrollTop > 4;
            const bottom = room - el.scrollTop > 4;
            setScrollEdge((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
          }}
          /* 滚轮：横向手势（触控板两指左右）切周；纵向滚轮交给下方原生监听上下滚动。 */
          onWheel={(e) => {
            if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 20) {
              const now = Date.now();
              if (now - lastWheelWeekAt.current < 350) return;
              lastWheelWeekAt.current = now;
              changeWeek(e.deltaX > 0 ? 1 : -1);
            }
          }}
          /* 触摸/拖拽：水平滑动超过阈值才切周，垂直滑动（滚动）不触发。 */
          onPointerDown={(e) => {
            swipeStart.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerUp={(e) => {
            const s = swipeStart.current;
            swipeStart.current = null;
            if (!s) return;
            const dx = e.clientX - s.x;
            const dy = e.clientY - s.y;
            if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 50) changeWeek(dx < 0 ? 1 : -1);
          }}
        >
          <div className="tt-corner" style={{ gridRow: 1, gridColumn: 1 }}>
            {tr("节次")}
          </div>
          {dayNames.map((d, i) => (
            <div
              key={d}
              className={`tt-day-head${isThisWeek && todayDay === i + 1 ? " today" : ""}`}
              style={{ gridRow: 1, gridColumn: i + 2 }}
            >
              <span>{tr(`星期${d}`)}</span>
              {weekDates && <span className="tt-day-date">{weekDates[i]}</span>}
              {holidayMarks[i] === "rest" && (
                <span className="tt-holiday-badge rest" title={tr("法定节假日")}>
                  {tr("休")}
                </span>
              )}
              {holidayMarks[i] === "work" && (
                <span className="tt-holiday-badge work" title={tr("调休上班")}>
                  {tr("班")}
                </span>
              )}
            </div>
          ))}
          {sections.map((sec) => (
            <div key={sec} className="tt-sec-label" style={{ gridRow: sec + 1, gridColumn: 1 }}>
              <span className="tt-sec-num">{sec}</span>
              {showTimes && sectionTimes[sec - 1] && <span className="tt-sec-time">{sectionTimes[sec - 1]}</span>}
              {showTimes && sectionTimesEnd[sec - 1] && (
                <span className="tt-sec-time end">{sectionTimesEnd[sec - 1]}</span>
              )}
            </div>
          ))}
          {dayNames.map((_, di) =>
            sections.map((sec) => {
              const key = `${di + 1}:${sec}`;
              const list = byCell.get(key);
              if (list && list.length) {
                const s = list[0];
                const span = Math.min(s.endSection, maxSection) - s.startSection + 1;
                if (span >= 1) {
                  const [c1, c2] = sessionColors(s);
                  /* 同格多课（本周同时段叠课）：左上角数字角标 + 悬停浮层列出全部课程。 */
                  const multi = list.length > 1;
                  /* W-022 当前节次实时高亮（正在上的课）。 */
                  const live = liveId === s.id && isThisWeek && todayDay === s.day;
                  /* 法定节假日当天的课程弱化显示（可能停课）。 */
                  const offday = dimRestDay && holidayMarks[di] === "rest";
                  /* 课间：今天的下一节课加虚线环 + 「n 分钟后」角标。 */
                  const isNext = !live && nextId === s.id && isThisWeek && todayDay === s.day;
                  return (
                    <div
                      key={key}
                      className={`tt-course${multi ? " multi" : ""}${isThisWeek && todayDay === s.day ? " today" : ""}${conflictIds.has(s.id) ? " conflict" : ""}${live ? " live" : ""}${isNext ? " next" : ""}${offday ? " offday" : ""}`}
                      style={{
                        gridRow: `${sec + 1} / span ${span}`,
                        gridColumn: di + 2,
                        background: `linear-gradient(135deg, color-mix(in srgb, ${c1} 18%, transparent), color-mix(in srgb, ${c2} 27%, transparent))`,
                        borderColor: `color-mix(in srgb, ${c1} 40%, transparent)`,
                        ["--tt-prog" as string]: live ? liveProgress.toFixed(3) : "0"
                      }}
                      onMouseEnter={
                        multi
                          ? (e) => {
                              /* gBCR 视觉坐标 → 布局单位：÷uiZoom（fixed 浮层）。 */
                              const r = e.currentTarget.getBoundingClientRect();
                              const z = uiZoom();
                              showConflictTip({ x: r.left / z, y: r.top / z, list: [...list] });
                            }
                          : undefined
                      }
                      onMouseLeave={multi ? () => closeConflictTip() : undefined}
                      onFocus={
                        multi
                          ? (e) => {
                              const r = e.currentTarget.getBoundingClientRect();
                              const z = uiZoom();
                              showConflictTip({ x: r.left / z, y: r.top / z, list: [...list] });
                            }
                          : undefined
                      }
                      onBlur={multi ? () => closeConflictTip() : undefined}
                      title={`${s.name} ${s.weeksLabel ? `· ${s.weeksLabel}` : ""}${s.location ? ` · ${s.location}` : ""}${s.teacher ? ` · ${s.teacher}` : ""}${offday ? ` · ${tr("法定节假日，课程可能停课")}` : ""}`}
                      role="button"
                      tabIndex={0}
                      aria-label={
                        multi
                          ? `${tr("该时段有 {n} 门课", { n: list.length })}：${list.map((x) => x.name).join("、")}`
                          : undefined
                      }
                      onClick={() => setEditingId(s.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openEditing(s.id);
                        }
                      }}
                      data-interactive
                    >
                      {multi && <div className="tt-course-conflict-badge">{list.length}</div>}
                      <div className="tt-course-name">{s.name}</div>
                      {showLocation && s.location && <div className="tt-course-loc">{s.location}</div>}
                      {showWeeksBadge && s.weeksLabel && <div className="tt-course-weeks">{formatWeeks(s.weeks)}</div>}
                      {live && currentSlot && (
                        <div className="tt-course-live">
                          <span className="tt-course-live-dot" />
                          {tr("距下课 {n} 分钟", { n: Math.max(0, currentSlot.endMin - nowMin) })}
                        </div>
                      )}
                      {isNext && nextSlot && (
                        <div className="tt-course-next">
                          {tr("{n} 分钟后", { n: Math.max(0, nextSlot.startMin - nowMin) })}
                        </div>
                      )}
                      {live && <span className="tt-progress" aria-hidden />}
                      <div className="tt-course-edit">
                        <Pencil size={10} />
                      </div>
                    </div>
                  );
                }
              }
              if (covered.has(key)) return null;
              return <div key={key} className="tt-cell" style={{ gridRow: sec + 1, gridColumn: di + 2 }} />;
            })
          )}
        </div>
      )}

      <div className="tt-footer">
        {/* W-022 底部实时状态：正在上课 / 下节课倒计时；学期外提示假期。 */}
        {!inSemester
          ? rawWeek !== null && rawWeek < 1
            ? tr("未开学")
            : tr("学期已结束")
          : isThisWeek && currentSlot
            ? /* P3-20（第三轮审查修复）：用户文本（课程名）经 tr 的 params 通道
                 替换，杜绝手工 .replace 的 $ 模式注入。 */
              tr("正在上 {name}", { name: currentSlot.session.name }) +
              ` · ${tr("距下课 {n} 分钟", { n: Math.max(0, currentSlot.endMin - nowMin) })}`
            : isThisWeek && nextSlot
              ? tr("下节课 {time} {name}", { time: nextSlot.start, name: nextSlot.session.name }) +
                ` · ${tr("{n} 分钟后", { n: Math.max(0, nextSlot.startMin - nowMin) })}`
              : isThisWeek
                ? todayCount > 0
                  ? tr("今日 {n} 节课", { n: todayCount })
                  : tr("今日无课")
                : tr("第 {a} / {b} 周 · 按 Home 回到本周", { a: viewWeek, b: data.totalWeeks })}
        {importError && (
          <span className="tt-error">
            <CircleAlert size={12} /> {importError}
          </span>
        )}
      </div>

      {conflictHover &&
        createPortal(
          (() => {
            /* 视口钳制：浮层贴边时收回可视区（250px 定宽 + 每条约 46px 高的
               保守估计），避免窄窗口里右/下溢出看不见。 */
            const items = conflictHover.pairs?.length ?? conflictHover.list.length;
            const left = Math.max(8, Math.min(conflictHover.x, window.innerWidth - 266));
            const top = Math.max(8, Math.min(conflictHover.y, window.innerHeight - 40 - items * 46));
            return (
              <div
                className={`tt-conflict-tooltip interactive${tipClosing ? " out" : ""}`}
                style={{ left, top }}
                role="tooltip"
                onMouseEnter={holdConflictTip}
                onMouseLeave={closeConflictTip}
              >
                {conflictHover.pairs ? (
                  <>
                    <div className="tt-conflict-tooltip-title">
                      <CircleAlert size={11} />
                      {tr("冲突课程")}
                    </div>
                    {conflictHover.pairs.map((c, i) => (
                      <button
                        key={`${c.a.id}:${c.b.id}:${i}`}
                        type="button"
                        className="tt-conflict-item pair"
                        onClick={() => pickTipSession(c.a.id)}
                        data-interactive
                        title={tr("点击编辑课程")}
                      >
                        <span className="tt-conflict-item-dot" style={{ background: sessionColors(c.a)[0] }} />
                        <div className="tt-conflict-item-body">
                          <div className="tt-conflict-item-name">
                            {c.a.name} ↔ {c.b.name}
                          </div>
                          <div className="tt-conflict-item-meta">
                            {tr(`星期${DAY_NAMES[c.day - 1]}`)}
                            {c.weeks.length ? ` · ${formatWeeks(c.weeks)}` : ` · ${tr("每周都上")}`}
                          </div>
                        </div>
                      </button>
                    ))}
                  </>
                ) : (
                  <>
                    <div className="tt-conflict-tooltip-title">
                      <CircleAlert size={11} />
                      {tr("该时段有 {n} 门课", { n: conflictHover.list.length })}
                    </div>
                    {conflictHover.list.map((s) => {
                      const [c1] = sessionColors(s);
                      return (
                        <button
                          key={s.id}
                          type="button"
                          className="tt-conflict-item"
                          onClick={() => pickTipSession(s.id)}
                          data-interactive
                          title={tr("点击编辑课程")}
                        >
                          <span className="tt-conflict-item-dot" style={{ background: c1 }} />
                          <div className="tt-conflict-item-body">
                            <div className="tt-conflict-item-name">{s.name}</div>
                            <div className="tt-conflict-item-meta">
                              {secLabel(s)}
                              {s.location ? ` · ${s.location}` : ""}
                              {s.teacher ? ` · ${s.teacher}` : ""}
                            </div>
                            {s.weeksLabel && <div className="tt-conflict-item-weeks">{formatWeeks(s.weeks)}</div>}
                          </div>
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            );
          })(),
          document.body
        )}

      {modals}
    </div>
  );
}
