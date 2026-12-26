import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { normalizeUiLang, toast } from "@shared/design-system";
import {
  computeMaxBoxExpansion,
  estimateFontWeight,
  getParagraphAngleRad,
  groupAdjacentEraseBlocks,
  groupSiblingLabelIndices,
  inferParagraphAlignment,
  median,
  sampleParagraphColors,
  smoothColumnWeights,
  type OverlayLineGeom,
  type PixelBuffer,
  type SampledColors,
} from "../image-overlay-color";
import {
  inpaintPatchesToBuffer,
  type InpaintPatch,
} from "../image-overlay-inpaint";
import {
  computeEffectiveOverlayScale,
  computeOverlayMinFontPx,
} from "../translate-input";

export interface ImageOverlay {
  box: [number, number, number, number];
  lines?: OverlayLineGeom[];
  text: string;
  sourceLines: number;
}

export type ImageView = "original" | "translated";

const MAX_INPAINT_SIDE = 2048;
const CLICK_MOVE_THRESHOLD_PX = 6;
const COPY_BADGE_DURATION_MS = 1400;
const LINE_HEIGHT_RATIO = 1.25;
const SOURCE_FONT_SCALE = 0.8;
const MIN_FONT_RATIO = 0.7;
const MIN_FONT_PX = 10;

interface OrientedRect {
  cx: number; // % of image width
  cy: number; // % of image height
  w: number; // px relative to container width (stored as % of image width for CSS?) -> use % via aspect-safe px
  h: number;
  cxPx: number;
  cyPx: number;
  wPx: number;
  hPx: number;
  angle: number;
}

function lineToPixelQuad(
  line: OverlayLineGeom,
  w: number,
  h: number,
): [[number, number], [number, number], [number, number], [number, number]] {
  if (line.quad && line.quad.length === 4) {
    return [
      [line.quad[0][0] * w, line.quad[0][1] * h],
      [line.quad[1][0] * w, line.quad[1][1] * h],
      [line.quad[2][0] * w, line.quad[2][1] * h],
      [line.quad[3][0] * w, line.quad[3][1] * h],
    ];
  }
  return [
    [line.box[0] * w, line.box[1] * h],
    [line.box[2] * w, line.box[1] * h],
    [line.box[2] * w, line.box[3] * h],
    [line.box[0] * w, line.box[3] * h],
  ];
}

function computeOrientedRect(
  quads: [[number, number], [number, number], [number, number], [number, number]][],
  angle: number,
  stageW: number,
  stageH: number,
): OrientedRect {
  const cos = Math.cos(-angle);
  const sin = Math.sin(-angle);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const q of quads) {
    for (const [x, y] of q) {
      const u = x * cos - y * sin;
      const v = x * sin + y * cos;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
  }
  const midU = (minU + maxU) * 0.5;
  const midV = (minV + maxV) * 0.5;
  const rcos = Math.cos(angle);
  const rsin = Math.sin(angle);
  const cxPx = midU * rcos - midV * rsin;
  const cyPx = midU * rsin + midV * rcos;
  const wPx = Math.max(1, maxU - minU);
  const hPx = Math.max(1, maxV - minV);
  return {
    cx: (cxPx / Math.max(1, stageW)) * 100,
    cy: (cyPx / Math.max(1, stageH)) * 100,
    w: (wPx / Math.max(1, stageW)) * 100,
    h: (hPx / Math.max(1, stageH)) * 100,
    cxPx,
    cyPx,
    wPx,
    hPx,
    angle,
  };
}

function estimateLineHeightPx(
  line: OverlayLineGeom,
  stageW: number,
  stageH: number,
): number {
  if (line.quad && line.quad.length === 4) {
    const q = line.quad;
    const leftEdge = Math.hypot(
      (q[3][0] - q[0][0]) * stageW,
      (q[3][1] - q[0][1]) * stageH,
    );
    const rightEdge = Math.hypot(
      (q[2][0] - q[1][0]) * stageW,
      (q[2][1] - q[1][1]) * stageH,
    );
    return Math.max(1, (leftEdge + rightEdge) * 0.5);
  }
  return Math.max(1, (line.box[3] - line.box[1]) * stageH);
}

function useImagePixelBuffer(src: string | undefined): {
  buffer: PixelBuffer | null;
  naturalWidth: number;
  naturalHeight: number;
} {
  const [loaded, setLoaded] = useState<{
    buffer: PixelBuffer | null;
    naturalWidth: number;
    naturalHeight: number;
  }>({ buffer: null, naturalWidth: 0, naturalHeight: 0 });

  useEffect(() => {
    if (!src || typeof Image === "undefined" || typeof document === "undefined") {
      setLoaded({ buffer: null, naturalWidth: 0, naturalHeight: 0 });
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => {
      if (cancelled) return;
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      if (nw <= 0 || nh <= 0) {
        setLoaded({ buffer: null, naturalWidth: 0, naturalHeight: 0 });
        return;
      }
      const scale = Math.min(1, MAX_INPAINT_SIDE / Math.max(nw, nh));
      const cw = Math.max(1, Math.round(nw * scale));
      const ch = Math.max(1, Math.round(nh * scale));
      try {
        const canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          setLoaded({ buffer: null, naturalWidth: nw, naturalHeight: nh });
          return;
        }
        ctx.drawImage(img, 0, 0, cw, ch);
        const data = ctx.getImageData(0, 0, cw, ch).data;
        if (!cancelled) {
          setLoaded({
            buffer: { data, width: cw, height: ch },
            naturalWidth: nw,
            naturalHeight: nh,
          });
        }
      } catch {
        if (!cancelled) setLoaded({ buffer: null, naturalWidth: nw, naturalHeight: nh });
      }
    };
    img.onerror = () => {
      if (!cancelled) setLoaded({ buffer: null, naturalWidth: 0, naturalHeight: 0 });
    };
    img.src = src;
    return () => {
      cancelled = true;
    };
  }, [src]);

  return loaded;
}

function buildInpaintPatches(
  overlays: ImageOverlay[],
  width: number,
  height: number,
): InpaintPatch[] {
  const patches: InpaintPatch[] = [];
  for (const ov of overlays) {
    const lines = ov.lines && ov.lines.length > 0 ? ov.lines : [{ box: ov.box }];
    const blocks = groupAdjacentEraseBlocks(lines, width, height);
    for (const blk of blocks) {
      patches.push({
        box: blk.box,
        quad: blk.quad,
        angle: blk.angle,
      });
    }
  }
  return patches;
}

