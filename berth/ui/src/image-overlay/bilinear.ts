import {
  WHITE,
  clampByte,
  medianColor,
  readPixel,
  rgbDist,
  type PixelBuffer,
  type RGB,
} from "./color";
import { signedArea } from "./geometry";

export interface BilinearRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type BilinearFillResult =
  | { kind: "solid"; color: RGB }
  | { kind: "bilinear"; tl: RGB; tr: RGB; bl: RGB; br: RGB };

export interface BilinearSampleOptions {
  /** Outward distance in pixels from each corner before sampling (default 3). */
  offset?: number;
  /** Maximum pairwise RGB Euclidean distance treated as solid color (default 6). */
  solidThreshold?: number;
  /** Other OCR boxes whose interiors must be avoided when sampling. */
  avoidBoxes?: BilinearRect[];
  /** Maximum outward search steps in pixels when avoiding other boxes (default 64). */
  maxSearchPx?: number;
  /** Optional image bounds `[0, width) x [0, height)`. */
  bounds?: { width: number; height: number };
}

export const BILINEAR_CACHE_LIMIT = 256;
const DEFAULT_CORNER_OFFSET = 3;
const DEFAULT_SOLID_THRESHOLD = 6;
const DEFAULT_MAX_SEARCH_PX = 64;

function isValidRect(r: BilinearRect): boolean {
  return (
    Number.isFinite(r.x) &&
    Number.isFinite(r.y) &&
    Number.isFinite(r.width) &&
    Number.isFinite(r.height) &&
    r.width > 0 &&
    r.height > 0
  );
}

function pointInRect(x: number, y: number, r: BilinearRect): boolean {
  return (
    isValidRect(r) &&
    x >= r.x &&
    x <= r.x + r.width &&
    y >= r.y &&
    y <= r.y + r.height
  );
}

function isBlockedPoint(x: number, y: number, boxes: BilinearRect[]): boolean {
  for (const box of boxes) {
    if (pointInRect(x, y, box)) return true;
  }
  return false;
}

function isInBounds(
  x: number,
  y: number,
  bounds?: { width: number; height: number },
): boolean {
  if (!bounds) return true;
  if (bounds.width <= 0 || bounds.height <= 0) return false;
  return x >= 0 && y >= 0 && x <= bounds.width - 1 && y <= bounds.height - 1;
}

function clampToBounds(
  x: number,
  y: number,
  bounds?: { width: number; height: number },
): { x: number; y: number } {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return { x, y };
  }
  return {
    x: Math.max(0, Math.min(bounds.width - 1, x)),
    y: Math.max(0, Math.min(bounds.height - 1, y)),
  };
}

function resolveCornerCenter(
  baseX: number,
  baseY: number,
  dx: number,
  dy: number,
  blockedBoxes: BilinearRect[],
  maxSearchPx: number,
  bounds?: { width: number; height: number },
): { x: number; y: number } {
  if (isInBounds(baseX, baseY, bounds) && !isBlockedPoint(baseX, baseY, blockedBoxes)) {
    return { x: baseX, y: baseY };
  }
  for (let step = 1; step <= maxSearchPx; step++) {
    const candidates: Array<[number, number]> = [
      [baseX + dx * step, baseY + dy * step],
      [baseX, baseY + dy * step],
      [baseX + dx * step, baseY],
    ];
    for (const [cx, cy] of candidates) {
      if (isInBounds(cx, cy, bounds) && !isBlockedPoint(cx, cy, blockedBoxes)) {
        return { x: cx, y: cy };
      }
    }
  }
  const clamped = clampToBounds(baseX, baseY, bounds);
  if (!isBlockedPoint(clamped.x, clamped.y, blockedBoxes)) {
    return clamped;
  }
  return clamped;
}

function sampleCornerMedian3x3(
  sample: (x: number, y: number) => RGB | null,
  cx: number,
  cy: number,
  blockedBoxes: BilinearRect[],
  bounds?: { width: number; height: number },
): RGB | null {
  const samples: RGB[] = [];
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const px = cx + ox;
      const py = cy + oy;
      if (!isInBounds(px, py, bounds)) continue;
      if (isBlockedPoint(px, py, blockedBoxes)) continue;
      const col = sample(px, py);
      if (col) samples.push(col);
    }
  }
  if (samples.length > 0) {
    return medianColor(samples);
  }
  if (isInBounds(cx, cy, bounds) && !isBlockedPoint(cx, cy, blockedBoxes)) {
    return sample(cx, cy);
  }
  return null;
}

