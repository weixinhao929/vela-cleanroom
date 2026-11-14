/**/
export function localStorageWriteWithBackup(key: string, json: string): void {
  const prev = localStorage.getItem(key);
  if (prev !== null && prev !== json) {
    localStorage.setItem(`${key}.bak`, prev);
  }
  localStorage.setItem(key, json);
}

/** #75 布局保存失败通知：画布层监听该事件，在角落滑入红色提示条。 */
export function notifySaveFailure(): void {
  try {
    window.dispatchEvent(new CustomEvent("vela:layout-save-failed"));
  } catch {
    // best-effort
  }
}

/** 读某键的主值或 .bak 备份：只要能解析出数组就返回（元素级校验交给导入侧）。 */
export function readScreenArray(key: string): unknown[] | null {
  for (const k of [key, `${key}.bak`]) {
    try {
      const raw = localStorage.getItem(k);
      if (raw === null) continue;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // 主键损坏 → 试备份
    }
  }
  return null;
}