function wrapTextLinesForCanvas(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
): string[] {
  const paragraphs = text.split(/\r\n?|\n/);
  const lines: string[] = [];
  const safeMaxW = Math.max(1, maxWidth);
  for (const para of paragraphs) {
    if (!para) {
      lines.push("");
      continue;
    }
    let current = "";
    const chars = Array.from(para);
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const next = current + ch;
      if (current && ctx.measureText(next).width > safeMaxW) {
        // Prefer breaking at last whitespace inside ASCII words when possible.
        const wsIdx = current.lastIndexOf(" ");
        if (wsIdx > 0 && !/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch)) {
          lines.push(current.slice(0, wsIdx));
          const rest = current.slice(wsIdx + 1) + ch;
          current = rest.trimStart();
        } else {
          lines.push(current);
          current = ch === " " ? "" : ch;
        }
      } else {
        current = next;
      }
    }
    lines.push(current);
  }
  return lines;
}

function truncateLineToWidth(
  ctx: CanvasRenderingContext2D,
  line: string,
  maxWidth: number,
): string {
  if (ctx.measureText(line).width <= maxWidth) return line;
  const ellipsis = "…";
  const chars = Array.from(line);
  let out = "";
  for (const ch of chars) {
    if (ctx.measureText(out + ch + ellipsis).width > maxWidth) break;
    out += ch;
  }
  return out + ellipsis;
}

