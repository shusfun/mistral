import {
  BLACK,
  WHITE,
  clampByte,
  computeSpread,
  medianColor,
  readPixel,
  rgbDist,
  toRgbCss,
  toRgbaCss,
  type OverlayLineGeom,
  type PixelBuffer,
  type RGB,
} from "./image-overlay-color";
import {
  getLineAngleRad,
  lineToPixelQuad,
  median,
  signedArea,
  type BoxExpansion,
} from "./image-overlay-geometry";

export interface EraseGradientResult {
  backgroundCss: string;
  isGradient: boolean;
  startColor: RGB;
  endColor: RGB;
  midColor: RGB;
  complex: boolean;
  direction?: "horizontal" | "vertical";
}

export interface EraseBlock {
  box: [number, number, number, number];
  quad?: [[number, number], [number, number], [number, number], [number, number]];
  angle: number;
  sourceIndices: number[];
}

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlayFillRect extends PixelRect {
  index: number;
  angle: number;
  fillColor: string;
  kind: "solid" | "gradient";
  backgroundCss: string;
  startColor?: RGB;
  endColor?: RGB;
  midColor?: RGB;
  gradientDirection?: "horizontal" | "vertical";
}

/**
 * Always return an opaque CSS color so original text behind a translated block cannot bleed through,
 * even on complex backgrounds where sampling variance is high.
 */
export function resolveOpaqueOverlayBg(background: RGB): string {
  return toRgbCss(background);
}

/**
 * Union of the original OCR box and the final expanded draw box in pixel space.
 */
