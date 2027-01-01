import {
  readPixel,
  rgbDist,
  type OverlayLineGeom,
  type PixelBuffer,
  type RGB,
} from "./color";
import { clamp01, median } from "./geometry";

export interface LabelGroupItem {
  index: number;
  box: [number, number, number, number];
  lineCount: number;
  lineHeightPx: number;
  centerYPx: number;
}

export interface ColumnGroupItem {
  index: number;
  box: [number, number, number, number];
  lineCount: number;
  lineHeightPx: number;
  leftXPx: number;
  centerXPx: number;
  centerYPx: number;
  weight: 400 | 600 | 700;
}

export interface FontWeightEstimate {
  weight: 400 | 600 | 700;
  medianRunRatio: number;
  fgDensity: number;
}

/**
 * Group single-line sibling labels that have similar line height and sit in the same horizontal band.
 * Returns groups of original overlay indices.
 */
export function groupSiblingLabelIndices(
  items: LabelGroupItem[],
): number[][] {
  const singles = items.filter((it) => it.lineCount <= 1 && it.lineHeightPx > 0);
  if (singles.length === 0) return [];

  const parent = singles.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      const px = parent[x]!;
      parent[x] = parent[px]!;
      x = parent[x]!;
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < singles.length; i++) {
    for (let j = i + 1; j < singles.length; j++) {
      const a = singles[i]!;
      const b = singles[j]!;
      const maxH = Math.max(a.lineHeightPx, b.lineHeightPx);
      const minH = Math.min(a.lineHeightPx, b.lineHeightPx);
      const heightSimilar = (maxH - minH) / maxH <= 0.30;
      const sameBand = Math.abs(a.centerYPx - b.centerYPx) <= 0.5 * minH;
      if (heightSimilar && sameBand) {
        union(i, j);
      }
    }
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < singles.length; i++) {
    const r = find(i);
    let arr = buckets.get(r);
    if (!arr) {
      arr = [];
      buckets.set(r, arr);
    }
    arr.push(singles[i]!.index);
  }
  return Array.from(buckets.values());
}

/**
 * Group single-line labels that form vertical columns (left edge or center x within 0.5 * minH,
 * similar height, and vertically adjacent within 4.5 * minH).
 */
export function groupColumnLabelIndices(
  items: Omit<ColumnGroupItem, "weight">[],
): number[][] {
  const singles = items.filter((it) => it.lineCount <= 1 && it.lineHeightPx > 0);
  if (singles.length === 0) return [];

  const parent = singles.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      const px = parent[x]!;
      parent[x] = parent[px]!;
      x = parent[x]!;
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const ordered = [...singles].sort((a, b) => a.centerYPx - b.centerYPx);
  const idxMap = new Map<number, number>();
  singles.forEach((it, i) => idxMap.set(it.index, i));

  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i]!;
    for (let j = i + 1; j < ordered.length; j++) {
      const b = ordered[j]!;
      const maxH = Math.max(a.lineHeightPx, b.lineHeightPx);
      const minH = Math.min(a.lineHeightPx, b.lineHeightPx);
      const dy = Math.abs(b.centerYPx - a.centerYPx);
      if (dy > 4.5 * minH) break;
      if (dy < 0.7 * minH) continue;
      if ((maxH - minH) / maxH > 0.22) continue;
      const alignedX =
        Math.abs(a.leftXPx - b.leftXPx) <= 0.5 * minH ||
        Math.abs(a.centerXPx - b.centerXPx) <= 0.5 * minH;
      if (alignedX) {
        union(idxMap.get(a.index)!, idxMap.get(b.index)!);
      }
    }
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < singles.length; i++) {
    const r = find(i);
    let arr = buckets.get(r);
    if (!arr) {
      arr = [];
      buckets.set(r, arr);
    }
    arr.push(singles[i]!.index);
  }
  return Array.from(buckets.values());
}

/**
 * Smooth font weights within vertical column groups using majority vote (bold vs regular).
 * Groups of size 1 keep their independent estimated weight.
 */