export async function renderTranslatedImageToCanvas(
  src: string,
  overlays: ImageOverlay[],
): Promise<HTMLCanvasElement> {
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.decoding = "async";
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("image_load_failed"));
    img.src = src;
  });

  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (w <= 0 || h <= 0) throw new Error("image_load_failed");

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas_unavailable");
  ctx.drawImage(img, 0, 0, w, h);

  if (overlays.length === 0) return canvas;

  const sampleScale = Math.min(1, MAX_INPAINT_SIDE / Math.max(w, h));
  const sw = Math.max(1, Math.round(w * sampleScale));
  const sh = Math.max(1, Math.round(h * sampleScale));
  let pixelBuffer: PixelBuffer | null = null;
  try {
    const sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = sw;
    sampleCanvas.height = sh;
    const sctx = sampleCanvas.getContext("2d", { willReadFrequently: true });
    if (sctx) {
      sctx.drawImage(img, 0, 0, sw, sh);
      pixelBuffer = { data: sctx.getImageData(0, 0, sw, sh).data, width: sw, height: sh };
    }
  } catch {
    pixelBuffer = null;
  }

  if (pixelBuffer) {
    const patches = buildInpaintPatches(overlays, pixelBuffer.width, pixelBuffer.height);
    if (patches.length > 0) {
      const rgba = inpaintPatchesToBuffer(pixelBuffer, patches, {
        pad: 2,
        sampleDistances: [1, 2, 3],
        denoiseRadius: 2,
        featherPx: 2,
      });
      const patchCanvas = document.createElement("canvas");
      patchCanvas.width = pixelBuffer.width;
      patchCanvas.height = pixelBuffer.height;
      const pctx = patchCanvas.getContext("2d");
      if (pctx) {
        pctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), pixelBuffer.width, pixelBuffer.height), 0, 0);
        ctx.drawImage(patchCanvas, 0, 0, w, h);
      }
    }
  }

  const fontFamily =
    (typeof window !== "undefined"
      ? window.getComputedStyle(document.body).fontFamily
      : "") || '"Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
  const padX = Math.max(1, Math.round(3));
  const padY = Math.max(1, Math.round(2));

  const items = overlays.map((ov, index) => {
    const effectiveLines: OverlayLineGeom[] =
      ov.lines && ov.lines.length > 0 ? ov.lines : [{ box: ov.box }];
    const sampled = pixelBuffer
      ? sampleParagraphColors(pixelBuffer, effectiveLines, ov.box)
      : { paragraph: defaultSampledColors(), perLine: effectiveLines.map(() => defaultSampledColors()) };
    const angle = getParagraphAngleRad(effectiveLines, w, h);
    const align = inferParagraphAlignment(
      effectiveLines,
      w,
      h,
      pixelBuffer,
      sampled.paragraph.background,
    );
    const oriented =
      angle === 0
        ? null
        : computeOrientedRect(
            effectiveLines.map((ln) => lineToPixelQuad(ln, w, h)),
            angle,
            w,
            h,
          );
    const origW = oriented ? oriented.wPx : (ov.box[2] - ov.box[0]) * w;
    const origH = oriented ? oriented.hPx : (ov.box[3] - ov.box[1]) * h;
    const lineHeights = effectiveLines.map((ln) => estimateLineHeightPx(ln, w, h));
    const medLineH = median(lineHeights) || origH / Math.max(1, ov.sourceLines);
    const estimatedSource = medLineH * SOURCE_FONT_SCALE;
    const minFont = computeOverlayMinFontPx(estimatedSource, w, w, 1, MIN_FONT_RATIO, MIN_FONT_PX);
    const startFont = Math.max(minFont, estimatedSource);
    const weight: 400 | 600 | 700 = pixelBuffer
      ? estimateFontWeight(
          pixelBuffer,
          effectiveLines[0],
          sampled.paragraph.background,
          sampled.paragraph.text,
        ).weight
      : 400;
    const singleLine = effectiveLines.length <= 1;
    const hPx = singleLine
      ? estimateLineHeightPx(effectiveLines[0], w, h)
      : (ov.box[3] - ov.box[1]) * h;
    return {
      index,
      box: ov.box,
      ov,
      siblingBoxes: overlays.filter((_, i) => i !== index).map((o) => o.box),
      sampled,
      angle,
      align,
      oriented,
      origW,
      origH,
      minFont,
      startFont,
      weight,
      singleLine,
      lineCount: effectiveLines.length,
      lineHeightPx: hPx,
      leftXPx: ov.box[0] * w,
      centerXPx: ((ov.box[0] + ov.box[2]) * 0.5) * w,
      centerYPx: ((ov.box[1] + ov.box[3]) * 0.5) * h,
    };
  });

  // Column weight smoothing matching ImageOverlayLayer.
  const singleItems = items.filter((it) => it.singleLine);
  const smoothedWeights =
    singleItems.length >= 2 ? smoothColumnWeights(singleItems) : {};

  // Natural fit font size for single-line sibling row unification.
  const naturalFit = new Map<number, number>();
  const setCanvasFont = (fontPx: number, weight: 400 | 600 | 700) => {
    ctx.font = `${weight} ${fontPx}px ${fontFamily}`;
  };
  for (const it of items) {
    if (!it.singleLine) continue;
    const appliedWeight = smoothedWeights[it.index] ?? it.weight;
    const measureW =
      it.align === "center" || it.angle !== 0
        ? it.origW
        : (() => {
            const exp = computeMaxBoxExpansion(it.ov.box, it.siblingBoxes);
            const maxRightW = (exp.maxX1 - it.ov.box[0]) * w;
            return Math.max(it.origW, Math.min(maxRightW, it.origW * 1.5));
          })();
    const fitsSingle = (fontPx: number) => {
      setCanvasFont(fontPx, appliedWeight);
      return ctx.measureText(it.ov.text).width <= Math.max(1, measureW - padX * 2) + 1;
    };
    if (fitsSingle(it.startFont)) {
      naturalFit.set(it.index, it.startFont);
    } else if (fitsSingle(it.minFont)) {
      let lo = it.minFont;
      let hi = it.startFont;
      for (let i = 0; i < 10 && hi - lo > 0.2; i++) {
        const mid = (lo + hi) * 0.5;
        if (fitsSingle(mid)) lo = mid;
        else hi = mid;
      }
      naturalFit.set(it.index, lo);
    } else {
      naturalFit.set(it.index, it.minFont);
    }
  }

  const groupOverrides = new Map<number, { fontSize: number; centerYPx: number }>();
  if (items.length >= 2) {
    const rowGroups = groupSiblingLabelIndices(items).filter((g) => g.length >= 2);
    const byIdx = new Map(items.map((it) => [it.index, it]));
    for (const grp of rowGroups) {
      const groupMin = Math.max(...grp.map((i) => byIdx.get(i)!.minFont));
      const unifiedSize = Math.max(groupMin, Math.min(...grp.map((i) => naturalFit.get(i) ?? byIdx.get(i)!.minFont)));
      const baselineY = median(grp.map((i) => byIdx.get(i)!.centerYPx));
      for (const i of grp) {
        groupOverrides.set(i, { fontSize: unifiedSize, centerYPx: baselineY });
      }
    }
  }

  for (const it of items) {
    const appliedWeight = smoothedWeights[it.index] ?? it.weight;
    const grp = groupOverrides.get(it.index);
    const fitsIn = (widthPx: number, heightPx: number, fontPx: number, nowrap = false) => {
      setCanvasFont(fontPx, appliedWeight);
      const availW = Math.max(1, widthPx - padX * 2);
      const availH = Math.max(1, heightPx - (nowrap ? 0 : padY * 2));
      if (nowrap) {
        return ctx.measureText(it.ov.text).width <= availW + 1 && fontPx * 1.1 <= availH + 1;
      }
      const wrapped = wrapTextLinesForCanvas(ctx, it.ov.text, availW);
      return wrapped.length * fontPx * LINE_HEIGHT_RATIO <= availH + 1;
    };

    let finalW = it.origW;
    let finalH = it.origH;
    let finalFont = it.startFont;
    let renderNowrap = false;
    let didTruncate = false;

    if (it.singleLine && grp) {
      finalFont = Math.max(it.minFont, grp.fontSize);
      renderNowrap = true;
      if (!fitsIn(it.origW, it.origH, finalFont, true) && it.angle === 0) {
        const expRight = computeMaxBoxExpansion(it.ov.box, it.siblingBoxes);
        const maxRightW = (expRight.maxX1 - it.ov.box[0]) * w;
        if (maxRightW > it.origW + 1 && fitsIn(maxRightW, it.origH, finalFont, true)) {
          let lo = it.origW;
          let hi = maxRightW;
          for (let i = 0; i < 8 && hi - lo > 2; i++) {
            const mid = (lo + hi) * 0.5;
            if (fitsIn(mid, it.origH, finalFont, true)) hi = mid;
            else lo = mid;
          }
          finalW = hi;
        } else {
          finalW = Math.max(it.origW, maxRightW);
          didTruncate = !fitsIn(finalW, it.origH, finalFont, true);
        }
      } else if (it.angle !== 0) {
        didTruncate = !fitsIn(it.origW, it.origH, finalFont, true);
      }
    } else if (it.singleLine && fitsIn(it.origW, it.origH, it.startFont, true)) {
      finalFont = it.startFont;
      renderNowrap = true;
    } else if (it.singleLine && fitsIn(it.origW, it.origH, it.minFont, true)) {
      finalFont = naturalFit.get(it.index) ?? it.minFont;
      renderNowrap = true;
    } else if (fitsIn(it.origW, it.origH, it.startFont)) {
      finalFont = it.startFont;
    } else if (fitsIn(it.origW, it.origH, it.minFont)) {
      let lo = it.minFont;
      let hi = it.startFont;
      for (let i = 0; i < 10 && hi - lo > 0.2; i++) {
        const mid = (lo + hi) * 0.5;
        if (fitsIn(it.origW, it.origH, mid)) lo = mid;
        else hi = mid;
      }
      finalFont = lo;
    } else {
      finalFont = it.minFont;
      if (it.angle === 0) {
        const expRight = computeMaxBoxExpansion(it.ov.box, it.siblingBoxes);
        const maxRightW = (expRight.maxX1 - it.ov.box[0]) * w;
        const maxBottomFor = (widthPx: number) => {
          const expanded: [number, number, number, number] = [
            it.ov.box[0],
            it.ov.box[1],
            Math.min(1, it.ov.box[0] + widthPx / w),
            it.ov.box[3],
          ];
          return (computeMaxBoxExpansion(expanded, it.siblingBoxes).maxY1 - it.ov.box[1]) * h;
        };
        const origMaxBottomH = maxBottomFor(it.origW);
        const rightMaxBottomH = maxBottomFor(maxRightW);
        const candidates = it.singleLine
          ? [
              { w: maxRightW, h: it.origH },
              { w: it.origW, h: origMaxBottomH },
              { w: maxRightW, h: rightMaxBottomH },
            ]
          : [
              { w: it.origW, h: origMaxBottomH },
              { w: maxRightW, h: it.origH },
              { w: maxRightW, h: rightMaxBottomH },
            ];
        let found = false;
        for (const cand of candidates) {
          if (cand.w <= it.origW + 1 && cand.h <= it.origH + 1) continue;
          const tryNowrap = it.singleLine && cand.h <= it.origH + 1;
          if (fitsIn(cand.w, cand.h, it.minFont, tryNowrap)) {
            finalW = cand.w;
            finalH = cand.h;
            renderNowrap = tryNowrap;
            found = true;
            break;
          }
        }
        if (!found) {
          finalW = Math.max(it.origW, it.singleLine ? maxRightW : it.origW);
          finalH = Math.max(it.origH, maxBottomFor(finalW));
          didTruncate = !fitsIn(finalW, finalH, it.minFont);
        }
      } else {
        didTruncate = true;
      }
    }

    const centeredSingleLine = it.singleLine && (renderNowrap || finalH <= it.origH + 4);
    const lh = centeredSingleLine ? finalFont * 1.1 : finalFont * LINE_HEIGHT_RATIO;
    setCanvasFont(finalFont, appliedWeight);
    ctx.fillStyle = it.sampled.paragraph.textCss;
    ctx.textBaseline = centeredSingleLine ? "middle" : "top";
    ctx.textAlign = it.align === "center" ? "center" : it.align === "right" ? "right" : "left";

    const availW = Math.max(1, finalW - padX * 2);
    const availH = Math.max(1, finalH - (centeredSingleLine ? 0 : padY * 2));
    let linesToDraw = renderNowrap
      ? [it.ov.text]
      : wrapTextLinesForCanvas(ctx, it.ov.text, availW);
    if (didTruncate) {
      const maxLines = renderNowrap ? 1 : Math.max(1, Math.floor(availH / lh));
      if (linesToDraw.length > maxLines) {
        linesToDraw = linesToDraw.slice(0, maxLines);
        linesToDraw[maxLines - 1] = truncateLineToWidth(ctx, linesToDraw[maxLines - 1], availW);
      } else if (renderNowrap) {
        linesToDraw = [truncateLineToWidth(ctx, linesToDraw[0] || "", availW)];
      }
    }

    ctx.save();
    let originX = it.ov.box[0] * w;
    let originY =
      it.angle === 0 && centeredSingleLine && grp
        ? grp.centerYPx - finalH * 0.5
        : it.ov.box[1] * h;
    if (it.oriented) {
      ctx.translate(it.oriented.cxPx, it.oriented.cyPx);
      ctx.rotate(it.oriented.angle);
      originX = -finalW * 0.5;
      originY = -finalH * 0.5;
    } else {
      ctx.translate(originX, originY);
      originX = 0;
      originY = 0;
    }
    const anchorX =
      it.align === "center"
        ? originX + finalW * 0.5
        : it.align === "right"
          ? originX + finalW - padX
          : originX + padX;
    if (centeredSingleLine && linesToDraw.length === 1) {
      ctx.fillText(linesToDraw[0], anchorX, originY + finalH * 0.5);
    } else {
      linesToDraw.forEach((ln, idx) => {
        ctx.fillText(ln, anchorX, originY + padY + idx * lh);
      });
    }
    ctx.restore();
  }

  return canvas;
}

