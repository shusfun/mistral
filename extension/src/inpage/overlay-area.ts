export function createAreaSelector(deps: {
  isTopFrame: boolean;
  isEn: () => boolean;
  areaBannerEl: HTMLElement;
  areaRectEl: HTMLElement;
  ensureMounted: () => void;
  maybeUnmountIfIdle: () => void;
  onAreaSelected: (elements: Element[]) => void;
}) {
  let areaModeActive = false;
  let areaStart: { x: number; y: number } | null = null;

  function swallowClickOnce(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onAreaCancel() {
    stop();
  }

  function stop() {
    if (!areaModeActive) return;
    areaModeActive = false;
    areaStart = null;
    deps.areaBannerEl.hidden = true;
    deps.areaRectEl.hidden = true;
    document.documentElement.style.cursor = "";
    window.removeEventListener("pointerdown", onAreaDown, true);
    window.removeEventListener("pointermove", onAreaMove, true);
    window.removeEventListener("pointerup", onAreaUp, true);
    window.removeEventListener("pointercancel", onAreaCancel, true);
    window.removeEventListener("blur", onAreaCancel, true);
    deps.maybeUnmountIfIdle();
  }

  function onAreaDown(e: PointerEvent) {
    if (!areaModeActive || e.button !== 0) return;
    if ((e.target as Element)?.closest?.("qingyi-overlay")) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    areaStart = { x: e.clientX, y: e.clientY };
    deps.areaRectEl.style.left = `${e.clientX}px`;
    deps.areaRectEl.style.top = `${e.clientY}px`;
    deps.areaRectEl.style.width = "0px";
    deps.areaRectEl.style.height = "0px";
    deps.areaRectEl.hidden = false;
  }

  function onAreaMove(e: PointerEvent) {
    if (!areaModeActive || !areaStart) return;
    const left = Math.min(areaStart.x, e.clientX);
    const top = Math.min(areaStart.y, e.clientY);
    const width = Math.abs(e.clientX - areaStart.x);
    const height = Math.abs(e.clientY - areaStart.y);
    deps.areaRectEl.style.left = `${left}px`;
    deps.areaRectEl.style.top = `${top}px`;
    deps.areaRectEl.style.width = `${width}px`;
    deps.areaRectEl.style.height = `${height}px`;
  }

  function onAreaUp(e: PointerEvent) {
    if (!areaModeActive || !areaStart) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    // Swallow the trailing click emitted by pointerup so host links/buttons never fire (E-13).
    window.addEventListener("click", swallowClickOnce, {
      capture: true,
      once: true,
    });
    setTimeout(() => {
      window.removeEventListener("click", swallowClickOnce, true);
    }, 100);
    const left = Math.min(areaStart.x, e.clientX);
    const top = Math.min(areaStart.y, e.clientY);
    const right = Math.max(areaStart.x, e.clientX);
    const bottom = Math.max(areaStart.y, e.clientY);
    stop();

    if (right - left < 8 && bottom - top < 8) {
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      if (hit && hit !== document.body && hit !== document.documentElement) {
        deps.onAreaSelected([hit]);
      }
      return;
    }

    const picked: Element[] = [];
    const candidates = document.body.querySelectorAll(
      "p,li,h1,h2,h3,h4,h5,h6,td,th,blockquote,dt,dd,figcaption,div,section,article",
    );
    for (const el of Array.from(candidates)) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const intersects =
        r.right >= left &&
        r.left <= right &&
        r.bottom >= top &&
        r.top <= bottom;
      if (intersects) picked.push(el);
    }
    if (picked.length) deps.onAreaSelected(picked);
  }

  function start() {
    if (!deps.isTopFrame) return;
    deps.ensureMounted();
    areaModeActive = true;
    deps.areaBannerEl.textContent = deps.isEn()
      ? "Drag a rectangle (or click a block) to translate only that area · Press Esc to cancel"
      : "拖动框选要翻译的区域（或直接点击段落块）· 按 Esc 取消";
    deps.areaBannerEl.hidden = false;
    document.documentElement.style.cursor = "crosshair";
    window.addEventListener("pointerdown", onAreaDown, true);
    window.addEventListener("pointermove", onAreaMove, true);
    window.addEventListener("pointerup", onAreaUp, true);
    window.addEventListener("pointercancel", onAreaCancel, true);
    window.addEventListener("blur", onAreaCancel, true);
  }

  return {
    start,
    stop,
    isActive: () => areaModeActive,
  };
}
