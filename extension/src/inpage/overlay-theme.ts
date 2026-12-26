export const ICON_CLOSE =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>';
export const ICON_RETRY =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7"/><path d="M13 2.8v2.7h-2.7"/></svg>';
export const ICON_PEN =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 3.5l2 2L6 12l-2.6.6L4 10z"/></svg>';

// Strict host-level style isolation so page div/html rules cannot distort or hide overlay (Q-V1, Q-V2).
export const HOST_ISOLATION_CSS =
  "all:initial!important;position:fixed!important;inset:0 auto auto 0!important;width:0!important;height:0!important;overflow:visible!important;z-index:2147483647!important;display:block!important;visibility:visible!important;opacity:1!important;transform:none!important;filter:none!important;contain:none!important;pointer-events:none!important;";

// Pick the card palette from the page itself when the user left the theme on "system" (E-17).
export function parseCssColorDark(raw: string): boolean | null {
  const s = (raw || "").trim().toLowerCase();
  if (!s || s === "transparent") return null;

  let m = s.match(
    /rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+))?\)/,
  );
  if (m) {
    if (m[4] !== undefined && Number(m[4]) < 0.5) return null;
    const [r, g, b] = [m[1], m[2], m[3]].map((v) => Number(v) / 255);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.45;
  }

  m = s.match(
    /hsla?\(([\d.]+)(?:deg|rad|turn)?[ ,]+([\d.]+)%[ ,]+([\d.]+)%(?:[ ,/]+([\d.]+))?\)/,
  );
  if (m) {
    if (m[4] !== undefined && Number(m[4]) < 0.5) return null;
    return Number(m[3]) / 100 < 0.45;
  }

  m = s.match(/ok(?:lch|lab)\(([\d.]+)(%)?(?:[^/)]*)(?:\/\s*([\d.]+)(%)?)?\)/);
  if (m) {
    if (m[3] !== undefined) {
      const alpha = m[4] ? Number(m[3]) / 100 : Number(m[3]);
      if (alpha < 0.5) return null;
    }
    const lightness = m[2] ? Number(m[1]) / 100 : Number(m[1]);
    return lightness < 0.55;
  }

  m = s.match(
    /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/,
  );
  if (m) {
    if (m[4] !== undefined && Number(m[4]) < 0.5) return null;
    const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.45;
  }

  return null;
}

export function hostPrefersDark(): boolean {
  const pickScheme = (el: Element | null) => {
    if (!el) return null;
    const cs = (getComputedStyle(el).colorScheme || "").toLowerCase();
    const tokens = cs.split(/\s+/).filter(Boolean);
    if (tokens.includes("dark") && !tokens.includes("light")) return true;
    if (tokens.includes("light") && !tokens.includes("dark")) return false;
    return null;
  };
  const pickBg = (el: Element | null) => {
    if (!el) return null;
    return parseCssColorDark(getComputedStyle(el).backgroundColor);
  };
  const fromBg = pickBg(document.body) ?? pickBg(document.documentElement);
  const fromScheme =
    pickScheme(document.body) ?? pickScheme(document.documentElement);
  if (fromBg !== null) return fromBg;
  if (fromScheme !== null) return fromScheme;
  return matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}