export function computeFinalDrawBox(
  origBox: PixelRect,
  expandedBox?: Partial<PixelRect> | null,
): PixelRect {
  const ox0 = Number.isFinite(origBox.x) ? origBox.x : 0;
  const oy0 = Number.isFinite(origBox.y) ? origBox.y : 0;
  const ox1 = ox0 + Math.max(0, Number.isFinite(origBox.width) ? origBox.width : 0);
  const oy1 = oy0 + Math.max(0, Number.isFinite(origBox.height) ? origBox.height : 0);
  if (!expandedBox) {
    return { x: ox0, y: oy0, width: ox1 - ox0, height: oy1 - oy0 };
  }
  const ex0 = Number.isFinite(expandedBox.x) ? (expandedBox.x as number) : ox0;
  const ey0 = Number.isFinite(expandedBox.y) ? (expandedBox.y as number) : oy0;
  const ex1 = ex0 + Math.max(0, Number.isFinite(expandedBox.width) ? (expandedBox.width as number) : ox1 - ox0);
  const ey1 = ey0 + Math.max(0, Number.isFinite(expandedBox.height) ? (expandedBox.height as number) : oy1 - oy0);
  const x0 = Math.min(ox0, ex0);
  const y0 = Math.min(oy0, ey0);
  const x1 = Math.max(ox1, ex1);
  const y1 = Math.max(oy1, ey1);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * Return the final overlay frame rectangle shrunk back to fillRect after font-size search,
 * preventing leftover blank expansion from candidate boxes.
 */
export function finalizeOverlayFrame(input: {
  candidate: PixelRect;
  fillRect: PixelRect;
  originalErased?: boolean;
}): PixelRect {
  const { fillRect } = input;
  return {
    x: Number.isFinite(fillRect.x) ? fillRect.x : 0,
    y: Number.isFinite(fillRect.y) ? fillRect.y : 0,
    width: Math.max(0, Number.isFinite(fillRect.width) ? fillRect.width : 0),
    height: Math.max(0, Number.isFinite(fillRect.height) ? fillRect.height : 0),
  };
}

/**
 * Compute the final pixel draw rect covering origNormBox unioned with computeMaxBoxExpansion bounds.
 */
export function computeFinalDrawBoxFromExpansion(
  origNormBox: [number, number, number, number],
  expansion: BoxExpansion,
  stageW: number,
  stageH: number,
): PixelRect {
  const w = Math.max(0, stageW);
  const h = Math.max(0, stageH);
  const origRect: PixelRect = {
    x: origNormBox[0] * w,
    y: origNormBox[1] * h,
    width: Math.max(0, (origNormBox[2] - origNormBox[0]) * w),
    height: Math.max(0, (origNormBox[3] - origNormBox[1]) * h),
  };
  const expRect: PixelRect = {
    x: origNormBox[0] * w,
    y: origNormBox[1] * h,
    width: Math.max(0, (Math.max(origNormBox[2], expansion.maxX1) - origNormBox[0]) * w),
    height: Math.max(0, (Math.max(origNormBox[3], expansion.maxY1) - origNormBox[1]) * h),
  };
  return computeFinalDrawBox(origRect, expRect);
}

/**
 * Build opaque background fill rectangles covering each overlay's actual drawn text bounds
 * (when originalErased is true) or unioned with its original OCR box (when false/omitted).
 * Supports solid and linear-gradient fills from sampleEraseGradient.
 */
export function buildOverlayFillRects(
  entries: Array<{
    index: number;
    origBox: PixelRect;
    finalBox: PixelRect;
    angle?: number;
    fillColor: string;
    backgroundColor?: RGB;
    textWidth?: number;
    textHeight?: number;
    padX?: number;
    padY?: number;
    align?: "left" | "center" | "right";
    gradient?: EraseGradientResult;
    originalErased?: boolean;
  }>,
): OverlayFillRect[] {
  return entries.map((entry) => {
    let cover: PixelRect;
    if (typeof entry.textWidth === "number" && Number.isFinite(entry.textWidth)) {
      const padX = Math.max(0, typeof entry.padX === "number" && Number.isFinite(entry.padX) ? entry.padX : 0);
      const padY = Math.max(0, typeof entry.padY === "number" && Number.isFinite(entry.padY) ? entry.padY : 0);
      const contentW = Math.max(0, entry.textWidth) + padX * 2;
      const fx = Number.isFinite(entry.finalBox.x) ? entry.finalBox.x : entry.origBox.x;
      const fy = Number.isFinite(entry.finalBox.y) ? entry.finalBox.y : entry.origBox.y;
      const fw = Math.max(0, Number.isFinite(entry.finalBox.width) ? entry.finalBox.width : 0);
      const fh = Math.max(0, Number.isFinite(entry.finalBox.height) ? entry.finalBox.height : 0);
      const tx =
        entry.align === "center"
          ? fx + (fw - contentW) * 0.5
          : entry.align === "right"
            ? fx + fw - contentW
            : fx;
      const th =
        typeof entry.textHeight === "number" && Number.isFinite(entry.textHeight)
          ? Math.max(0, entry.textHeight) + padY * 2
          : fh;
      const textRect: PixelRect = {
        x: tx,
        y: fy,
        width: contentW,
        height: th,
      };
      cover = entry.originalErased ? textRect : computeFinalDrawBox(entry.origBox, textRect);
    } else {
      cover = entry.originalErased
        ? computeFinalDrawBox(entry.finalBox)
        : computeFinalDrawBox(entry.origBox, entry.finalBox);
    }

    const solidFill = entry.backgroundColor
      ? resolveOpaqueOverlayBg(entry.backgroundColor)
      : entry.fillColor;
    const angle = typeof entry.angle === "number" && Number.isFinite(entry.angle) ? entry.angle : 0;

    if (entry.gradient?.isGradient) {
      const direction: "horizontal" | "vertical" =
        entry.gradient.direction ??
        (entry.gradient.backgroundCss.startsWith("linear-gradient(180deg") &&
        !entry.gradient.backgroundCss.includes("90deg")
          ? "vertical"
          : "horizontal");
      return {
        index: entry.index,
        x: cover.x,
        y: cover.y,
        width: cover.width,
        height: cover.height,
        angle,
        fillColor: resolveOpaqueOverlayBg(entry.gradient.midColor),
        kind: "gradient",
        backgroundCss: entry.gradient.backgroundCss,
        startColor: entry.gradient.startColor,
        endColor: entry.gradient.endColor,
        midColor: entry.gradient.midColor,
        gradientDirection: direction,
      };
    }

    const resolvedSolid = entry.gradient ? entry.gradient.backgroundCss : solidFill;
    return {
      index: entry.index,
      x: cover.x,
      y: cover.y,
      width: cover.width,
      height: cover.height,
      angle,
      fillColor: resolvedSolid,
      kind: "solid",
      backgroundCss: resolvedSolid,
    };
  });
}

function sampleEdgeColorAt(
  buf: PixelBuffer,
  basePt: [number, number],
  outwardNormal: [number, number],
  distances: number[],
): RGB | null {
  const samples: RGB[] = [];
  for (const d of distances) {
    const px = readPixel(
      buf,
      basePt[0] + outwardNormal[0] * d,
      basePt[1] + outwardNormal[1] * d,
    );
    if (px) samples.push(px);
  }
  return medianColor(samples);
}

/**
 * Sample outer left/right (and top/bottom stations) around an axis-aligned box or rotated quad,
 * returning a seamless opaque CSS linear-gradient along the line direction, or a solid rgb() when
 * the background is uniform.
 */
export function sampleEraseGradient(
  buf: PixelBuffer,
  line: OverlayLineGeom,
  stops = 5,
): EraseGradientResult {
  const fallback: EraseGradientResult = {
    backgroundCss: toRgbCss(WHITE),
    isGradient: false,
    startColor: WHITE,
    endColor: WHITE,
    midColor: WHITE,
    complex: false,
  };
  if (buf.width <= 0 || buf.height <= 0 || buf.data.length === 0) {
    return fallback;
  }

  const quad = lineToPixelQuad(line, buf.width, buf.height);
  const area = signedArea(quad);
  const winding = area >= 0 ? 1 : -1;

  const edgeNormal = (a: [number, number], b: [number, number]): [number, number] => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    return [(dy / len) * winding, (-dx / len) * winding];
  };
  const nTop = edgeNormal(quad[0], quad[1]);
  const nRight = edgeNormal(quad[1], quad[2]);
  const nBottom = edgeNormal(quad[2], quad[3]);
  const nLeft = edgeNormal(quad[3], quad[0]);

  const lerpPt = (
    a: [number, number],
    b: [number, number],
    t: number,
  ): [number, number] => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

  const dOut = [2, 3, 5];

  const leftSamples: RGB[] = [];
  const rightSamples: RGB[] = [];
  for (let i = 0; i <= 4; i++) {
    const v = i / 4;
    const lp = lerpPt(quad[0], quad[3], v);
    const lc = sampleEdgeColorAt(buf, lp, nLeft, dOut);
    if (lc) leftSamples.push(lc);
    const rp = lerpPt(quad[1], quad[2], v);
    const rc = sampleEdgeColorAt(buf, rp, nRight, dOut);
    if (rc) rightSamples.push(rc);
  }
  const leftEdge = medianColor(leftSamples);
  const rightEdge = medianColor(rightSamples);

  const numStops = Math.max(2, stops);
  const stationColors: RGB[] = [];
  const topSamplesAll: RGB[] = [];
  const bottomSamplesAll: RGB[] = [];

  for (let s = 0; s < numStops; s++) {
    const t = s / (numStops - 1);
    const tp = lerpPt(quad[0], quad[1], t);
    const bp = lerpPt(quad[3], quad[2], t);
    const tc = sampleEdgeColorAt(buf, tp, nTop, dOut);
    const bc = sampleEdgeColorAt(buf, bp, nBottom, dOut);
    if (tc) topSamplesAll.push(tc);
    if (bc) bottomSamplesAll.push(bc);

    const localSamples: RGB[] = [];
    if (tc) localSamples.push(tc);
    if (bc) localSamples.push(bc);
    if (s === 0 && leftEdge) localSamples.push(leftEdge);
    if (s === numStops - 1 && rightEdge) localSamples.push(rightEdge);
    const col = medianColor(localSamples);
    if (col) stationColors.push(col);
  }

  if (stationColors.length === 0) {
    return fallback;
  }

  if (leftEdge) {
    const t0 = stationColors[0];
    stationColors[0] = {
      r: clampByte((leftEdge.r + t0.r) * 0.5),
      g: clampByte((leftEdge.g + t0.g) * 0.5),
      b: clampByte((leftEdge.b + t0.b) * 0.5),
    };
  }
  if (rightEdge) {
    const lastIdx = stationColors.length - 1;
    const tLast = stationColors[lastIdx];
    stationColors[lastIdx] = {
      r: clampByte((rightEdge.r + tLast.r) * 0.5),
      g: clampByte((rightEdge.g + tLast.g) * 0.5),
      b: clampByte((rightEdge.b + tLast.b) * 0.5),
    };
  }

  const allColors = [...stationColors];
  if (leftEdge) allColors.push(leftEdge);
  if (rightEdge) allColors.push(rightEdge);
  const { rmsSpread } = computeSpread(allColors);

  let maxPairDist = 0;
  for (let i = 0; i < stationColors.length; i++) {
    for (let j = i + 1; j < stationColors.length; j++) {
      const d = rgbDist(stationColors[i], stationColors[j]);
      if (d > maxPairDist) maxPairDist = d;
    }
  }
  const topMed = medianColor(topSamplesAll);
  const bottomMed = medianColor(bottomSamplesAll);
  const vertDist = topMed && bottomMed ? rgbDist(topMed, bottomMed) : 0;

  const startColor = stationColors[0];
  const endColor = stationColors[stationColors.length - 1];
  const midColor = medianColor(stationColors) || startColor;
  const complex = rmsSpread > 18 || maxPairDist > 36 || vertDist > 28;

  if (maxPairDist <= 6 && vertDist <= 6) {
    return {
      backgroundCss: toRgbCss(midColor),
      isGradient: false,
      startColor: midColor,
      endColor: midColor,
      midColor,
      complex: false,
    };
  }

  const horizDist = rgbDist(startColor, endColor);
  if (vertDist > horizDist * 1.4 && vertDist > 8 && topMed && bottomMed) {
    const css = `linear-gradient(180deg, ${toRgbCss(topMed)} 0%, ${toRgbCss(bottomMed)} 100%)`;
    return {
      backgroundCss: css,
      isGradient: true,
      startColor: topMed,
      endColor: bottomMed,
      midColor,
      complex,
      direction: "vertical",
    };
  }

  const stopList = stationColors
    .map((c, idx) => {
      const pct = Math.round((idx / (stationColors.length - 1)) * 100);
      return `${toRgbCss(c)} ${pct}%`;
    })
    .join(", ");

  let backgroundCss = `linear-gradient(90deg, ${stopList})`;
  if (vertDist > 12 && horizDist > 8 && topMed && bottomMed) {
    backgroundCss = `linear-gradient(180deg, ${toRgbaCss(topMed, 0.32)} 0%, ${toRgbaCss(BLACK, 0)} 50%, ${toRgbaCss(bottomMed, 0.32)} 100%), ${backgroundCss}`;
  }

  return {
    backgroundCss,
    isGradient: true,
    startColor,
    endColor,
    midColor,
    complex,
    direction: "horizontal",
  };
}

