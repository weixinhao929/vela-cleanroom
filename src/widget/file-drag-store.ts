import { create } from "zustand";

/**/
type FileDragState = {
  /** 是否正处于 OS 文件拖拽会话中（enter/over 之后、leave/drop 之前）。 */
  active: boolean;
  setFileDragActive: (next: boolean) => void;
};

export const useFileDragStore = create<FileDragState>()((set, get) => ({
  active: false,
  setFileDragActive: (next) => {
    if (get().active === next) return; // 幂等：重复 enter/over 不触发订阅者重渲
    set({ active: next });
  }
}));
