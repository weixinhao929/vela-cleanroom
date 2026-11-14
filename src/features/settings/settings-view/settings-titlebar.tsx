/**
 * 设置窗标题栏：品牌字标 + 窗口控制。独立设置窗口给「最小化 + 关闭」，
 * 主窗口内嵌形态只有关闭。
 */
import { Minus, X } from "lucide-react";

import { FxText } from "../../../lib/fx";
import { useT } from "../../../i18n-lite";

type SettingsTitlebarProps = {
  /** 是否为独立设置窗口（URL hash 为 #/settings）。 */
  isSettingsWin: boolean;
  onMinimize: () => void;
  onClose: () => void;
};

export function SettingsTitlebar({ isSettingsWin, onMinimize, onClose }: SettingsTitlebarProps) {
  const tr = useT();
  return (
    <div className="tm-titlebar" data-tauri-drag-region>
      <div className="tm-titlebar-title" data-tauri-drag-region>
        <FxText text="Vela" mode="pullup" />
      </div>
      {isSettingsWin ? (
        <div className="tm-titlebar-controls">
          <button className="tm-titlebar-btn" onClick={onMinimize} aria-label={tr("最小化")}>
            <Minus size={14} />
          </button>
          <button className="tm-titlebar-btn tm-titlebar-close" onClick={onClose} aria-label={tr("关闭")}>
            <X size={15} />
          </button>
        </div>
      ) : (
        <button className="tm-titlebar-btn tm-titlebar-close" onClick={onClose} aria-label={tr("关闭")}>
          <X size={15} />
        </button>
      )}
    </div>
  );
}