/**
 * Group vertically adjacent axis-aligned lines inside the same paragraph into a single union erase
 * block so inter-line seams disappear. Tilted lines and horizontally distant chunks remain separate.
 */
export function groupAdjacentEraseBlocks(
  lines: OverlayLineGeom[],
  imgWidth: number,
  imgHeight: number,
): EraseBlock[] {
  if (lines.length === 0) return [];
  const lineAngles = lines.map((ln) => getLineAngleRad(ln, imgWidth, imgHeight));
  const hasAnyTilt = lineAngles.some((a) => a !== 0);
  if (hasAnyTilt) {
    return lines.map((ln, idx) => ({
      box: ln.box,
      quad: ln.quad,
      angle: lineAngles[idx],
      sourceIndices: [idx],
    }));
  }

  const heightsPx = lines.map((ln) => Math.max(1, (ln.box[3] - ln.box[1]) * imgHeight));
  const medH = median(heightsPx) || 16;
  const maxGapPx = medH * 1.25;

  const sortedIndices = lines
    .map((_, idx) => idx)
    .sort((a, b) => lines[a].box[1] - lines[b].box[1]);

  const blocks: EraseBlock[] = [];
  for (const idx of sortedIndices) {
    const ln = lines[idx];
    const last = blocks[blocks.length - 1];
    if (last) {
      const gapPx = (ln.box[1] - last.box[3]) * imgHeight;
      const horizOverlap =
        Math.min(ln.box[2], last.box[2]) - Math.max(ln.box[0], last.box[0]);
      const minW = Math.min(ln.box[2] - ln.box[0], last.box[2] - last.box[0]);
      const sameColumn = horizOverlap > minW * 0.25;
      if (sameColumn && gapPx <= maxGapPx && gapPx >= -medH * 0.6) {
        last.box = [
          Math.min(last.box[0], ln.box[0]),
          Math.min(last.box[1], ln.box[1]),
          Math.max(last.box[2], ln.box[2]),
          Math.max(last.box[3], ln.box[3]),
        ];
        last.sourceIndices.push(idx);
        continue;
      }
    }
    blocks.push({
      box: [...ln.box] as [number, number, number, number],
      angle: 0,
      sourceIndices: [idx],
    });
  }
  return blocks;
}

export {
  BILINEAR_CACHE_LIMIT,
  LruCache,
  bilinearAverageColor,
  bilinearColorKey,
  bilinearFillColors,
  compositeInpaintBuffer,
  createBilinearTileCanvas,
  getBilinearDataUrl,
  getBilinearDataUrlCacheSize,
  sampleBilinearFillForQuad,
  sampleBilinearFillFromBuffer,
  type BilinearFillResult,
  type BilinearRect,
  type BilinearSampleOptions,
} from "./image-overlay-bilinear";
