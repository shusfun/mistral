import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_ROOTS = ["web/src", "shared/design-system"];
export const CJK_ONLY_ROOTS = ["extension/src"];
export const DEFAULT_BASELINE_REL = "scripts/ui-guards-baseline.txt";

export const RULE_IDS = [
  "raw-control",
  "hardcoded-color",
  "font-11px",
  "page-status-color",
  "cjk-halfwidth-punct",
];

const KNOWN_RULES = new Set(RULE_IDS);
const NON_BASELINE_RULES = new Set(["cjk-halfwidth-punct"]);
const SKIP_DIRS = new Set([".git", "node_modules", "dist"]);
const SCAN_EXT_RE = /\.(tsx|ts|css)$/;

const RAW_CONTROL_EXEMPT_PREFIXES = ["web/src/ui/", "shared/design-system/"];
const TOKENS_CSS_REL = "shared/design-system/tokens.css";
const PAGE_STATUS_PREFIXES = ["web/src/pages/", "web/src/components/"];
const CJK_SCAN_PREFIXES = ["web/src/", "extension/src/"];

const CJK_CHAR_RE =
  /[\p{Script=Han}\u3001-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/u;
const HW_PUNCT_RE = /\.{3,}|[?:,()]/g;
const DOT_MIDDOT_RE = /。 ?·/g;
const URL_SPAN_RE =
  /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>，。？！；：（）「」『』【】《》、]+/g;
const EXEMPT_ATTR_RE = /^(?:aria-[\w-]+|data-[\w-]+|class|className|key)$/;
const REL_PATH_RE = /^\.\.?\//;
const REGEX_PRE_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "yield",
  "await",
  "in",
  "instanceof",
  "new",
  "of",
  "else",
  "do",
  "export",
  "default",
]);
const JSX_PRE_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "yield",
  "await",
  "else",
  "do",
  "default",
  "in",
]);