export async function exportTranslatedImagePng(
  src: string,
  overlays: ImageOverlay[],
  filename = `mistral-translated-${Date.now()}.png`,
): Promise<void> {
  const canvas = await renderTranslatedImageToCanvas(src, overlays);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), "image/png"),
  );
  if (!blob) throw new Error("image_export_failed");
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function useHoldAltPeek(enabled: boolean): boolean {
  const [peeking, setPeeking] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setPeeking(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Alt" && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        setPeeking(true);
      } else if (event.altKey) {
        // Cancel peek when Alt is combined with another key (e.g. shortcut combo).
        setPeeking(false);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Alt") {
        setPeeking(false);
      }
    };
    const reset = () => setPeeking(false);

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, [enabled]);

  return peeking;
}

function defaultSampledColors(): SampledColors {
  return {
    background: { r: 255, g: 255, b: 255 },
    backgroundCss: "rgb(255, 255, 255)",
    text: { r: 17, g: 17, b: 17 },
    textCss: "rgb(17, 17, 17)",
    complex: false,
    variance: 0,
    contrastRatio: 18.88,
  };
}

interface OverlaySegmentProps extends ImageOverlay {
  index: number;
  siblingBoxes: [number, number, number, number][];
  pixelBuffer: PixelBuffer | null;
  naturalWidth?: number;
  stageSize: { width: number; height: number };
  referenceScale: number;
  groupFontSize?: number;
  groupCenterYPx?: number;
  columnFontWeight?: 400 | 600 | 700;
  onReportMetrics?: (
    index: number,
    metrics: { fitFont: number; minFont: number; weight: 400 | 600 | 700; singleLine: boolean },
  ) => void;
  onPointerDownSegment?: (index: number, event: PointerEvent) => void;
}