function finalizeBilinearResult(
  corners: [RGB | null, RGB | null, RGB | null, RGB | null],
  solidThreshold: number,
): BilinearFillResult {
  const valid = corners.filter((c): c is RGB => c !== null);
  if (valid.length === 0) {
    return { kind: "solid", color: WHITE };
  }
  const fallback = medianColor(valid) || valid[0]!;
  const tl = corners[0] ?? fallback;
  const tr = corners[1] ?? fallback;
  const bl = corners[2] ?? fallback;
  const br = corners[3] ?? fallback;
  const all: [RGB, RGB, RGB, RGB] = [tl, tr, bl, br];

  let maxDist = 0;
  for (let i = 0; i < 4; i++) {
    for (let j = i + 1; j < 4; j++) {
      const d = rgbDist(all[i]!, all[j]!);
      if (d > maxDist) maxDist = d;
    }
  }
  if (maxDist < solidThreshold) {
    return { kind: "solid", color: medianColor(all) || fallback };
  }
  return { kind: "bilinear", tl, tr, bl, br };
}

/**
 * Sample four outer corners around `rect` (3x3 median each, shifting outward to avoid other
 * OCR boxes) and classify as solid when all four corners are within `solidThreshold`.
 */
export function bilinearFillColors(
  sample: (x: number, y: number) => RGB | null,
  rect: BilinearRect,
  opts: BilinearSampleOptions = {},
): BilinearFillResult {
  const offset =
    typeof opts.offset === "number" && Number.isFinite(opts.offset) && opts.offset >= 0
      ? opts.offset
      : DEFAULT_CORNER_OFFSET;
  const solidThreshold =
    typeof opts.solidThreshold === "number" && Number.isFinite(opts.solidThreshold)
      ? opts.solidThreshold
      : DEFAULT_SOLID_THRESHOLD;
  const maxSearchPx =
    typeof opts.maxSearchPx === "number" && Number.isFinite(opts.maxSearchPx) && opts.maxSearchPx > 0
      ? Math.round(opts.maxSearchPx)
      : DEFAULT_MAX_SEARCH_PX;
  const avoidBoxes = opts.avoidBoxes ? opts.avoidBoxes.filter(isValidRect) : [];
  const blockedBoxes = isValidRect(rect) ? [rect, ...avoidBoxes] : avoidBoxes;
  const bounds = opts.bounds;

  const x0 = Number.isFinite(rect.x) ? rect.x : 0;
  const y0 = Number.isFinite(rect.y) ? rect.y : 0;
  const w = Math.max(0, Number.isFinite(rect.width) ? rect.width : 0);
  const h = Math.max(0, Number.isFinite(rect.height) ? rect.height : 0);
  const x1 = x0 + w;
  const y1 = y0 + h;

  const rawCorners: Array<{ x: number; y: number; dx: number; dy: number }> = [
    { x: x0 - offset, y: y0 - offset, dx: -1, dy: -1 },
    { x: x1 + offset, y: y0 - offset, dx: 1, dy: -1 },
    { x: x0 - offset, y: y1 + offset, dx: -1, dy: 1 },
    { x: x1 + offset, y: y1 + offset, dx: 1, dy: 1 },
  ];

  const sampled: [RGB | null, RGB | null, RGB | null, RGB | null] = [null, null, null, null];
  for (let i = 0; i < 4; i++) {
    const c = rawCorners[i]!;
    const center = resolveCornerCenter(
      c.x,
      c.y,
      c.dx,
      c.dy,
      blockedBoxes,
      maxSearchPx,
      bounds,
    );
    sampled[i] = sampleCornerMedian3x3(sample, center.x, center.y, blockedBoxes, bounds);
  }
  return finalizeBilinearResult(sampled, solidThreshold);
}

