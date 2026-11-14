/**/
const DEFAULT_SHIELD_MS = 80;

let enabled = false;
let armedUntil = 0;
let listenerInstalled = false;

function onPointerDown(e: PointerEvent) {
  if (Date.now() >= armedUntil) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}

function installListener() {
  if (listenerInstalled) return;
  listenerInstalled = true;
  document.addEventListener("pointerdown", onPointerDown, {
    capture: true,
    passive: false
  });
}

/** settings-store 订阅推送开关值（sanitize 后的权威值）。 */
export function setPopupClickShieldEnabled(v: boolean): void {
  enabled = v;
}

/** 浮层关闭路径调用：开关开启时屏蔽后续 ~ms 毫秒的 pointerdown。 */
export function armPopupClickShield(ms: number = DEFAULT_SHIELD_MS): void {
  if (!enabled) return;
  armedUntil = Date.now() + ms;
  installListener();
}
