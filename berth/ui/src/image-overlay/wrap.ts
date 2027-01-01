const NO_LINE_START_PUNCT = new Set(Array.from("，。、；：？！）」』》】〕〉〗〙〛”’.,;:?!)]}"));
const CJK_PARTICLES = String.fromCodePoint(0x4e86, 0x5417, 0x5462, 0x5427, 0x554a, 0x7740, 0x8fc7);
const NO_LINE_START = new Set([
  ...NO_LINE_START_PUNCT,
  ...Array.from(CJK_PARTICLES),
]);
const NO_LINE_END = new Set(Array.from("（「『《【〔〈〖〘〚“‘([{"));
const WHITESPACE_RE = /^\s+$/;
const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

export type OverlayRenderStatus = "idle" | "rendering" | "ready" | "error";
export type OverlayRenderAction = "show-original" | "retry";

export interface OverlayRenderState {
  status: OverlayRenderStatus;
  showSpinner: boolean;
  actions: OverlayRenderAction[];
}

export function deriveOverlayRenderState(input: {
  active: boolean;
  hasOverlays: boolean;
  loading: boolean;
  ready: boolean;
  error: boolean;
}): OverlayRenderState {
  if (!input.active || !input.hasOverlays) {
    return { status: "idle", showSpinner: false, actions: [] };
  }
  if (input.error) {
    return { status: "error", showSpinner: false, actions: ["show-original", "retry"] };
  }
  if (input.ready) {
    return { status: "ready", showSpinner: false, actions: [] };
  }
  return { status: "rendering", showSpinner: true, actions: [] };
}

function isNoLineStartToken(token: string): boolean {
  const chars = Array.from(token);
  return chars.length === 1 && NO_LINE_START.has(chars[0]!);
}

function isNoLineEndToken(token: string): boolean {
  const chars = Array.from(token);
  return chars.length === 1 && NO_LINE_END.has(chars[0]!);
}

function isSingleCjkToken(token: string): boolean {
  const chars = Array.from(token);
  return chars.length === 1 && CJK_RE.test(chars[0]!);
}

function startsWithCjk(token: string): boolean {
  const first = Array.from(token)[0];
  return Boolean(first && CJK_RE.test(first));
}

function segmentParagraphTokens(paragraph: string, lang?: string | null): string[] {
  if (!paragraph) return [];
  const locale = lang && lang.trim() ? lang.trim() : "zh-CN";
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    try {
      const seg = new Intl.Segmenter(locale, { granularity: "word" });
      const raw: string[] = [];
      for (const part of seg.segment(paragraph)) {
        if (!part.segment) continue;
        // Split any multi-character punctuation run containing kinsoku marks into individual chars.
        const chars = Array.from(part.segment);
        if (
          chars.length > 1 &&
          chars.some((ch) => NO_LINE_START_PUNCT.has(ch) || NO_LINE_END.has(ch))
        ) {
          for (const ch of chars) raw.push(ch);
        } else {
          raw.push(part.segment);
        }
      }
      return raw;
    } catch {
      // Fall through to legacy character/word fallback.
    }
  }

  // Fallback when Intl.Segmenter is unavailable: keep ASCII word chunks together, split CJK chars.
  const out: string[] = [];
  let buf = "";
  const flush = () => {
    if (buf) {
      out.push(buf);
      buf = "";
    }
  };
  for (const ch of Array.from(paragraph)) {
    if (/\s/.test(ch)) {
      flush();
      out.push(ch);
    } else if (CJK_RE.test(ch) || NO_LINE_START.has(ch) || NO_LINE_END.has(ch)) {
      flush();
      out.push(ch);
    } else {
      buf += ch;
    }
  }
  flush();
  return out;
}

