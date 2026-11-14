import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { logCrash, toCrashFields } from "../lib/crash-log";
import { subscribeI18n, t } from "../i18n-lite";

/** 边界属性：实例 id 与组件类型（用于崩溃日志定位）。 */
interface Props {
  instanceId: string;
  type: string;
  children: ReactNode;
  /** 自定义崩溃占位；传 `null` 表示崩溃后什么都不渲染（外壳类容器用：灵动岛、
      沉浸遮罩——它们不是"卡片"，默认占位卡放在那里既错位又误导）。
      U-5：也接受函数 `(retry) => ReactNode`——需要自定义占位又想给恢复入口的
      壳层（岛壳 / 岛配置面板）用它渲染可点的「重试」，拿到的是边界的重试
      动作（清错误态 + 重建子树 + 先跑 onRetry 重新 import）。 */
  fallback?: ReactNode | ((retry: () => void) => ReactNode);
  /** 捕获到错误后的回调（如把展开态收起，免得遮罩空转、Esc 也没人接）。 */
  onError?: (error: Error) => void;
  /** U-4：「重试」按下时先回调这里——调用方丢弃缓存的 rejected import
      （make-resettable-lazy 的 reset），重试才是真的重新拉 chunk。 */
  onRetry?: () => void;
}

interface State {
  error: Error | null;
  /** 每次「重试」递增，作为 key 强制子树完全重建（清掉损坏的内部状态）。 */
  attempt: number;
}

/**
 * 单个小组件的错误边界（隔离模式）：一个组件崩溃只显示占位卡片 +
 * 重试按钮，桌面层其余组件与应用本体不受影响。错误连同组件栈写入
 * 崩溃日志，供设置页诊断区查看；重试通过 attempt 重建子树。
 *
 * FL-12：占位卡是常驻渲染面，文案走响应式订阅（class 组件不能用 `useT`，
 * 订阅 {@link subscribeI18n} 后 `forceUpdate`），切语言立即换词。
 *
 * @example
 * ```tsx
 * <WidgetErrorBoundary instanceId={id} type="clock"><ClockWidget …/></WidgetErrorBoundary>
 * ```
 */
export class WidgetErrorBoundary extends Component<Props, State> {
  state: State = { error: null, attempt: 0 };

  /** 语言/词典变化订阅（挂载期登记，卸载退订）。 */
  private unsubI18n: (() => void) | null = null;

  componentDidMount() {
    this.unsubI18n = subscribeI18n(() => this.forceUpdate());
  }

  componentWillUnmount() {
    this.unsubI18n?.();
    this.unsubI18n = null;
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const fields = toCrashFields(error);
    logCrash({
      source: `widget:${this.props.instanceId}`,
      detail: this.props.type,
      message: fields.message,
      stack: `${fields.stack ?? ""}\n--- componentStack ---\n${info.componentStack ?? ""}`
    });
    try {
      this.props.onError?.(error);
    } catch {
      // 回调异常不得再次抛入边界
    }
  }

  private reset = () => {
    // U-4：先丢弃缓存的 rejected import 再重建子树——否则 attempt 重建的
    // 仍是同一个 lazy 实例，重试只是重放已缓存的失败（「重试」永久失效）。
    try {
      this.props.onRetry?.();
    } catch {
      // 回调异常不得再次抛入边界
    }
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));
  };

  render() {
    if (this.state.error) {
      if (typeof this.props.fallback === "function") return this.props.fallback(this.reset);
      if (this.props.fallback !== undefined) return this.props.fallback;
      return (
        <div className="widget-error" role="alert">
          <AlertTriangle size={16} />
          <span className="widget-error-text">{t("此小组件出现问题")}</span>
          <button className="widget-error-retry" onClick={this.reset} title={t("重试")}>
            <RotateCcw size={13} />
          </button>
        </div>
      );
    }
    // 外壳模式（提供了 fallback）不套 .widget-error-host：那是个 100%×100% 的块级
    // div，包在画布直接子级上会盖住整个画布截获指针事件。带 key 的 Fragment
    // 同样能在「重试」时强制重建子树。
    if (this.props.fallback !== undefined) return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
    return (
      <div key={this.state.attempt} className="widget-error-host">
        {this.props.children}
      </div>
    );
  }
}
