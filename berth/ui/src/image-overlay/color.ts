import {
  lineToPixelQuad,
  median,
  signedArea,
} from "./geometry";

export interface OverlayLineGeom {
  box: [number, number, number, number];
  quad?: [[number, number], [number, number], [number, number], [number, number]];
  angle?: number;
}

export interface RGB {
  r: number;
  g: number;
  b: number;
}

export interface PixelBuffer {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}

export interface SampledColors {
  background: RGB;
  backgroundCss: string;
  text: RGB;
  textCss: string;
  complex: boolean;
  variance: number;
  contrastRatio: number;
}

export const WHITE: RGB = { r: 255, g: 255, b: 255 };
export const BLACK: RGB = { r: 0, g: 0, b: 0 };
export const NEAR_BLACK: RGB = { r: 17, g: 17, b: 17 };
const MIN_CONTRAST = 4.5;

export function clampByte(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(255, Math.round(v)));
}

function srgbToLinear(c: number): number {
  const u = clampByte(c) / 255;
  return u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(rgb: RGB): number {
  return (
    0.2126 * srgbToLinear(rgb.r) +
    0.7152 * srgbToLinear(rgb.g) +
    0.0722 * srgbToLinear(rgb.b)
  );
}

export function contrastRatio(a: RGB, b: RGB): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

export function toRgbCss(rgb: RGB): string {
  return `rgb(${clampByte(rgb.r)}, ${clampByte(rgb.g)}, ${clampByte(rgb.b)})`;
}

export function toRgbaCss(rgb: RGB, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${clampByte(rgb.r)}, ${clampByte(rgb.g)}, ${clampByte(rgb.b)}, ${a.toFixed(2)})`;
}

export function defaultSampledColors(): SampledColors {
  return {
    background: WHITE,
    backgroundCss: toRgbCss(WHITE),
    text: NEAR_BLACK,
    textCss: toRgbCss(NEAR_BLACK),
    complex: false,
    variance: 0,
    contrastRatio: Number(contrastRatio(NEAR_BLACK, WHITE).toFixed(2)),
  };
}

function ensureReadableText(bg: RGB, candidate: RGB | null): RGB {
  if (candidate && contrastRatio(candidate, bg) >= MIN_CONTRAST) {
    return candidate;
  }
  const nearBlackContrast = contrastRatio(NEAR_BLACK, bg);
  const whiteContrast = contrastRatio(WHITE, bg);
  if (nearBlackContrast >= whiteContrast) {
    return nearBlackContrast >= MIN_CONTRAST ? NEAR_BLACK : BLACK;
  }
  return WHITE;
}

function bucketKey(r: number, g: number, b: number, shift = 4): number {
  const qr = Math.min((1 << (8 - shift)) - 1, r >> shift);
  const qg = Math.min((1 << (8 - shift)) - 1, g >> shift);
  const qb = Math.min((1 << (8 - shift)) - 1, b >> shift);
  const bits = 8 - shift;
  return (qr << (bits * 2)) | (qg << bits) | qb;
}

interface ColorBucket {
  count: number;
  sumR: number;
  sumG: number;
  sumB: number;
}

function quantizeColors(samples: RGB[], shift = 4): ColorBucket[] {
  const buckets = new Map<number, ColorBucket>();
  for (const px of samples) {
    const k = bucketKey(px.r, px.g, px.b, shift);
    let b = buckets.get(k);
    if (!b) {
      b = { count: 0, sumR: 0, sumG: 0, sumB: 0 };
      buckets.set(k, b);
    }
    b.count++;
    b.sumR += px.r;
    b.sumG += px.g;
    b.sumB += px.b;
  }
  return Array.from(buckets.values());
}

function bucketMean(b: ColorBucket): RGB {
  return {
    r: clampByte(b.sumR / b.count),
    g: clampByte(b.sumG / b.count),
    b: clampByte(b.sumB / b.count),
  };
}

export function computeSpread(samples: RGB[]): { mean: RGB; rmsSpread: number } {
  const n = samples.length;
  if (n === 0) return { mean: WHITE, rmsSpread: 0 };
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (const p of samples) {
    sumR += p.r;
    sumG += p.g;
    sumB += p.b;
  }
  const meanR = sumR / n;
  const meanG = sumG / n;
  const meanB = sumB / n;
  let varR = 0;
  let varG = 0;
  let varB = 0;
  for (const p of samples) {
    varR += (p.r - meanR) ** 2;
    varG += (p.g - meanG) ** 2;
    varB += (p.b - meanB) ** 2;
  }
  const rmsSpread = Math.sqrt((varR + varG + varB) / (3 * n));
  return {
    mean: { r: clampByte(meanR), g: clampByte(meanG), b: clampByte(meanB) },
    rmsSpread,
  };
}

export function readPixel(buf: PixelBuffer, x: number, y: number): RGB | null {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= buf.width || iy >= buf.height) return null;
  const idx = (iy * buf.width + ix) * 4;
  if (idx + 3 >= buf.data.length) return null;
  // Ignore fully transparent pixels so PNG cutouts don't bias sampling toward black.
  if ((buf.data[idx + 3] ?? 0) < 32) return null;
  return {
    r: buf.data[idx] ?? 0,
    g: buf.data[idx + 1] ?? 0,
    b: buf.data[idx + 2] ?? 0,
  };
}

export function rgbDist(a: RGB, b: RGB): number {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

export function medianColor(samples: RGB[]): RGB | null {
  if (samples.length === 0) return null;
  const rs = samples.map((p) => p.r);
  const gs = samples.map((p) => p.g);
  const bs = samples.map((p) => p.b);
  return {
    r: clampByte(median(rs)),
    g: clampByte(median(gs)),
    b: clampByte(median(bs)),
  };
}

function sampleBorderRing(
  buf: PixelBuffer,
  quad: [[number, number], [number, number], [number, number], [number, number]],
): RGB[] {
  const area = signedArea(quad);
  // In screen space (+y down), CW quad has positive signed area; outward normal is (dy, -dx).
  const winding = area >= 0 ? 1 : -1;
  const e0Len = Math.hypot(quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]);
  const e1Len = Math.hypot(quad[2][0] - quad[1][0], quad[2][1] - quad[1][1]);
  const minSide = Math.max(4, Math.min(e0Len, e1Len));
  const ringDepth = Math.max(2, Math.min(5, Math.round(minSide * 0.12)));

  const samples: RGB[] = [];
  const maxPerEdge = 64;
  for (let i = 0; i < 4; i++) {
    const a = quad[i]!;
    const b = quad[(i + 1) % 4]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1) continue;
    const nx = (dy / len) * winding;
    const ny = (-dx / len) * winding;
    const steps = Math.max(4, Math.min(maxPerEdge, Math.round(len / 3)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const ex = a[0] + dx * t;
      const ey = a[1] + dy * t;
      for (const d of [1, ringDepth]) {
        const px = readPixel(buf, ex + nx * d, ey + ny * d);
        if (px) samples.push(px);
      }
    }
  }
  return samples;
}

function sampleInterior(
  buf: PixelBuffer,
  quad: [[number, number], [number, number], [number, number], [number, number]],
): RGB[] {
  const samples: RGB[] = [];
  const cols = 28;
  const rows = 12;
  for (let r = 0; r < rows; r++) {
    const v = 0.12 + (r / Math.max(1, rows - 1)) * 0.76;
    const lx = quad[0][0] + (quad[3][0] - quad[0][0]) * v;
    const ly = quad[0][1] + (quad[3][1] - quad[0][1]) * v;
    const rx = quad[1][0] + (quad[2][0] - quad[1][0]) * v;
    const ry = quad[1][1] + (quad[2][1] - quad[1][1]) * v;
    for (let c = 0; c < cols; c++) {
      const u = 0.04 + (c / Math.max(1, cols - 1)) * 0.92;
      const px = readPixel(buf, lx + (rx - lx) * u, ly + (ry - ly) * u);
      if (px) samples.push(px);
    }
  }
  return samples;
}

interface ForegroundPick {
  color: RGB | null;
  confident: boolean;
}

function pickBestForeground(interior: RGB[], bg: RGB): ForegroundPick {
  const fgCandidates: RGB[] = [];
  for (const px of interior) {
    if (rgbDist(px, bg) > 48) {
      fgCandidates.push(px);
    }
  }
  if (fgCandidates.length === 0) {
    return { color: null, confident: false };
  }

  const buckets = quantizeColors(fgCandidates, 4);
  const sorted = [...buckets].sort((a, b) => b.count - a.count);
  const maxCount = sorted[0]?.count ?? 0;
  // Consider dominant stroke buckets (>= 30% of the largest bucket) and pick the highest-contrast
  // core color so anti-aliased fringe pixels don't beat crisp glyph strokes (e.g. white on green).
  const topPool = sorted.filter((b) => b.count >= Math.max(2, maxCount * 0.3));
  let bestColor: RGB | null = null;
  let bestDist = -1;
  for (const b of topPool.length ? topPool : sorted) {
    const color = bucketMean(b);
    const dist = rgbDist(color, bg);
    if (dist > bestDist) {
      bestDist = dist;
      bestColor = color;
    }
  }
  if (!bestColor) {
    return { color: null, confident: false };
  }

  let clusterCount = 0;
  for (const px of fgCandidates) {
    if (
      Math.abs(px.r - bestColor.r) <= 28 &&
      Math.abs(px.g - bestColor.g) <= 28 &&
      Math.abs(px.b - bestColor.b) <= 28
    ) {
      clusterCount++;
    }
  }
  const clusterRatio = clusterCount / fgCandidates.length;
  // Preserve original text color without contrast rewriting when the foreground stroke color is
  // clearly separated from the background and forms a cohesive dominant cluster.
  const confident =
    fgCandidates.length >= 6 && clusterRatio >= 0.4 && bestDist >= 120;

  return { color: bestColor, confident };
}

export function sampleLineColors(
  buf: PixelBuffer,
  line: OverlayLineGeom,
): SampledColors {
  if (buf.width <= 0 || buf.height <= 0 || buf.data.length === 0) {
    return defaultSampledColors();
  }

  const quad = lineToPixelQuad(line, buf.width, buf.height);
  const border = sampleBorderRing(buf, quad);
  const interior = sampleInterior(buf, quad);
  const bgSamples = border.length >= 8 ? border : interior;

  if (bgSamples.length === 0) {
    return defaultSampledColors();
  }

  const buckets = quantizeColors(bgSamples, 4);
  let modeBucket = buckets[0]!;
  for (const b of buckets) {
    if (b.count > modeBucket.count) modeBucket = b;
  }
  const modeColor = bucketMean(modeBucket);
  const { mean, rmsSpread } = computeSpread(bgSamples);

  let dominantCount = 0;
  for (const px of bgSamples) {
    if (
      Math.abs(px.r - modeColor.r) <= 24 &&
      Math.abs(px.g - modeColor.g) <= 24 &&
      Math.abs(px.b - modeColor.b) <= 24
    ) {
      dominantCount++;
    }
  }
  const dominantRatio = dominantCount / bgSamples.length;
  const complex =
    dominantRatio < 0.78 && (rmsSpread > 18 || dominantRatio < 0.55);

  const background = complex ? mean : modeColor;
  const fgPick = pickBestForeground(interior, background);
  const text = fgPick.confident
    ? fgPick.color!
    : ensureReadableText(background, fgPick.color);
  const ratio = contrastRatio(text, background);

  return {
    background,
    backgroundCss: complex ? toRgbaCss(background, 0.64) : toRgbCss(background),
    text,
    textCss: toRgbCss(text),
    complex,
    variance: Number(rmsSpread.toFixed(2)),
    contrastRatio: Number(ratio.toFixed(2)),
  };
}

export function sampleParagraphColors(
  buf: PixelBuffer,
  lines: OverlayLineGeom[],
  fallbackBox: [number, number, number, number],
): { paragraph: SampledColors; perLine: SampledColors[] } {
  const effectiveLines = lines.length > 0 ? lines : [{ box: fallbackBox }];
  const perLine = effectiveLines.map((ln) => sampleLineColors(buf, ln));
  const complexCount = perLine.filter((s) => s.complex).length;
  const complex = complexCount * 2 >= perLine.length;

  // Pick the median-variance line as representative, preferring non-complex lines when paragraph is solid.
  const pool = complex ? perLine : perLine.filter((s) => !s.complex);
  const sorted = [...(pool.length ? pool : perLine)].sort(
    (a, b) => a.variance - b.variance,
  );
  const chosen = sorted[Math.floor(sorted.length / 2)] ?? defaultSampledColors();
  return {
    paragraph: {
      ...chosen,
      complex,
      backgroundCss: complex
        ? toRgbaCss(chosen.background, 0.64)
        : toRgbCss(chosen.background),
    },
    perLine,
  };
}