export function sampleBilinearFillFromBuffer(
  buf: PixelBuffer,
  rect: BilinearRect,
  opts: Omit<BilinearSampleOptions, "bounds"> = {},
): BilinearFillResult {
  if (buf.width <= 0 || buf.height <= 0 || buf.data.length === 0) {
    return { kind: "solid", color: WHITE };
  }
  return bilinearFillColors((x, y) => readPixel(buf, x, y), rect, {
    ...opts,
    bounds: { width: buf.width, height: buf.height },
  });
}

/**
 * Alpha-composite a transparent patch-only RGBA buffer onto the source PixelBuffer so corners
 * outside erase patches retain original opaque background pixels during bilinear sampling.
 */
export function compositeInpaintBuffer(
  src: PixelBuffer,
  patchRgba: Uint8ClampedArray | Uint8Array,
): PixelBuffer {
  const out = new Uint8ClampedArray(src.data);
  const len = Math.min(out.length, patchRgba.length);
  for (let i = 0; i + 3 < len; i += 4) {
    const sa = patchRgba[i + 3] ?? 0;
    if (sa === 0) continue;
    const pr = patchRgba[i] ?? 0;
    const pg = patchRgba[i + 1] ?? 0;
    const pb = patchRgba[i + 2] ?? 0;
    if (sa === 255) {
      out[i] = pr;
      out[i + 1] = pg;
      out[i + 2] = pb;
      out[i + 3] = 255;
      continue;
    }
    const a = sa / 255;
    const inv = 1 - a;
    const da = (out[i + 3] ?? 0) / 255;
    const outA = a + da * inv;
    if (outA <= 0) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
    } else {
      out[i] = clampByte((pr * a + (out[i] ?? 0) * da * inv) / outA);
      out[i + 1] = clampByte((pg * a + (out[i + 1] ?? 0) * da * inv) / outA);
      out[i + 2] = clampByte((pb * a + (out[i + 2] ?? 0) * da * inv) / outA);
      out[i + 3] = clampByte(outA * 255);
    }
  }
  return { data: out, width: src.width, height: src.height };
}

function normalizeVec(x: number, y: number): [number, number] {
  const len = Math.hypot(x, y);
  return len > 1e-6 ? [x / len, y / len] : [0, 0];
}

/**
 * Sample four outer corners around a rotated pixel-space quad (order: tl, tr, br, bl).
 */
export function sampleBilinearFillForQuad(
  buf: PixelBuffer,
  quad: [[number, number], [number, number], [number, number], [number, number]],
  opts: Omit<BilinearSampleOptions, "bounds"> = {},
): BilinearFillResult {
  if (buf.width <= 0 || buf.height <= 0 || buf.data.length === 0) {
    return { kind: "solid", color: WHITE };
  }
  const offset =
    typeof opts.offset === "number" && Number.isFinite(opts.offset) && opts.offset >= 0
      ? opts.offset
      : DEFAULT_CORNER_OFFSET;
  const solidThreshold =
    typeof opts.solidThreshold === "number" && Number.isFinite(opts.solidThreshold)
      ? opts.solidThreshold
      : DEFAULT_SOLID_THRESHOLD;
  const maxSearchPx =
    typeof opts.maxSearchPx === "number" && Number.isFinite(opts.maxSearchPx) && opts.maxSearchPx > 0
      ? Math.round(opts.maxSearchPx)
      : DEFAULT_MAX_SEARCH_PX;
  const bounds = { width: buf.width, height: buf.height };
  const avoidBoxes = opts.avoidBoxes ? opts.avoidBoxes.filter(isValidRect) : [];
  const winding = signedArea(quad) >= 0 ? 1 : -1;
  const edgeNormal = (a: [number, number], b: [number, number]): [number, number] =>
    normalizeVec((b[1] - a[1]) * winding, -(b[0] - a[0]) * winding);

  const nTop = edgeNormal(quad[0], quad[1]);
  const nRight = edgeNormal(quad[1], quad[2]);
  const nBottom = edgeNormal(quad[2], quad[3]);
  const nLeft = edgeNormal(quad[3], quad[0]);

  const dirs = [
    normalizeVec(nTop[0] + nLeft[0], nTop[1] + nLeft[1]),
    normalizeVec(nTop[0] + nRight[0], nTop[1] + nRight[1]),
    normalizeVec(nLeft[0] + nBottom[0], nLeft[1] + nBottom[1]),
    normalizeVec(nRight[0] + nBottom[0], nRight[1] + nBottom[1]),
  ];
  const pts = [quad[0], quad[1], quad[3], quad[2]];
  const sample = (x: number, y: number) => readPixel(buf, x, y);
  const sampled: [RGB | null, RGB | null, RGB | null, RGB | null] = [null, null, null, null];

  for (let i = 0; i < 4; i++) {
    const [dx, dy] = dirs[i]!;
    const pt = pts[i]!;
    const baseX = pt[0] + dx * offset;
    const baseY = pt[1] + dy * offset;
    const center = resolveCornerCenter(baseX, baseY, dx, dy, avoidBoxes, maxSearchPx, bounds);
    sampled[i] = sampleCornerMedian3x3(sample, center.x, center.y, avoidBoxes, bounds);
  }
  return finalizeBilinearResult(sampled, solidThreshold);
}