export function ImageTranslation({
  box,
  lines,
  text,
  sourceLines,
  index,
  siblingBoxes,
  pixelBuffer,
  naturalWidth,
  stageSize,
  referenceScale = 1,
  groupFontSize,
  groupCenterYPx,
  columnFontWeight,
  onReportMetrics,
  onPointerDownSegment,
}: OverlaySegmentProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);

  const effectiveLines: OverlayLineGeom[] = useMemo(
    () => (lines && lines.length > 0 ? lines : [{ box }]),
    [lines, box],
  );

  const sampled = useMemo(() => {
    if (!pixelBuffer) {
      const def = defaultSampledColors();
      return { paragraph: def, perLine: effectiveLines.map(() => def) };
    }
    return sampleParagraphColors(pixelBuffer, effectiveLines, box);
  }, [pixelBuffer, effectiveLines, box]);

  const stageW = stageSize.width || pixelBuffer?.width || 1000;
  const stageH = stageSize.height || pixelBuffer?.height || 600;
  const effectiveScale = computeEffectiveOverlayScale(
    stageW,
    naturalWidth || pixelBuffer?.width,
    referenceScale,
  );
  const padX = Math.max(1, Math.round(3 * effectiveScale));
  const padY = Math.max(1, Math.round(2 * effectiveScale));

  const paraAngle = useMemo(
    () => getParagraphAngleRad(effectiveLines, stageW, stageH),
    [effectiveLines, stageW, stageH],
  );

  const align = useMemo(
    () =>
      inferParagraphAlignment(
        effectiveLines,
        stageW,
        stageH,
        pixelBuffer,
        sampled.paragraph.background,
      ),
    [effectiveLines, stageW, stageH, pixelBuffer, sampled.paragraph.background],
  );

  const paraOriented = useMemo(() => {
    if (paraAngle === 0) return null;
    const quads = effectiveLines.map((ln) => lineToPixelQuad(ln, stageW, stageH));
    return computeOrientedRect(quads, paraAngle, stageW, stageH);
  }, [effectiveLines, paraAngle, stageW, stageH]);

  const singleLine = effectiveLines.length <= 1;

  const estimatedWeight = useMemo<400 | 600 | 700>(() => {
    if (!pixelBuffer) return 400;
    return estimateFontWeight(
      pixelBuffer,
      effectiveLines[0],
      sampled.paragraph.background,
      sampled.paragraph.text,
    ).weight;
  }, [pixelBuffer, effectiveLines, sampled.paragraph.background, sampled.paragraph.text]);

  const appliedFontWeight = columnFontWeight ?? estimatedWeight;

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const label = labelRef.current;
    if (!frame || !label || stageSize.width <= 0 || stageSize.height <= 0) {
      return;
    }

    const w = stageSize.width;
    const h = stageSize.height;
    const origW = paraOriented ? paraOriented.wPx : (box[2] - box[0]) * w;
    const origH = paraOriented ? paraOriented.hPx : (box[3] - box[1]) * h;

    const lineHeights = effectiveLines.map((ln) => estimateLineHeightPx(ln, w, h));
    const medLineH = median(lineHeights) || origH / Math.max(1, sourceLines);
    const estimatedSource = medLineH * SOURCE_FONT_SCALE;
    const minFont = computeOverlayMinFontPx(
      estimatedSource,
      w,
      naturalWidth || pixelBuffer?.width,
      referenceScale,
      MIN_FONT_RATIO,
      MIN_FONT_PX,
    );
    const startFont = Math.max(minFont, estimatedSource);

    label.style.fontWeight = String(appliedFontWeight);

    const applySize = (widthPx: number, heightPx: number, fontPx: number, nowrap = false) => {
      frame.style.width = `${widthPx}px`;
      frame.style.height = `${heightPx}px`;
      label.style.fontSize = `${fontPx}px`;
      label.style.display = "block";
      label.style.whiteSpace = nowrap ? "nowrap" : "pre-wrap";
      label.style.webkitLineClamp = "";
      label.style.webkitBoxOrient = "";
      label.style.overflow = "visible";
      label.style.textOverflow = "clip";
    };

    const fitsIn = (widthPx: number, heightPx: number, fontPx: number, nowrap = false) => {
      applySize(widthPx, heightPx, fontPx, nowrap);
      const vPad = nowrap ? 0 : padY * 2;
      const availW = Math.max(1, widthPx - padX * 2);
      const availH = Math.max(1, heightPx - vPad);
      return label.offsetHeight <= availH + 1 && label.scrollWidth <= availW + 1;
    };

    // Measure natural single-line fitting font size (for sibling group unification).
    // For left-aligned single-line cells (e.g. table cells where CJK/English expands slightly),
    // allow up to 1.5x original width within safe neighbor bounds so one narrow cell like "18 ms"
    // doesn't shrink the entire row down to 10px.
    let naturalFitFont = startFont;
    if (singleLine) {
      const measureW =
        align === "center" || paraAngle !== 0
          ? origW
          : (() => {
              const exp = computeMaxBoxExpansion(box, siblingBoxes);
              const maxRightW = (exp.maxX1 - box[0]) * w;
              return Math.max(origW, Math.min(maxRightW, origW * 1.5));
            })();
      if (fitsIn(measureW, origH, startFont, true)) {
        naturalFitFont = startFont;
      } else if (fitsIn(measureW, origH, minFont, true)) {
        let lo = minFont;
        let hi = startFont;
        for (let i = 0; i < 10 && hi - lo > 0.2; i++) {
          const mid = (lo + hi) * 0.5;
          if (fitsIn(measureW, origH, mid, true)) lo = mid;
          else hi = mid;
        }
        naturalFitFont = lo;
      } else {
        naturalFitFont = minFont;
      }
      onReportMetrics?.(index, {
        fitFont: Number(naturalFitFont.toFixed(2)),
        minFont: Number(minFont.toFixed(2)),
        weight: estimatedWeight,
        singleLine: true,
      });
    }

    let finalW = origW;
    let finalH = origH;
    let finalFont = startFont;
    let didTruncate = false;
    let renderNowrap = false;

    if (singleLine && typeof groupFontSize === "number" && Number.isFinite(groupFontSize)) {
      const targetFont = Math.max(minFont, groupFontSize);
      finalFont = targetFont;
      if (fitsIn(origW, origH, targetFont, true)) {
        renderNowrap = true;
      } else if (paraAngle === 0) {
        // Expand horizontally within safe sibling bounds while keeping single-line vertical centering.
        const expRight = computeMaxBoxExpansion(box, siblingBoxes);
        const maxRightW = (expRight.maxX1 - box[0]) * w;
        if (maxRightW > origW + 1 && fitsIn(maxRightW, origH, targetFont, true)) {
          let lo = origW;
          let hi = maxRightW;
          for (let i = 0; i < 8 && hi - lo > 2; i++) {
            const mid = (lo + hi) * 0.5;
            if (fitsIn(mid, origH, targetFont, true)) hi = mid;
            else lo = mid;
          }
          finalW = hi;
          renderNowrap = true;
        } else {
          finalW = maxRightW > origW + 1 ? maxRightW : origW;
          didTruncate = !fitsIn(finalW, origH, targetFont, true);
          renderNowrap = true;
        }
      } else {
        renderNowrap = true;
        didTruncate = true;
      }
    } else if (singleLine && fitsIn(origW, origH, startFont, true)) {
      finalFont = startFont;
      renderNowrap = true;
    } else if (singleLine && fitsIn(origW, origH, minFont, true)) {
      finalFont = naturalFitFont;
      renderNowrap = true;
    } else if (fitsIn(origW, origH, startFont)) {
      finalFont = startFont;
    } else if (fitsIn(origW, origH, minFont)) {
      let lo = minFont;
      let hi = startFont;
      for (let i = 0; i < 10 && hi - lo > 0.2; i++) {
        const mid = (lo + hi) * 0.5;
        if (fitsIn(origW, origH, mid)) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      finalFont = lo;
    } else {
      finalFont = minFont;
      if (paraAngle === 0) {
        const expRight = computeMaxBoxExpansion(box, siblingBoxes);
        const maxRightW = (expRight.maxX1 - box[0]) * w;

        const maxBottomFor = (widthPx: number) => {
          const widthNorm = widthPx / w;
          const expanded: [number, number, number, number] = [
            box[0],
            box[1],
            Math.min(1, box[0] + widthNorm),
            box[3],
          ];
          const exp = computeMaxBoxExpansion(expanded, siblingBoxes);
          return (exp.maxY1 - box[1]) * h;
        };

        const origMaxBottomH = maxBottomFor(origW);
        const rightMaxBottomH = maxBottomFor(maxRightW);

        type Candidate = { w: number; h: number };
        const candidates: Candidate[] = singleLine
          ? [
              { w: maxRightW, h: origH },
              { w: origW, h: origMaxBottomH },
              { w: maxRightW, h: rightMaxBottomH },
            ]
          : [
              { w: origW, h: origMaxBottomH },
              { w: maxRightW, h: origH },
              { w: maxRightW, h: rightMaxBottomH },
            ];

        let found = false;
        for (const cand of candidates) {
          if (cand.w <= origW + 1 && cand.h <= origH + 1) continue;
          const tryNowrap = singleLine && cand.h <= origH + 1;
          if (fitsIn(cand.w, cand.h, minFont, tryNowrap)) {
            let bestW = cand.w;
            let bestH = cand.h;
            if (cand.w > origW + 1 && cand.h <= origH + 1) {
              let lo = origW;
              let hi = cand.w;
              for (let i = 0; i < 8 && hi - lo > 2; i++) {
                const mid = (lo + hi) * 0.5;
                if (fitsIn(mid, origH, minFont, tryNowrap)) hi = mid;
                else lo = mid;
              }
              bestW = hi;
            } else if (cand.h > origH + 1 && cand.w <= origW + 1) {
              let lo = origH;
              let hi = cand.h;
              for (let i = 0; i < 8 && hi - lo > 2; i++) {
                const mid = (lo + hi) * 0.5;
                if (fitsIn(origW, mid, minFont)) hi = mid;
                else lo = mid;
              }
              bestH = hi;
            }
            finalW = bestW;
            finalH = bestH;
            renderNowrap = tryNowrap;
            found = true;
            break;
          }
        }

        if (!found) {
          finalW = Math.max(origW, Math.min(maxRightW, singleLine ? maxRightW : origW));
          finalH = Math.max(origH, maxBottomFor(finalW));
          if (!fitsIn(finalW, finalH, minFont) && maxRightW > finalW + 1) {
            finalW = maxRightW;
            finalH = Math.max(origH, rightMaxBottomH);
          }
          didTruncate = !fitsIn(finalW, finalH, minFont);
        }
      } else {
        didTruncate = true;
      }
    }

    const centeredSingleLine = singleLine && (renderNowrap || finalH <= origH + 4);
    frame.style.width = `${finalW}px`;
    frame.style.height = `${finalH}px`;
    if (
      paraAngle === 0 &&
      centeredSingleLine &&
      typeof groupCenterYPx === "number" &&
      Number.isFinite(groupCenterYPx)
    ) {
      frame.style.top = `${groupCenterYPx - finalH * 0.5}px`;
    } else if (paraAngle === 0) {
      frame.style.top = `${box[1] * 100}%`;
    }
    frame.style.padding = centeredSingleLine ? `0 ${padX}px` : `${padY}px ${padX}px`;
    frame.style.display = "flex";
    frame.style.alignItems = centeredSingleLine ? "center" : "flex-start";
    frame.style.justifyContent =
      align === "center" ? "center" : align === "right" ? "flex-end" : "flex-start";
    frame.dataset.overflowed =
      finalW > origW + 2 || finalH > origH + 2 ? "true" : "false";
    label.style.fontSize = `${finalFont}px`;
    label.style.fontWeight = String(appliedFontWeight);
    label.style.lineHeight = centeredSingleLine ? "1.1" : String(LINE_HEIGHT_RATIO);

    if (didTruncate) {
      const availH = Math.max(1, finalH - (centeredSingleLine ? 0 : padY * 2));
      const maxLines = renderNowrap
        ? 1
        : Math.max(1, Math.floor(availH / (finalFont * LINE_HEIGHT_RATIO)));
      if (maxLines <= 1) {
        label.style.display = "block";
        label.style.whiteSpace = "nowrap";
        label.style.overflow = "hidden";
        label.style.textOverflow = "ellipsis";
        label.style.webkitLineClamp = "";
        label.style.webkitBoxOrient = "";
      } else {
        label.style.display = "-webkit-box";
        label.style.whiteSpace = "pre-wrap";
        label.style.overflow = "hidden";
        label.style.textOverflow = "ellipsis";
        label.style.webkitBoxOrient = "vertical";
        label.style.webkitLineClamp = String(maxLines);
      }
    } else {
      label.style.display = "block";
      label.style.whiteSpace = renderNowrap ? "nowrap" : "pre-wrap";
      label.style.overflow = "visible";
      label.style.textOverflow = "clip";
      label.style.webkitLineClamp = "";
      label.style.webkitBoxOrient = "";
    }
    setTruncated(didTruncate);
  }, [
    text,
    box,
    effectiveLines,
    siblingBoxes,
    sourceLines,
    referenceScale,
    naturalWidth,
    pixelBuffer?.width,
    stageSize.width,
    stageSize.height,
    paraAngle,
    paraOriented,
    singleLine,
    padX,
    padY,
    align,
    index,
    estimatedWeight,
    appliedFontWeight,
    groupFontSize,
    groupCenterYPx,
    onReportMetrics,
  ]);

  return (
    <div
      ref={frameRef}
      class="mg-image-overlay-box"
      data-overlay-index={index}
      title={truncated ? text : undefined}
      style={
        paraOriented
          ? {
              left: `${paraOriented.cx}%`,
              top: `${paraOriented.cy}%`,
              width: `${paraOriented.w}%`,
              height: `${paraOriented.h}%`,
              transform: `translate(-50%, -50%) rotate(${paraOriented.angle}rad)`,
              color: sampled.paragraph.textCss,
              textAlign: align,
              "--mg-overlay-bg": sampled.paragraph.backgroundCss,
            }
          : {
              left: `${box[0] * 100}%`,
              top: `${box[1] * 100}%`,
              width: `${(box[2] - box[0]) * 100}%`,
              height: `${(box[3] - box[1]) * 100}%`,
              color: sampled.paragraph.textCss,
              textAlign: align,
              "--mg-overlay-bg": sampled.paragraph.backgroundCss,
            }
      }
      onPointerDown={(event) => onPointerDownSegment?.(index, event)}
    >
      <span ref={labelRef} class="mg-image-overlay-label">
        {text}
      </span>
    </div>
  );
}