const RAW_CONTROL_RE = /<(button|input|select|table|textarea)[\s>/]/g;
const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/g;
const FUNC_COLOR_RE = /\b(?:rgba?|hsla?)\(/gi;
const CSS_CUSTOM_PROP_DECL_RE = /^\s*--[\w-]+\s*:/;
const HREF_PREFIX_RE = /href\s*=\s*(?:\{\s*)?["'`]?$/i;
const FONT_11PX_RE = /font-size:\s*11px\b|fontSize:\s*["']?11(?:px)?(?![\d.])/g;
const PAGE_STATUS_COLOR_RE =
  /--(?:status-(?:ok|active|queued|attention|fault|off|unknown)|palette-(?:good|bad|warn|info)|color-(?:success|danger|warning|error))\b/g;

export function normalizeRelPath(relPath) {
  return String(relPath).replaceAll("\\", "/");
}

export function makeRulePathKey(rule, relPath) {
  return `${rule}\t${normalizeRelPath(relPath)}`;
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Masks comments with spaces while preserving line breaks and character offsets.
 * Handles `/* ... *\/` (including JSX `{/* ... *\/}`) for all extensions and `//`
 * line comments for `.ts`/`.tsx`, skipping quoted strings so URLs stay intact.
 */
export function maskComments(text, isCss = false) {
  const len = text.length;
  const out = new Array(len);
  let i = 0;
  let quote = "";
  let inBlock = false;
  let inLine = false;

  while (i < len) {
    const ch = text[i];
    const next = i + 1 < len ? text[i + 1] : "";
    if (inBlock) {
      if (ch === "*" && next === "/") {
        out[i] = out[i + 1] = " ";
        i += 2;
        inBlock = false;
      } else {
        out[i] = ch === "\n" || ch === "\r" ? ch : " ";
        i += 1;
      }
      continue;
    }
    if (inLine) {
      if (ch === "\n" || ch === "\r") {
        out[i] = ch;
        inLine = false;
      } else {
        out[i] = " ";
      }
      i += 1;
      continue;
    }
    if (quote) {
      out[i] = ch;
      if (ch === "\\" && i + 1 < len) {
        out[i + 1] = next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = "";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      out[i] = out[i + 1] = " ";
      i += 2;
      inBlock = true;
      continue;
    }
    if (!isCss && ch === "/" && next === "/" && (i === 0 || text[i - 1] !== ":")) {
      out[i] = out[i + 1] = " ";
      i += 2;
      inLine = true;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    out[i] = ch;
    i += 1;
  }
  return out.join("");
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function isExcludedHexColor(lineText, colIndex) {
  if (colIndex > 0 && lineText[colIndex - 1] === "&") return true;
  return HREF_PREFIX_RE.test(lineText.slice(0, colIndex));
}

function collectRegexMatches(re, text, onMatch) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) onMatch(m);
}

function offsetToLineCol(lineStarts, offset) {
  const line = offsetToLine(lineStarts, offset);
  return { line, col: offset - lineStarts[line - 1] + 1 };
}

function charBefore(str, idx) {
  if (idx <= 0) return { ch: "", len: 0 };
  const code = str.charCodeAt(idx - 1);
  if (code >= 0xdc00 && code <= 0xdfff && idx >= 2) {
    const hi = str.charCodeAt(idx - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return { ch: str.slice(idx - 2, idx), len: 2 };
  }
  return { ch: str[idx - 1], len: 1 };
}

function charAfter(str, idx) {
  if (idx >= str.length) return { ch: "", len: 0 };
  const code = str.charCodeAt(idx);
  if (code >= 0xd800 && code <= 0xdbff && idx + 1 < str.length) {
    const lo = str.charCodeAt(idx + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) return { ch: str.slice(idx, idx + 2), len: 2 };
  }
  return { ch: str[idx], len: 1 };
}

function isIdentStart(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isJsxNamePart(ch) {
  return isIdentPart(ch) || ch === "." || ch === "-" || ch === ":";
}

function makeSnippet(segText, mStart, mEnd) {
  const winStart = Math.max(0, mStart - 16);
  const winEnd = Math.min(segText.length, mEnd + 16);
  let slice = segText.slice(winStart, winEnd).replace(/\s+/g, " ").trim();
  if (winStart > 0 && segText.length > 40) slice = `…${slice}`;
  if (winEnd < segText.length && segText.length > 40) slice = `${slice}…`;
  return slice;
}

function findUrlSpans(text) {
  if (!text.includes("://")) return [];
  const spans = [];
  URL_SPAN_RE.lastIndex = 0;
  let m;
  while ((m = URL_SPAN_RE.exec(text)) !== null) {
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

function inSpans(spans, start, end) {
  for (const [s, e] of spans) {
    if (start >= s && end <= e) return true;
  }
  return false;
}

function checkCjkSegment(segText, segOffset, opts, emit) {
  if (!segText) return;
  if (opts.isString && !/\s/.test(segText) && REL_PATH_RE.test(segText)) return;
  // Quick bailout if segment contains no CJK code points at all.
  if (!CJK_CHAR_RE.test(segText)) return;

  const urlSpans = findUrlSpans(segText);

  DOT_MIDDOT_RE.lastIndex = 0;
  let m;
  while ((m = DOT_MIDDOT_RE.exec(segText)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (inSpans(urlSpans, start, end)) continue;
    emit(segOffset + start, makeSnippet(segText, start, end));
  }

  HW_PUNCT_RE.lastIndex = 0;
  while ((m = HW_PUNCT_RE.exec(segText)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (inSpans(urlSpans, start, end)) continue;

    const lb1 = charBefore(segText, start);
    let leftAdj = lb1.len > 0 && CJK_CHAR_RE.test(lb1.ch);
    if (!leftAdj && lb1.ch === " ") {
      const lb2 = charBefore(segText, start - lb1.len);
      leftAdj = lb2.len > 0 && CJK_CHAR_RE.test(lb2.ch);
    }

    const ra1 = charAfter(segText, end);
    let rightAdj = ra1.len > 0 && CJK_CHAR_RE.test(ra1.ch);
    if (!rightAdj && ra1.ch === " ") {
      const ra2 = charAfter(segText, end + ra1.len);
      rightAdj = ra2.len > 0 && CJK_CHAR_RE.test(ra2.ch);
    }

    if (leftAdj || rightAdj) {
      emit(segOffset + start, makeSnippet(segText, start, end));
    }
  }
}

function canStartRegex(prevKind, prevVal) {
  if (prevKind === "start") return true;
  if (prevKind === "ident") return REGEX_PRE_KEYWORDS.has(prevVal);
  if (prevKind === "punct") {
    return (
      prevVal !== ")" &&
      prevVal !== "]" &&
      prevVal !== "++" &&
      prevVal !== "--" &&
      prevVal !== ">"
    );
  }
  return false;
}

function canStartJsx(prevKind, prevVal) {
  if (prevKind === "start") return true;
  if (prevKind === "ident") return JSX_PRE_KEYWORDS.has(prevVal);
  if (prevKind === "punct") {
    return (
      prevVal === "(" ||
      prevVal === "[" ||
      prevVal === "{" ||
      prevVal === "," ||
      prevVal === ";" ||
      prevVal === ":" ||
      prevVal === "?" ||
      prevVal === "=" ||
      prevVal === "=>" ||
      prevVal === "&&" ||
      prevVal === "||" ||
      prevVal === "??" ||
      prevVal === "!"
    );
  }
  return false;
}

function makeCodeFrame(kind, exempt = false) {
  return {
    kind,
    exempt,
    braceDepth: kind === "code" ? 0 : 1,
    parenStack: [],
    prevKind: "start",
    prevVal: "",
    prevPrevKind: "start",
    prevPrevVal: "",
    prev3Kind: "start",
    prev3Val: "",
    expectImportString: false,
  };
}

function pushToken(frame, kind, val) {
  frame.prev3Kind = frame.prevPrevKind;
  frame.prev3Val = frame.prevPrevVal;
  frame.prevPrevKind = frame.prevKind;
  frame.prevPrevVal = frame.prevVal;
  frame.prevKind = kind;
  frame.prevVal = val;
}

function isExemptCallBeforeParen(frame) {
  // console.<method>(
  if (
    frame.prevKind === "ident" &&
    frame.prevPrevKind === "punct" &&
    frame.prevPrevVal === "." &&
    frame.prev3Kind === "ident" &&
    frame.prev3Val === "console"
  ) {
    return true;
  }
  // import( / require(
  if (
    frame.prevKind === "ident" &&
    (frame.prevVal === "import" || frame.prevVal === "require") &&
    !(frame.prevPrevKind === "punct" && frame.prevPrevVal === ".")
  ) {
    return true;
  }
  return false;
}

export function scanCjkHalfwidthPunct(norm, content, lineStarts) {
  const isTsx = norm.endsWith(".tsx");
  const len = content.length;
  const findings = [];
  const stack = [makeCodeFrame("code", false)];
  let i = 0;

  const isExempt = () => {
    for (let k = stack.length - 1; k >= 0; k--) {
      const f = stack[k];
      if (f.exempt) return true;
      if (f.parenStack && f.parenStack.some(Boolean)) return true;
    }
    return false;
  };

  const emit = (offset, snippet) => {
    const { line, col } = offsetToLineCol(lineStarts, offset);
    findings.push({
      rule: "cjk-halfwidth-punct",
      path: norm,
      line,
      col,
      text: snippet,
    });
  };

  const scanTemplateChars = () => {
    const segStart = i;
    while (i < len) {
      const ch = content[i];
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === "`") {
        const tmplFrame = stack.pop();
        if (!tmplFrame.exempt && !isExempt()) {
          checkCjkSegment(content.slice(segStart, i), segStart, { isString: false }, emit);
        }
        i += 1;
        const parent = stack[stack.length - 1];
        if (parent && parent.parenStack) pushToken(parent, "string", "`");
        return;
      }
      if (ch === "$" && i + 1 < len && content[i + 1] === "{") {
        const tmplFrame = stack[stack.length - 1];
        if (!tmplFrame.exempt && !isExempt()) {
          checkCjkSegment(content.slice(segStart, i), segStart, { isString: false }, emit);
        }
        i += 2;
        stack.push(makeCodeFrame("template-expr", tmplFrame.exempt));
        return;
      }
      i += 1;
    }
  };

  while (i < len) {
    const frame = stack[stack.length - 1];
    const ch = content[i];
    const next = i + 1 < len ? content[i + 1] : "";

    // Resumed inside a template literal after `${...}` closed.
    if (frame.kind === "template") {
      scanTemplateChars();
      continue;
    }

    // Inside JSX children: raw text until `<` or `{`.
    if (frame.kind === "jsx-children") {
      const segStart = i;
      while (i < len && content[i] !== "<" && content[i] !== "{") {
        i += 1;
      }
      if (i > segStart && !isExempt()) {
        checkCjkSegment(content.slice(segStart, i), segStart, { isString: false }, emit);
      }
      if (i >= len) break;
      if (content[i] === "{") {
        i += 1;
        stack.push(makeCodeFrame("jsx-expr", isExempt()));
        continue;
      }
      // content[i] === "<"
      if (i + 1 < len && content[i + 1] === "/") {
        i += 2;
        while (i < len && content[i] !== ">") i += 1;
        if (i < len) i += 1;
        stack.pop();
        const parent = stack[stack.length - 1];
        if (parent && parent.parenStack) pushToken(parent, "punct", ">");
        continue;
      }
      // Opening nested JSX tag
      const tagStart = i;
      i += 1;
      stack.push({
        kind: "jsx-tag",
        tagStart,
        afterName: false,
        expectAttrValue: false,
        pendingExempt: false,
        exempt: isExempt(),
      });
      continue;
    }

    // Inside JSX opening tag `<Tag ...>`
    if (frame.kind === "jsx-tag") {
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < len && !(content[i] === "*" && content[i + 1] === "/")) i += 1;
        i = Math.min(len, i + 2);
        continue;
      }
      if (ch === "/" && next === "/") {
        i += 2;
        while (i < len && content[i] !== "\n" && content[i] !== "\r") i += 1;
        continue;
      }
      if (ch === ">") {
        i += 1;
        frame.kind = "jsx-children";
        continue;
      }
      if (ch === "/" && next === ">") {
        i += 2;
        stack.pop();
        const parent = stack[stack.length - 1];
        if (parent && parent.parenStack) pushToken(parent, "punct", ">");
        continue;
      }
      if (ch === "{") {
        const attrExempt = frame.expectAttrValue && frame.pendingExempt;
        frame.expectAttrValue = false;
        frame.pendingExempt = false;
        i += 1;
        stack.push(makeCodeFrame("jsx-expr", frame.exempt || attrExempt));
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        const attrExempt = frame.expectAttrValue && frame.pendingExempt;
        frame.expectAttrValue = false;
        frame.pendingExempt = false;
        i += 1;
        const segStart = i;
        while (i < len && content[i] !== quote) {
          if (content[i] === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          i += 1;
        }
        if (!frame.exempt && !attrExempt) {
          checkCjkSegment(content.slice(segStart, i), segStart, { isString: true }, emit);
        }
        if (i < len) i += 1;
        continue;
      }
      if (ch === "=") {
        if (!frame.afterName) {
          // Not a valid JSX tag start; rewind.
          stack.pop();
          i = frame.tagStart + 1;
          const parent = stack[stack.length - 1];
          if (parent && parent.parenStack) pushToken(parent, "punct", "<");
          continue;
        }
        frame.expectAttrValue = true;
        i += 1;
        continue;
      }
      // TS generic parameter list `<T,>` or `<T>(x)` bailout
      if (ch === "," || ch === "(" || ch === ";" || ch === "?") {
        stack.pop();
        i = frame.tagStart + 1;
        const parent = stack[stack.length - 1];
        if (parent && parent.parenStack) pushToken(parent, "punct", "<");
        continue;
      }
      // Generic type args on component `<Select<string> ... />`
      if (ch === "<" && frame.afterName) {
        let depth = 1;
        i += 1;
        while (i < len && depth > 0) {
          if (content[i] === "<") depth += 1;
          else if (content[i] === ">") depth -= 1;
          i += 1;
        }
        continue;
      }
      if (isIdentStart(ch)) {
        const start = i;
        i += 1;
        while (i < len && isJsxNamePart(content[i])) i += 1;
        const name = content.slice(start, i);
        if (!frame.afterName) {
          frame.afterName = true;
        } else {
          if (name === "extends" || name === "implements") {
            stack.pop();
            i = frame.tagStart + 1;
            const parent = stack[stack.length - 1];
            if (parent && parent.parenStack) pushToken(parent, "punct", "<");
            continue;
          }
          frame.pendingExempt = EXEMPT_ATTR_RE.test(name);
          frame.expectAttrValue = false;
        }
        continue;
      }
      // Fallback: advance 1
      i += 1;
      continue;
    }

    // Code / template-expr / jsx-expr modes
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(content[i] === "*" && content[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && content[i] !== "\n" && content[i] !== "\r") i += 1;
      continue;
    }

    // String literals
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const exemptImport = frame.expectImportString;
      frame.expectImportString = false;
      i += 1;
      const segStart = i;
      while (i < len && content[i] !== quote) {
        if (content[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (content[i] === "\n" || content[i] === "\r") break;
        i += 1;
      }
      if (!exemptImport && !isExempt()) {
        checkCjkSegment(content.slice(segStart, i), segStart, { isString: true }, emit);
      }
      if (i < len && content[i] === quote) i += 1;
      pushToken(frame, "string", quote);
      continue;
    }

    // Template literals
    if (ch === "`") {
      frame.expectImportString = false;
      i += 1;
      const tmplExempt = isExempt();
      stack.push({ kind: "template", exempt: tmplExempt });
      scanTemplateChars();
      continue;
    }

    // Regex literals vs division
    if (ch === "/") {
      frame.expectImportString = false;
      if (canStartRegex(frame.prevKind, frame.prevVal)) {
        const start = i;
        i += 1;
        let inCharClass = false;
        let closed = false;
        while (i < len) {
          const rc = content[i];
          if (rc === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (rc === "\n" || rc === "\r") break;
          if (rc === "[") inCharClass = true;
          else if (rc === "]") inCharClass = false;
          else if (rc === "/" && !inCharClass) {
            closed = true;
            i += 1;
            break;
          }
          i += 1;
        }
        if (closed) {
          while (i < len && /[a-z]/i.test(content[i])) i += 1;
          pushToken(frame, "regex", "/");
          continue;
        }
        // Rewind if not a valid regex literal
        i = start + 1;
      } else {
        i += 1;
      }
      pushToken(frame, "punct", "/");
      continue;
    }

    // JSX opening tag start (in .tsx only)
    if (
      isTsx &&
      ch === "<" &&
      (next === ">" || isIdentStart(next)) &&
      canStartJsx(frame.prevKind, frame.prevVal)
    ) {
      frame.expectImportString = false;
      const tagStart = i;
      i += 1;
      stack.push({
        kind: "jsx-tag",
        tagStart,
        afterName: false,
        expectAttrValue: false,
        pendingExempt: false,
        exempt: isExempt(),
      });
      continue;
    }

    // Braces
    if (ch === "{") {
      frame.expectImportString = false;
      frame.braceDepth += 1;
      i += 1;
      pushToken(frame, "punct", "{");
      continue;
    }
    if (ch === "}") {
      frame.expectImportString = false;
      i += 1;
      if (frame.kind === "template-expr" || frame.kind === "jsx-expr") {
        frame.braceDepth -= 1;
        if (frame.braceDepth === 0) {
          stack.pop();
          const parent = stack[stack.length - 1];
          if (parent && parent.parenStack) pushToken(parent, "punct", "}");
          continue;
        }
      } else if (frame.braceDepth > 0) {
        frame.braceDepth -= 1;
      }
      pushToken(frame, "punct", "}");
      continue;
    }

    // Parentheses (tracks console.*/import()/require())
    if (ch === "(") {
      frame.expectImportString = false;
      frame.parenStack.push(isExemptCallBeforeParen(frame));
      i += 1;
      pushToken(frame, "punct", "(");
      continue;
    }
    if (ch === ")") {
      frame.expectImportString = false;
      if (frame.parenStack.length > 0) frame.parenStack.pop();
      i += 1;
      pushToken(frame, "punct", ")");
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(content[i])) i += 1;
      const word = content.slice(start, i);
      const afterDot = frame.prevKind === "punct" && frame.prevVal === ".";
      frame.expectImportString =
        !afterDot && (word === "import" || word === "from");
      pushToken(frame, "ident", word);
      continue;
    }

    // Numbers
    if (ch >= "0" && ch <= "9") {
      frame.expectImportString = false;
      i += 1;
      while (i < len && (isIdentPart(content[i]) || content[i] === ".")) i += 1;
      pushToken(frame, "number", "0");
      continue;
    }

    // Multi-char punctuation we care about
    frame.expectImportString = false;
    const two = content.slice(i, i + 2);
    if (
      two === "=>" ||
      two === "&&" ||
      two === "||" ||
      two === "??" ||
      two === "++" ||
      two === "--"
    ) {
      i += 2;
      pushToken(frame, "punct", two);
      continue;
    }

    i += 1;
    pushToken(frame, "punct", ch);
  }

  return findings;
}

export function scanFileContent(relPath, content, { onlyRules = null } = {}) {
  const norm = normalizeRelPath(relPath);
  const isCss = norm.endsWith(".css");
  const isTsx = norm.endsWith(".tsx");
  const isTs = norm.endsWith(".ts");
  const findings = [];
  const allowRule = (rule) => onlyRules === null || onlyRules.has(rule);

  const masked = maskComments(content, isCss);
  const lineStarts = buildLineStarts(content);
  const rawLines = content.split(/\r?\n/);
  const maskedLines = masked.split(/\r?\n/);

  const pushFinding = (rule, line) => {
    findings.push({ rule, path: norm, line, text: (rawLines[line - 1] ?? "").trim() });
  };

  // 1. raw-control (.tsx, exempt ui & design-system)
  if (
    allowRule("raw-control") &&
    isTsx &&
    !RAW_CONTROL_EXEMPT_PREFIXES.some((p) => norm.startsWith(p))
  ) {
    collectRegexMatches(RAW_CONTROL_RE, masked, (m) => {
      pushFinding("raw-control", offsetToLine(lineStarts, m.index));
    });
  }

  // 2. hardcoded-color (.css/.tsx/.ts, exempt tokens.css & CSS custom property declarations)
  if (allowRule("hardcoded-color") && norm !== TOKENS_CSS_REL) {
    for (let i = 0; i < maskedLines.length; i++) {
      const rawLine = rawLines[i] ?? "";
      const maskedLine = maskedLines[i] ?? "";
      if (isCss && CSS_CUSTOM_PROP_DECL_RE.test(rawLine)) continue;
      collectRegexMatches(HEX_COLOR_RE, maskedLine, (m) => {
        if (!isExcludedHexColor(maskedLine, m.index)) pushFinding("hardcoded-color", i + 1);
      });
      collectRegexMatches(FUNC_COLOR_RE, maskedLine, () => pushFinding("hardcoded-color", i + 1));
    }
  }

  // 3. font-11px (no exemptions)
  if (allowRule("font-11px")) {
    collectRegexMatches(FONT_11PX_RE, masked, (m) => {
      pushFinding("font-11px", offsetToLine(lineStarts, m.index));
    });
  }

  // 4. page-status-color (web/src/pages/** and web/src/components/**)
  if (allowRule("page-status-color") && PAGE_STATUS_PREFIXES.some((p) => norm.startsWith(p))) {
    collectRegexMatches(PAGE_STATUS_COLOR_RE, masked, (m) => {
      pushFinding("page-status-color", offsetToLine(lineStarts, m.index));
    });
  }

  // 5. cjk-halfwidth-punct (web/src/** and extension/src/** .ts/.tsx, never baselined)
  if (
    allowRule("cjk-halfwidth-punct") &&
    (isTs || isTsx) &&
    CJK_SCAN_PREFIXES.some((p) => norm.startsWith(p))
  ) {
    for (const item of scanCjkHalfwidthPunct(norm, content, lineStarts)) {
      findings.push(item);
    }
  }

  return findings;
}

export function collectUiViolations(
  repoRoot,
  roots = DEFAULT_ROOTS,
  { cjkOnlyRoots = roots === DEFAULT_ROOTS ? CJK_ONLY_ROOTS : [] } = {},
) {
  const findings = [];
  const existingFiles = new Set();
  const cjkOnlySet = new Set(["cjk-halfwidth-punct"]);

  const walk = (absDir, onlyRules) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) {
          walk(path.join(absDir, ent.name), onlyRules);
        }
        continue;
      }
      if (!SCAN_EXT_RE.test(ent.name) || ent.name.endsWith(".d.ts")) {
        continue;
      }
      const absFile = path.join(absDir, ent.name);
      const relPath = normalizeRelPath(path.relative(repoRoot, absFile));
      existingFiles.add(relPath);
      const content = fs.readFileSync(absFile, "utf8");
      const fileFindings = scanFileContent(relPath, content, { onlyRules });
      for (const item of fileFindings) {
        findings.push(item);
      }
    }
  };

  for (const relRoot of roots) {
    const absRoot = path.join(repoRoot, normalizeRelPath(relRoot));
    if (fs.existsSync(absRoot)) {
      walk(absRoot, null);
    }
  }
  for (const relRoot of cjkOnlyRoots) {
    const normRoot = normalizeRelPath(relRoot);
    if (roots.some((r) => normalizeRelPath(r) === normRoot)) continue;
    const absRoot = path.join(repoRoot, normRoot);
    if (fs.existsSync(absRoot)) {
      walk(absRoot, cjkOnlySet);
    }
  }

  return { findings, existingFiles };
}

export function parseBaseline(text) {
  const baseline = new Map();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i].replace(/\r$/, "");
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    if (parts.length !== 3) {
      throw new Error(
        `baseline line ${lineNo}: expected <count>\\t<rule>\\t<path>, got ${JSON.stringify(line)}`,
      );
    }
    const [countStr, rule, relPath] = parts;
    if (!/^[1-9]\d*$/.test(countStr)) {
      throw new Error(
        `baseline line ${lineNo}: invalid count ${JSON.stringify(countStr)} (must be positive integer)`,
      );
    }
    const count = Number(countStr);
    if (!KNOWN_RULES.has(rule)) {
      throw new Error(`baseline line ${lineNo}: unknown rule ${JSON.stringify(rule)}`);
    }
    if (NON_BASELINE_RULES.has(rule)) {
      throw new Error(`baseline line ${lineNo}: rule ${JSON.stringify(rule)} is not allowed in baseline`);
    }
    if (
      relPath === "" ||
      relPath.trim() !== relPath ||
      relPath.includes("\\") ||
      relPath.startsWith("/") ||
      relPath.split("/").includes("..")
    ) {
      throw new Error(`baseline line ${lineNo}: invalid path ${JSON.stringify(relPath)}`);
    }
    const key = makeRulePathKey(rule, relPath);
    if (baseline.has(key)) {
      throw new Error(`baseline line ${lineNo}: duplicate entry for (${rule}, ${relPath})`);
    }
    baseline.set(key, count);
  }
  return baseline;
}

export function aggregateFindings(findings) {
  const counts = new Map();
  const grouped = new Map();
  for (const item of findings) {
    const normPath = normalizeRelPath(item.path);
    const key = makeRulePathKey(item.rule, normPath);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    let list = grouped.get(key);
    if (!list) {
      list = [];
      grouped.set(key, list);
    }
    list.push(
      item.col !== undefined
        ? { line: item.line, col: item.col, text: item.text }
        : { line: item.line, text: item.text },
    );
  }
  return { counts, grouped };
}

function splitRulePathKey(key) {
  const tab = key.indexOf("\t");
  return { rule: key.slice(0, tab), path: key.slice(tab + 1) };
}

function sortKeys(keys) {
  return [...keys].sort((ka, kb) => {
    const a = splitRulePathKey(ka);
    const b = splitRulePathKey(kb);
    const byRule = compareText(a.rule, b.rule);
    return byRule !== 0 ? byRule : compareText(a.path, b.path);
  });
}

export function formatBaseline(countsMap) {
  const lines = sortKeys(countsMap.keys())
    .filter((key) => {
      const { rule } = splitRulePathKey(key);
      return !NON_BASELINE_RULES.has(rule) && countsMap.get(key) > 0;
    })
    .map((key) => {
      const { rule, path: relPath } = splitRulePathKey(key);
      return `${countsMap.get(key)}\t${rule}\t${relPath}`;
    });
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

export function summarizeByRule(countsMap) {
  const byRule = {};
  for (const rule of RULE_IDS) {
    byRule[rule] = 0;
  }
  for (const [key, count] of countsMap.entries()) {
    const { rule } = splitRulePathKey(key);
    byRule[rule] = (byRule[rule] ?? 0) + count;
  }
  return byRule;
}

export function diffBaselines(oldBaseline, newCounts) {
  const allKeys = sortKeys(new Set([...oldBaseline.keys(), ...newCounts.keys()]));
  const added = [];
  const removed = [];
  const increased = [];
  const decreased = [];

  for (const key of allKeys) {
    const oldVal = oldBaseline.get(key) ?? 0;
    const newVal = newCounts.get(key) ?? 0;
    const { rule, path: relPath } = splitRulePathKey(key);
    if (oldVal === 0 && newVal > 0) {
      added.push({ rule, path: relPath, from: 0, to: newVal });
    } else if (oldVal > 0 && newVal === 0) {
      removed.push({ rule, path: relPath, from: oldVal, to: 0 });
    } else if (newVal > oldVal) {
      increased.push({ rule, path: relPath, from: oldVal, to: newVal });
    } else if (newVal < oldVal) {
      decreased.push({ rule, path: relPath, from: oldVal, to: newVal });
    }
  }
  return { added, removed, increased, decreased };
}

export function evaluateUiGuards(findings, baseline, { existingFiles = null } = {}) {
  const { counts, grouped } = aggregateFindings(findings);
  const allKeys = sortKeys(new Set([...counts.keys(), ...baseline.keys()]));
  const failures = [];
  const notices = [];
  let addedViolations = 0;
  let totalViolations = 0;

  for (const key of allKeys) {
    const { rule, path: relPath } = splitRulePathKey(key);
    const actual = counts.get(key) ?? 0;
    const hasBase = !NON_BASELINE_RULES.has(rule) && baseline.has(key);
    const base = hasBase ? baseline.get(key) : 0;
    totalViolations += actual;

    if (!hasBase && actual > 0) {
      addedViolations += actual;
      failures.push({ rule, path: relPath, baseline: 0, actual, delta: actual, kind: "new", matches: grouped.get(key) ?? [] });
    } else if (hasBase && actual > base) {
      const delta = actual - base;
      addedViolations += delta;
      failures.push({ rule, path: relPath, baseline: base, actual, delta, kind: "increased", matches: grouped.get(key) ?? [] });
    } else if (hasBase && actual < base) {
      const deleted = actual === 0 && existingFiles !== null && !existingFiles.has(relPath);
      notices.push({ rule, path: relPath, baseline: base, actual, kind: deleted ? "deleted" : "reduced" });
    }
  }

  return {
    ok: failures.length === 0,
    totalViolations,
    addedViolations,
    byRule: summarizeByRule(counts),
    failures,
    notices,
  };
}

function parseArgs(argv) {
  let repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let baselinePath = null;
  let roots = DEFAULT_ROOTS;
  let writeBaseline = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root" && i + 1 < argv.length) {
      repoRoot = path.resolve(argv[++i]);
    } else if (arg === "--baseline" && i + 1 < argv.length) {
      baselinePath = argv[++i];
    } else if (arg === "--roots" && i + 1 < argv.length) {
      roots = argv[++i]
        .split(",")
        .map((s) => normalizeRelPath(s.trim()).replace(/\/+$/, ""))
        .filter(Boolean);
    } else if (arg === "--write-baseline") {
      writeBaseline = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { repoRoot, baselinePath, roots, writeBaseline, json };
}

function runCli() {
  const { repoRoot, baselinePath, roots, writeBaseline, json } = parseArgs(process.argv.slice(2));
  const resolvedBaseline = baselinePath
    ? path.isAbsolute(baselinePath)
      ? baselinePath
      : path.join(repoRoot, baselinePath)
    : path.join(repoRoot, DEFAULT_BASELINE_REL);

  const { findings, existingFiles } = collectUiViolations(repoRoot, roots);
  const { counts } = aggregateFindings(findings);

  if (writeBaseline) {
    let oldBaseline = new Map();
    if (fs.existsSync(resolvedBaseline)) {
      oldBaseline = parseBaseline(fs.readFileSync(resolvedBaseline, "utf8"));
    }
    const content = formatBaseline(counts);
    fs.mkdirSync(path.dirname(resolvedBaseline), { recursive: true });
    fs.writeFileSync(resolvedBaseline, content, "utf8");
    const diff = diffBaselines(oldBaseline, counts);
    const byRule = summarizeByRule(counts);
    const lines = content === "" ? 0 : content.trimEnd().split("\n").length;

    const relBase = normalizeRelPath(path.relative(repoRoot, resolvedBaseline));
    if (json) {
      console.log(JSON.stringify({ ok: true, mode: "write-baseline", baselinePath: relBase, scannedFiles: existingFiles.size, entries: lines, totalViolations: findings.length, byRule, diff }, null, 2));
      return;
    }
    console.log(`已写入基线 ${relBase}（${lines} 条记录，共 ${findings.length} 处违规，扫描 ${existingFiles.size} 个文件）`);
    console.log(`按规则汇总：${RULE_IDS.map((r) => `${r}=${byRule[r] ?? 0}`).join(", ")}`);
    console.log(`变更摘要：新增 ${diff.added.length} 项，移除 ${diff.removed.length} 项，增加 ${diff.increased.length} 项，减少 ${diff.decreased.length} 项`);
    return;
  }

  let baseline = new Map();
  let baselineMissing = false;
  if (fs.existsSync(resolvedBaseline)) {
    baseline = parseBaseline(fs.readFileSync(resolvedBaseline, "utf8"));
  } else {
    baselineMissing = true;
  }

  const result = evaluateUiGuards(findings, baseline, { existingFiles });
  if (json) {
    console.log(JSON.stringify({ ...result, scannedFiles: existingFiles.size, baselineEntries: baseline.size, baselineMissing }, null, 2));
    if (!result.ok) process.exit(1);
    return;
  }

  if (baselineMissing) {
    console.warn(`警告：未找到基线文件 ${DEFAULT_BASELINE_REL}，按空基线检查`);
  }

  for (const notice of result.notices) {
    if (notice.kind === "deleted") {
      console.log(
        `提示（可收紧，文件已删）：[${notice.rule}] ${notice.path} 基线 ${notice.baseline} -> 0`,
      );
    } else {
      console.log(
        `提示（可收紧）：[${notice.rule}] ${notice.path} ${notice.actual} < 基线 ${notice.baseline}`,
      );
    }
  }

  if (!result.ok) {
    for (const f of result.failures) {
      const label =
        f.kind === "new"
          ? `新增 [${f.rule}] ${f.path}: ${f.actual} 处（基线无记录）`
          : `超基线 [${f.rule}] ${f.path}: ${f.actual} > 基线 ${f.baseline}（+${f.delta}）`;
      console.error(label);
      for (const m of f.matches) {
        if (f.rule === "cjk-halfwidth-punct") {
          console.error(`  ${f.path}:${m.line}:${m.col ?? 1}  cjk-halfwidth-punct  ${m.text}`);
        } else {
          console.error(`  ${f.path}:${m.line}  ${m.text}`);
        }
      }
    }
    console.error(
      `UI 守卫：${result.addedViolations} 处新增违规（见上），请改用公共原语或设计变量；确属收紧后的降低，运行 --write-baseline`,
    );
    process.exit(1);
  }

  console.log(
    `UI 守卫通过（扫描 ${existingFiles.size} 个文件，基线 ${baseline.size} 项，当前违规 ${result.totalViolations} 处，${RULE_IDS.map((r) => `${r}=${result.byRule[r] ?? 0}`).join(", ")}）`,
  );
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  runCli();
}