function breakOversizedToken(
  token: string,
  safeMaxW: number,
  measure: (s: string) => number,
): string[] {
  const chars = Array.from(token);
  const chunks: string[] = [];
  let current = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const next = current + ch;
    if (current && measure(next) > safeMaxW) {
      chunks.push(current);
      current = ch;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [token];
}

function trimTrailingSpaces(tokens: string[]): string[] {
  let end = tokens.length;
  while (end > 0 && WHITESPACE_RE.test(tokens[end - 1]!)) end--;
  return end === tokens.length ? tokens : tokens.slice(0, end);
}

/**
 * Word-aware CJK/Latin line wrapper usable in both Canvas and DOM paths (no DOM dependency).
 * Respects Intl.Segmenter word boundaries when available and enforces basic kinsoku rules
 * (no closing punctuation at line start, no opening brackets/quotes at line end).
 */
export function wrapOverlayTextLines(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
  lang?: string | null,
): string[] {
  const safeMaxW = Math.max(0, Number.isFinite(maxWidth) ? maxWidth : 0);
  const paragraphs = text.split(/\r\n?|\n/);
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (!para) {
      lines.push("");
      continue;
    }
    const tokens = segmentParagraphTokens(para, lang);
    let currentTokens: string[] = [];

    const currentText = () => currentTokens.join("");
    const flushLine = () => {
      const trimmed = trimTrailingSpaces(currentTokens);
      if (trimmed.length > 0) lines.push(trimmed.join(""));
      currentTokens = [];
    };

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      const curStr = currentText();

      // Drop leading whitespace on a fresh wrapped line.
      if (!curStr && WHITESPACE_RE.test(tok)) {
        continue;
      }

      const candidate = curStr + tok;
      if (!curStr) {
        if (measure(tok) <= safeMaxW) {
          currentTokens.push(tok);
        } else {
          const broken = breakOversizedToken(tok, safeMaxW, measure);
          for (let b = 0; b < broken.length - 1; b++) {
            lines.push(broken[b]!);
          }
          currentTokens = [broken[broken.length - 1]!];
        }
        continue;
      }
      if (measure(candidate) <= safeMaxW) {
        currentTokens.push(tok);
        continue;
      }

      // Drop wrapping whitespace at line end.
      if (WHITESPACE_RE.test(tok)) {
        flushLine();
        continue;
      }

      // Kinsoku: never put closing punctuation at line start.
      if (isNoLineStartToken(tok)) {
        const trimmedCur = trimTrailingSpaces(currentTokens);
        if (trimmedCur.length >= 2) {
          const carry = trimmedCur.pop()!;
          const carriedLine = carry + tok;
          if (measure(carriedLine) <= safeMaxW) {
            currentTokens = trimmedCur;
            flushLine();
            currentTokens = [carry, tok];
            continue;
          }
        }
        // Hang punctuation on the current line rather than starting the next line with it.
        currentTokens.push(tok);
        continue;
      }

      // Kinsoku: pull trailing opening bracket/quote down with the next token,
      // and avoid stranding a single CJK character word before another CJK word at line end.
      const trimmedCur = trimTrailingSpaces(currentTokens);
      let carriedOpen: string[] = [];
      if (
        trimmedCur.length >= 2 &&
        isSingleCjkToken(trimmedCur[trimmedCur.length - 1]!) &&
        !isNoLineStartToken(trimmedCur[trimmedCur.length - 1]!) &&
        startsWithCjk(tok)
      ) {
        const last = trimmedCur[trimmedCur.length - 1]!;
        let keepCount = trimmedCur.length - 1;
        while (keepCount > 0 && isNoLineEndToken(trimmedCur[keepCount - 1]!)) {
          keepCount--;
        }
        const prefixLen = trimmedCur.length - 1 - keepCount;
        const candidateCarry =
          trimmedCur.slice(keepCount, trimmedCur.length).join("") + tok;
        if (keepCount > 0 && measure(candidateCarry) <= safeMaxW) {
          carriedOpen.unshift(last);
          trimmedCur.pop();
          for (let p = 0; p < prefixLen; p++) {
            carriedOpen.unshift(trimmedCur.pop()!);
          }
        }
      }
      while (
        trimmedCur.length > 0 &&
        isNoLineEndToken(trimmedCur[trimmedCur.length - 1]!)
      ) {
        carriedOpen.unshift(trimmedCur.pop()!);
      }
      if (trimmedCur.length > 0) {
        currentTokens = trimmedCur;
        flushLine();
      } else {
        currentTokens = [];
      }

      const nextPrefix = carriedOpen.join("");
      const nextCombined = nextPrefix + tok;
      if (measure(nextCombined) <= safeMaxW) {
        currentTokens = [...carriedOpen, tok];
      } else if (carriedOpen.length > 0 && measure(tok) <= safeMaxW) {
        currentTokens = [...carriedOpen, tok];
      } else {
        const broken = breakOversizedToken(nextCombined, safeMaxW, measure);
        for (let b = 0; b < broken.length - 1; b++) {
          lines.push(broken[b]!);
        }
        currentTokens = [broken[broken.length - 1]!];
      }
    }

    if (currentTokens.length > 0) {
      flushLine();
    } else if (lines.length === 0) {
      lines.push("");
    }
  }

  return lines.length > 0 ? lines : [""];
}

export function truncateOverlayLine(
  line: string,
  maxWidth: number,
  measure: (s: string) => number,
): string {
  if (measure(line) <= maxWidth) return line;
  const ellipsis = "…";
  const chars = Array.from(line);
  let out = "";
  for (const ch of chars) {
    if (measure(out + ch + ellipsis) > maxWidth) break;
    out += ch;
  }
  return out + ellipsis;
}