function useInpaintOverlayUrl(
  pixelBuffer: PixelBuffer | null,
  overlays: ImageOverlay[],
  active: boolean,
): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const urlRef = useRef<string | null>(null);

  const patchInfo = useMemo(() => {
    if (!active || !pixelBuffer || overlays.length === 0) {
      return { patches: [] as InpaintPatch[], key: "" };
    }
    const patches = buildInpaintPatches(overlays, pixelBuffer.width, pixelBuffer.height);
    return { patches, key: JSON.stringify(patches) };
  }, [active, pixelBuffer, overlays]);

  useEffect(() => {
    const revokeCurrent = () => {
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    };

    if (!active || !pixelBuffer || patchInfo.patches.length === 0) {
      revokeCurrent();
      setUrl(null);
      return;
    }

    let cancelled = false;
    try {
      const w = pixelBuffer.width;
      const h = pixelBuffer.height;
      const rgba = inpaintPatchesToBuffer(pixelBuffer, patchInfo.patches, {
        pad: 2,
        sampleDistances: [1, 2, 3],
        denoiseRadius: 2,
        featherPx: 2,
      });
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.putImageData(
        new ImageData(new Uint8ClampedArray(rgba), w, h),
        0,
        0,
      );
      canvas.toBlob((blob) => {
        if (cancelled || !blob) return;
        const nextUrl = URL.createObjectURL(blob);
        revokeCurrent();
        urlRef.current = nextUrl;
        setUrl(nextUrl);
      }, "image/png");
    } catch {
      revokeCurrent();
      if (!cancelled) setUrl(null);
    }

    return () => {
      cancelled = true;
    };
  }, [active, pixelBuffer, patchInfo.key]);

  useEffect(
    () => () => {
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    },
    [],
  );

  return url;
}

