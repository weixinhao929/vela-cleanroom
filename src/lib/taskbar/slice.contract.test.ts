/**
 * 任务栏配置跨语言契约（P1-3）。
 *
 * `store/settings/taskbar-slice.ts` 的前端视图类型**有意**比线协议宽一档：
 *   - `monitorOverrides` 允许 `Partial<TaskbarSettings>`（设置页按需拼覆盖），
 *     Rust 线协议只接受顶层 `TaskbarOverride`（整体替换、不深合并）；
 *   - 前端附带 normalize/defaults 等运行时辅助，绑定只描述字段。
 * 因此这里做「Rust 线协议 → 前端视图」单向可赋值断言，而不是合并类型。
 * 任何一侧改字段名/枚举值/可选性而忘了另一侧，`tsc -b` 会在这里报错。
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import type { TaskbarAccent as BindAccent } from "../../types/bindings/TaskbarAccent";
import type { TaskbarAppearance as BindAppearance } from "../../types/bindings/TaskbarAppearance";
import type { TaskbarIgnoredWindows as BindIgnored } from "../../types/bindings/TaskbarIgnoredWindows";
import type { TaskbarMatchType as BindMatchType } from "../../types/bindings/TaskbarMatchType";
import type { TaskbarRule as BindRule } from "../../types/bindings/TaskbarRule";
import type { TaskbarRules as BindRules } from "../../types/bindings/TaskbarRules";
import type { TaskbarSettings as BindSettings } from "../../types/bindings/TaskbarSettings";
import type { TaskbarStateAppearance as BindStateAppearance } from "../../types/bindings/TaskbarStateAppearance";
import type { TaskbarStateKey as BindStateKey } from "../../types/bindings/TaskbarStateKey";
import {
  TASKBAR_ACCENTS,
  TASKBAR_MATCH_TYPES,
  TASKBAR_STATE_KEYS,
  type TaskbarAccent,
  type TaskbarAppearance,
  type TaskbarIgnoredWindows,
  type TaskbarMatchType,
  type TaskbarRule,
  type TaskbarRules,
  type TaskbarSettings,
  type TaskbarStateAppearance,
  type TaskbarStateKey
} from "./slice";

/** 有意保留的差异（不是漂移；新增项必须写在这里并说明原因）。 */
const INTENTIONAL_DIVERGENCES = {
  "TaskbarSettings.monitorOverrides": "前端 Partial<TaskbarSettings> 递归视图 vs 线协议顶层 TaskbarOverride（不深合并）"
} as const;

describe("taskbar 配置跨语言契约", () => {
  it("枚举取值与前端白名单一致", () => {
    expectTypeOf<BindAccent>().toEqualTypeOf<TaskbarAccent>();
    expectTypeOf<BindMatchType>().toEqualTypeOf<TaskbarMatchType>();
    expectTypeOf<BindStateKey>().toEqualTypeOf<TaskbarStateKey>();
    expect(TASKBAR_ACCENTS).toHaveLength(5);
    expect(new Set(TASKBAR_MATCH_TYPES)).toEqual(new Set(["class", "title", "process"]));
    expect(new Set(TASKBAR_STATE_KEYS)).toEqual(
      new Set([
        "desktop",
        "visibleWindow",
        "maximizedWindow",
        "startOpened",
        "searchOpened",
        "taskViewOpened",
        "batterySaver"
      ])
    );
  });

  it("Rust 线协议可赋值给前端视图", () => {
    expectTypeOf<BindAppearance>().toExtend<TaskbarAppearance>();
    expectTypeOf<BindStateAppearance>().toExtend<TaskbarStateAppearance>();
    expectTypeOf<BindRule>().toExtend<TaskbarRule>();
    expectTypeOf<BindRules>().toExtend<TaskbarRules>();
    expectTypeOf<BindIgnored>().toExtend<TaskbarIgnoredWindows>();
    expectTypeOf<BindSettings>().toExtend<TaskbarSettings>();
  });

  it("前端视图有意比线协议宽（monitorOverrides）", () => {
    expect(Object.keys(INTENTIONAL_DIVERGENCES)).toEqual(["TaskbarSettings.monitorOverrides"]);
    // 线协议的覆盖项只到顶层（TaskbarOverride 不再嵌套 monitorOverrides）；
    // 前端的 Partial<TaskbarSettings> 允许更深一层，属于视图侧的额外自由度。
    type BindingOverrideNested = "monitorOverrides" extends keyof BindSettings["monitorOverrides"][string]
      ? true
      : false;
    type FrontOverrideNested = "monitorOverrides" extends keyof TaskbarSettings["monitorOverrides"][string]
      ? true
      : false;
    const bindingOverrideNested: BindingOverrideNested = false;
    const frontOverrideNested: FrontOverrideNested = true;
    expect(bindingOverrideNested).toBe(false);
    expect(frontOverrideNested).toBe(true);
    expectTypeOf<BindSettings["monitorOverrides"][string]>().toExtend<TaskbarSettings["monitorOverrides"][string]>();
    // 反向可赋值仅限去掉 monitorOverrides 的顶层字段（真正的线协议子集）。
    type FrontTopLevel = Omit<TaskbarSettings, "monitorOverrides">;
    expectTypeOf<FrontTopLevel>().toExtend<Omit<BindSettings, "monitorOverrides">>();
  });
});