export function smoothColumnWeights(
  items: ColumnGroupItem[],
): Record<number, 400 | 600 | 700> {
  const out: Record<number, 400 | 600 | 700> = {};
  for (const it of items) {
    out[it.index] = it.weight;
  }
  const byIndex = new Map(items.map((it) => [it.index, it]));
  const groups = groupColumnLabelIndices(items);
  for (const group of groups) {
    if (group.length < 2) continue;
    const weights = group.map((idx) => byIndex.get(idx)!.weight);
    const boldWeights = weights.filter((w) => w >= 600);
    const regularCount = weights.length - boldWeights.length;
    let chosen: 400 | 600 | 700;
    if (boldWeights.length > regularCount) {
      const c700 = boldWeights.filter((w) => w === 700).length;
      chosen = c700 * 2 >= boldWeights.length ? 700 : 600;
    } else if (boldWeights.length === regularCount) {
      const avg = weights.reduce((s, w) => s + w, 0) / weights.length;
      chosen = avg >= 550 ? 600 : 400;
    } else {
      chosen = 400;
    }
    for (const idx of group) {
      out[idx] = chosen;
    }
  }
  return out;
}

/**
 * Estimate font weight (400 / 600 / 700) from horizontal stroke run lengths and active-box
 * foreground density inside a line's pixel region using an adaptive FWHM threshold.
 */
export function estimateFontWeight(
  buf: PixelBuffer,
  line: OverlayLineGeom,
  bgColor: RGB,
  fgColor: RGB,
): FontWeightEstimate {
  const regular: FontWeightEstimate = {
    weight: 400,
    medianRunRatio: 0,
    fgDensity: 0,
  };
  if (buf.width <= 0 || buf.height <= 0 || buf.data.length === 0) {
    return regular;
  }

  const x0 = Math.max(0, Math.floor(clamp01(line.box[0]) * buf.width));
  const y0 = Math.max(0, Math.floor(clamp01(line.box[1]) * buf.height));
  const x1 = Math.min(buf.width - 1, Math.ceil(clamp01(line.box[2]) * buf.width));
  const y1 = Math.min(buf.height - 1, Math.ceil(clamp01(line.box[3]) * buf.height));
  const lineH = Math.max(1, y1 - y0 + 1);
  const lineW = Math.max(1, x1 - x0 + 1);
  if (lineH < 6 || lineW < 6) return regular;

  const fgBgDist = rgbDist(fgColor, bgColor);
  const adaptiveThreshold = Math.max(18, fgBgDist * 0.5);

  const scanTop = Math.min(y1, y0 + Math.floor(lineH * 0.16));
  const scanBot = Math.max(scanTop, y1 - Math.floor(lineH * 0.16));
  const maxRun = Math.max(3, Math.floor(lineH * 0.45));

  const runs: number[] = [];
  let fgTotal = 0;
  let sampleTotal = 0;
  let minFgX = Infinity;
  let maxFgX = -1;

  for (let y = scanTop; y <= scanBot; y++) {
    let run = 0;
    for (let x = x0; x <= x1; x++) {
      const px = readPixel(buf, x, y);
      sampleTotal++;
      const distBg = px !== null ? rgbDist(px, bgColor) : 0;
      const isFg =
        px !== null &&
        distBg >= adaptiveThreshold &&
        rgbDist(px, fgColor) <= distBg;
      if (isFg) {
        fgTotal++;
        if (x < minFgX) minFgX = x;
        if (x > maxFgX) maxFgX = x;
        run++;
      } else if (run > 0) {
        if (run >= 1 && run <= maxRun) runs.push(run);
        run = 0;
      }
    }
    if (run >= 1 && run <= maxRun) runs.push(run);
  }

  if (fgTotal < 8 || runs.length < 4 || sampleTotal === 0) {
    return regular;
  }

  const scanRows = scanBot - scanTop + 1;
  const activeSpan = maxFgX >= minFgX ? maxFgX - minFgX + 1 : lineW;
  const fgDensity = fgTotal / Math.max(1, activeSpan * scanRows);
  const medianRunRatio = median(runs) / lineH;

  let weight: 400 | 600 | 700 = 400;
  if (medianRunRatio >= 0.125 || fgDensity >= 0.28) {
    weight = 700;
  } else if (medianRunRatio >= 0.095 || fgDensity >= 0.21) {
    weight = 600;
  }
  return {
    weight,
    medianRunRatio: Number(medianRunRatio.toFixed(4)),
    fgDensity: Number(fgDensity.toFixed(4)),
  };
}
