/**
 * 设置页文本草稿：逐键落盘 → 本地草稿，blur / Enter 提交、Esc 还原。
 *
 * 来源：P2-1（输入期只进草稿，避免每个按键触发全量写盘 + 跨窗广播）在
 * `configs/notes.tsx` 与 `configs/planner.tsx` 各复制过一份；P3-44 合并为
 * 单一实现并补上**卸载兜底**：
 *
 *  - 外部持久值变化且不在编辑态时自动重同步草稿（其它窗口改写后回填）；
 *  - `valid` 返回 false 时不落库（草稿保留，由调用方标红）；
 *  - `committedRef` 防重：Enter 提交后随即 blur，不重复提交同一草稿；
 *  - Esc 还原后紧接的 blur 必须闭麦（`revertedRef`）——`settle(true)` 只
 *    setDraft 下一次渲染的值，同一拍里的 blur 读到的仍是还原前的草稿闭包；
 *  - **卸载时按提交处理**：输入后没失焦就切设置页 / 关窗，此前草稿被静默
 *    丢弃（既没提交也没还原，用户以为存上了）。
 */
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";

export function useTextDraft(persisted: string, commit: (v: string) => void, valid?: (v: string) => boolean) {
  const [draft, setDraft] = useState(persisted);
  const editingRef = useRef(false);
  const committedRef = useRef(persisted);
  const revertedRef = useRef(false);
  useEffect(() => {
    committedRef.current = persisted;
    if (!editingRef.current) setDraft(persisted);
  }, [persisted]);
  const ok = valid ? valid(draft) : true;
  const settle = (revert: boolean) => {
    editingRef.current = false;
    if (revert) {
      revertedRef.current = true;
      committedRef.current = persisted;
      setDraft(persisted);
    } else if (ok && draft !== committedRef.current) {
      committedRef.current = draft;
      commit(draft);
    }
  };

  /* P3-44：卸载兜底。用 ref 读最新闭包（cleanup 只在卸载时跑一次，捕获的是
     首拍闭包）；非法草稿不提交（交回持久值语义由 valid 决定）。 */
  const latest = useRef({ draft, ok, commit });
  latest.current = { draft, ok, commit };
  useEffect(() => {
    return () => {
      const { draft: d, ok: validNow, commit: c } = latest.current;
      if (validNow && d !== committedRef.current) {
        committedRef.current = d;
        c(d);
      }
    };
  }, []);

  return {
    draft,
    invalid: !ok,
    inputProps: {
      value: draft,
      onChange: (e: ChangeEvent<HTMLInputElement>) => {
        editingRef.current = true;
        revertedRef.current = false;
        setDraft(e.target.value);
      },
      onBlur: () => {
        if (revertedRef.current) {
          revertedRef.current = false;
          return;
        }
        settle(false);
      },
      onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          settle(false);
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          settle(true);
          e.currentTarget.blur();
        }
      }
    }
  };
}