export function bilinearAverageColor(fill: BilinearFillResult): RGB {
  if (fill.kind === "solid") return fill.color;
  return {
    r: clampByte((fill.tl.r + fill.tr.r + fill.bl.r + fill.br.r) * 0.25),
    g: clampByte((fill.tl.g + fill.tr.g + fill.bl.g + fill.br.g) * 0.25),
    b: clampByte((fill.tl.b + fill.tr.b + fill.bl.b + fill.br.b) * 0.25),
  };
}

export function bilinearColorKey(tl: RGB, tr: RGB, bl: RGB, br: RGB): string {
  return `${clampByte(tl.r)},${clampByte(tl.g)},${clampByte(tl.b)}|${clampByte(tr.r)},${clampByte(tr.g)},${clampByte(tr.b)}|${clampByte(bl.r)},${clampByte(bl.g)},${clampByte(bl.b)}|${clampByte(br.r)},${clampByte(br.g)},${clampByte(br.b)}`;
}

/**
 * Bounded Map-backed LRU cache keeping the most recently accessed entries.
 */
export class LruCache<V> {
  private readonly map = new Map<string, V>();
  private readonly maxEntries: number;

  constructor(maxEntries = BILINEAR_CACHE_LIMIT) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.map.size;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  get(key: string): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key) as V;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: string, value: V): V {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    this.map.set(key, value);
    return value;
  }

  clear(): void {
    this.map.clear();
  }
}

export function createBilinearTileCanvas(
  tl: RGB,
  tr: RGB,
  bl: RGB,
  br: RGB,
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 2;
  canvas.height = 2;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const img = ctx.createImageData(2, 2);
  const d = img.data;
  const corners: [RGB, RGB, RGB, RGB] = [tl, tr, bl, br];
  for (let i = 0; i < 4; i++) {
    const o = i * 4;
    const corner = corners[i]!;
    d[o] = clampByte(corner.r);
    d[o + 1] = clampByte(corner.g);
    d[o + 2] = clampByte(corner.b);
    d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function encodeBilinearCanvasDataUrl(
  tl: RGB,
  tr: RGB,
  bl: RGB,
  br: RGB,
): string | null {
  const canvas = createBilinearTileCanvas(tl, tr, bl, br);
  if (!canvas || typeof canvas.toDataURL !== "function") return null;
  return canvas.toDataURL("image/png");
}

const defaultDataUrlCache = new LruCache<string>(BILINEAR_CACHE_LIMIT);

export function getBilinearDataUrl(
  tl: RGB,
  tr: RGB,
  bl: RGB,
  br: RGB,
  cache: LruCache<string> = defaultDataUrlCache,
  encoder: (tl: RGB, tr: RGB, bl: RGB, br: RGB) => string | null = encodeBilinearCanvasDataUrl,
): string | null {
  const key = bilinearColorKey(tl, tr, bl, br);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const url = encoder(tl, tr, bl, br);
  if (!url) return null;
  return cache.set(key, url);
}

export function getBilinearDataUrlCacheSize(): number {
  return defaultDataUrlCache.size;
}