export function ImageOverlayLayer({
  src,
  overlays,
  active,
  referenceScale = 1,
  naturalWidth,
  lang,
  onError,
}: {
  src: string;
  overlays: ImageOverlay[];
  active: boolean;
  referenceScale?: number;
  naturalWidth?: number;
  lang?: string | null;
  onError?: (message: string) => void;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [copiedState, setCopiedState] = useState<{
    index: number;
    leftPct: number;
    topPct: number;
    below: boolean;
  } | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDownRef = useRef<{
    index: number;
    pointerId: number;
    x: number;
    y: number;
  } | null>(null);

  const en = normalizeUiLang(lang) === "en";
  const { buffer: pixelBuffer, naturalWidth: loadedNaturalWidth } = useImagePixelBuffer(
    active ? src : undefined,
  );
  const resolvedNaturalWidth = naturalWidth || loadedNaturalWidth || pixelBuffer?.width || 0;
  const inpaintUrl = useInpaintOverlayUrl(pixelBuffer, overlays, active);
  const peeking = useHoldAltPeek(active && overlays.length > 0);

  // Row-group uniform font size + vertical center baseline; column-group majority-vote font weight.
  const metricsRef = useRef(
    new Map<number, { fitFont: number; minFont: number; weight: 400 | 600 | 700; singleLine: boolean }>(),
  );
  const [groupOverrides, setGroupOverrides] = useState<
    Record<number, { fontSize?: number; centerYPx?: number; fontWeight?: 400 | 600 | 700 }>
  >({});

  const labelItems = useMemo(() => {
    if (stageSize.width <= 0 || stageSize.height <= 0 || overlays.length === 0) {
      return [];
    }
    return overlays.map((ov, idx) => {
      const lns = ov.lines && ov.lines.length > 0 ? ov.lines : [{ box: ov.box }];
      const hPx =
        lns.length === 1
          ? estimateLineHeightPx(lns[0], stageSize.width, stageSize.height)
          : (ov.box[3] - ov.box[1]) * stageSize.height;
      const leftXPx = ov.box[0] * stageSize.width;
      const centerXPx = ((ov.box[0] + ov.box[2]) * 0.5) * stageSize.width;
      const centerYPx = ((ov.box[1] + ov.box[3]) * 0.5) * stageSize.height;
      return {
        index: idx,
        box: ov.box,
        lineCount: lns.length,
        lineHeightPx: hPx,
        leftXPx,
        centerXPx,
        centerYPx,
      };
    });
  }, [overlays, stageSize.width, stageSize.height]);

  const siblingGroups = useMemo(
    () =>
      labelItems.length >= 2
        ? groupSiblingLabelIndices(labelItems).filter((g) => g.length >= 2)
        : ([] as number[][]),
    [labelItems],
  );

  useEffect(() => {
    metricsRef.current.clear();
    setGroupOverrides({});
  }, [overlays, src]);

  const handleReportMetrics = useMemo(
    () =>
      (
        idx: number,
        metrics: { fitFont: number; minFont: number; weight: 400 | 600 | 700; singleLine: boolean },
      ) => {
        metricsRef.current.set(idx, metrics);
        if (labelItems.length === 0) return;

        const next: Record<
          number,
          { fontSize?: number; centerYPx?: number; fontWeight?: 400 | 600 | 700 }
        > = {};

        // 1. Row groups: unify font size AND vertical center baseline median (do NOT unify weight by row!).
        const byIndex = new Map(labelItems.map((it) => [it.index, it]));
        for (const group of siblingGroups) {
          const collected = group
            .map((i) => metricsRef.current.get(i))
            .filter((m): m is NonNullable<typeof m> => Boolean(m));
          if (collected.length < group.length) continue;
          const groupMin = Math.max(...collected.map((m) => m.minFont));
          const unifiedSize = Number(
            Math.max(groupMin, Math.min(...collected.map((m) => m.fitFont))).toFixed(2),
          );
          const baselineY = Number(
            median(group.map((i) => byIndex.get(i)!.centerYPx)).toFixed(2),
          );
          for (const i of group) {
            next[i] = { ...(next[i] || {}), fontSize: unifiedSize, centerYPx: baselineY };
          }
        }

        // 2. Column groups: smooth font weight by column majority vote once single-line metrics arrive.
        const singleItems = labelItems.filter((it) => it.lineCount <= 1);
        const allSinglesReady = singleItems.every((it) => metricsRef.current.has(it.index));
        if (allSinglesReady && singleItems.length >= 2) {
          const colInputs = singleItems.map((it) => ({
            ...it,
            weight: metricsRef.current.get(it.index)!.weight,
          }));
          const smoothed = smoothColumnWeights(colInputs);
          for (const it of singleItems) {
            next[it.index] = {
              ...(next[it.index] || {}),
              fontWeight: smoothed[it.index],
            };
          }
        }

        if (Object.keys(next).length === 0) return;
        setGroupOverrides((prev) => {
          const prevKeys = Object.keys(prev);
          const nextKeys = Object.keys(next);
          if (prevKeys.length === nextKeys.length) {
            let same = true;
            for (const k of nextKeys) {
              const p = prev[Number(k)];
              const n = next[Number(k)];
              if (
                !p ||
                Math.abs((p.fontSize ?? -1) - (n.fontSize ?? -1)) > 0.15 ||
                Math.abs((p.centerYPx ?? -1) - (n.centerYPx ?? -1)) > 0.25 ||
                p.fontWeight !== n.fontWeight
              ) {
                same = false;
                break;
              }
            }
            if (same) return prev;
          }
          return next;
        });
      },
    [labelItems, siblingGroups],
  );

  const hasOverlays = overlays.length > 0;
  useLayoutEffect(() => {
    const el = layerRef.current;
    if (!el) return;
    const measure = () => {
      setStageSize({ width: el.clientWidth, height: el.clientHeight });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active, hasOverlays]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const onPointerUp = (event: PointerEvent) => {
      const start = pointerDownRef.current;
      if (!start || start.pointerId !== event.pointerId) return;
      pointerDownRef.current = null;
      const dist = Math.hypot(event.clientX - start.x, event.clientY - start.y);
      if (dist >= CLICK_MOVE_THRESHOLD_PX) return;
      const target = overlays[start.index];
      if (!target?.text) return;
      void (async () => {
        try {
          await navigator.clipboard.writeText(target.text);
          const b = target.box;
          const topPct = b[1] * 100;
          const below = topPct < 10;
          setCopiedState({
            index: start.index,
            leftPct: Math.min(92, Math.max(8, ((b[0] + b[2]) * 0.5) * 100)),
            topPct: below ? Math.min(96, b[3] * 100) : Math.max(4, topPct),
            below,
          });
          if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
          copyTimerRef.current = setTimeout(() => {
            copyTimerRef.current = null;
            setCopiedState(null);
          }, COPY_BADGE_DURATION_MS);
        } catch {
          const msg = en ? "Copy failed." : "复制失败。";
          if (onError) onError(msg);
          else toast(msg, "error");
        }
      })();
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (pointerDownRef.current?.pointerId === event.pointerId) {
        pointerDownRef.current = null;
      }
    };
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    return () => {
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    };
  }, [overlays, en, onError]);

  const handleSegmentPointerDown = (index: number, event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary || peeking) return;
    // Do NOT stopPropagation so parent crop (TranslatePage) / pan (ImagePreviewPage) still work.
    pointerDownRef.current = {
      index,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
  };

  if (!active || overlays.length === 0) return null;

  return (
    <>
      <div
        ref={layerRef}
        class="mg-image-overlay-layer"
        data-peeking={peeking ? "true" : undefined}
        aria-hidden="true"
      >
        {inpaintUrl && (
          <img
            class="mg-image-inpaint-layer"
            src={inpaintUrl}
            alt=""
            draggable={false}
          />
        )}
        {overlays.map((overlay, index) => (
          <ImageTranslation
            key={index}
            {...overlay}
            index={index}
            siblingBoxes={overlays
              .filter((_, i) => i !== index)
              .map((o) => o.box)}
            pixelBuffer={pixelBuffer}
            naturalWidth={resolvedNaturalWidth}
            stageSize={stageSize}
            referenceScale={referenceScale}
            groupFontSize={groupOverrides[index]?.fontSize}
            groupCenterYPx={groupOverrides[index]?.centerYPx}
            columnFontWeight={groupOverrides[index]?.fontWeight}
            onReportMetrics={handleReportMetrics}
            onPointerDownSegment={handleSegmentPointerDown}
          />
        ))}
      </div>
      {copiedState && (
        <div
          class="mg-overlay-copied-badge"
          role="status"
          aria-live="polite"
          style={{
            left: `${copiedState.leftPct}%`,
            top: `${copiedState.topPct}%`,
            "--mg-overlay-reference-scale": referenceScale,
            transform: copiedState.below
              ? "translate(-50%, 6px)"
              : "translate(-50%, calc(-100% - 6px))",
          }}
        >
          {en ? "Copied" : "已复制"}
        </div>
      )}
    </>
  );
}
