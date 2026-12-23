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

export type OverlayAlign = "left" | "center" | "right";

export interface BoxExpansion {
  maxX1: number;
  maxY1: number;
}

const WHITE: RGB = { r: 255, g: 255, b: 255 };
const BLACK: RGB = { r: 0, g: 0, b: 0 };
const NEAR_BLACK: RGB = { r: 17, g: 17, b: 17 };
const MIN_CONTRAST = 4.5;
const ZERO_ANGLE_EPS = 0.008; // ~0.46 deg

function clampByte(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(255, Math.round(v)));
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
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

function computeSpread(samples: RGB[]): { mean: RGB; rmsSpread: number } {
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

function readPixel(buf: PixelBuffer, x: number, y: number): RGB | null {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= buf.width || iy >= buf.height) return null;
  const idx = (iy * buf.width + ix) * 4;
  if (idx + 3 >= buf.data.length) return null;
  // Ignore fully transparent pixels so PNG cutouts don't bias sampling toward black.
  if (buf.data[idx + 3] < 32) return null;
  return {
    r: buf.data[idx],
    g: buf.data[idx + 1],
    b: buf.data[idx + 2],
  };
}

function lineToPixelQuad(
  line: OverlayLineGeom,
  width: number,
  height: number,
): [[number, number], [number, number], [number, number], [number, number]] {
  if (line.quad && line.quad.length === 4) {
    return [
      [clamp01(line.quad[0][0]) * width, clamp01(line.quad[0][1]) * height],
      [clamp01(line.quad[1][0]) * width, clamp01(line.quad[1][1]) * height],
      [clamp01(line.quad[2][0]) * width, clamp01(line.quad[2][1]) * height],
      [clamp01(line.quad[3][0]) * width, clamp01(line.quad[3][1]) * height],
    ];
  }
  const x0 = clamp01(line.box[0]) * width;
  const y0 = clamp01(line.box[1]) * height;
  const x1 = clamp01(line.box[2]) * width;
  const y1 = clamp01(line.box[3]) * height;
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
}

function signedArea(quad: [number, number][]): number {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area * 0.5;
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
    const a = quad[i];
    const b = quad[(i + 1) % 4];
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

function pickBestForeground(interior: RGB[], bg: RGB): RGB | null {
  const fgCandidates: RGB[] = [];
  for (const px of interior) {
    const dist = Math.hypot(px.r - bg.r, px.g - bg.g, px.b - bg.b);
    if (dist > 32) {
      fgCandidates.push(px);
    }
  }
  if (fgCandidates.length === 0) return null;

  const buckets = quantizeColors(fgCandidates, 4);
  const minCount = Math.max(2, Math.floor(fgCandidates.length * 0.08));
  let significant = buckets.filter((b) => b.count >= minCount);
  if (significant.length === 0) {
    significant = buckets;
  }
  let bestColor: RGB | null = null;
  let bestContrast = -1;
  for (const b of significant) {
    const color = bucketMean(b);
    const ratio = contrastRatio(color, bg);
    if (ratio > bestContrast) {
      bestContrast = ratio;
      bestColor = color;
    }
  }
  return bestColor;
}

export function sampleLineColors(
  buf: PixelBuffer,
  line: OverlayLineGeom,
): SampledColors {
  if (buf.width <= 0 || buf.height <= 0 || buf.data.length === 0) {
    return {
      background: WHITE,
      backgroundCss: toRgbCss(WHITE),
      text: NEAR_BLACK,
      textCss: toRgbCss(NEAR_BLACK),
      complex: false,
      variance: 0,
      contrastRatio: contrastRatio(NEAR_BLACK, WHITE),
    };
  }

  const quad = lineToPixelQuad(line, buf.width, buf.height);
  const border = sampleBorderRing(buf, quad);
  const interior = sampleInterior(buf, quad);
  const bgSamples = border.length >= 8 ? border : interior;

  if (bgSamples.length === 0) {
    return {
      background: WHITE,
      backgroundCss: toRgbCss(WHITE),
      text: NEAR_BLACK,
      textCss: toRgbCss(NEAR_BLACK),
      complex: false,
      variance: 0,
      contrastRatio: contrastRatio(NEAR_BLACK, WHITE),
    };
  }

  const buckets = quantizeColors(bgSamples, 4);
  let modeBucket = buckets[0];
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
  const candidateFg = pickBestForeground(interior, background);
  const text = ensureReadableText(background, candidateFg);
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
  const chosen = sorted[Math.floor(sorted.length / 2)];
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

export function getLineAngleRad(
  line: OverlayLineGeom,
  imgWidth: number,
  imgHeight: number,
): number {
  if (typeof line.angle === "number" && Number.isFinite(line.angle)) {
    return Math.abs(line.angle) < ZERO_ANGLE_EPS ? 0 : line.angle;
  }
  if (line.quad && line.quad.length === 4 && imgWidth > 0 && imgHeight > 0) {
    const q = line.quad;
    const dx =
      ((q[1][0] - q[0][0]) + (q[2][0] - q[3][0])) * 0.5 * imgWidth;
    const dy =
      ((q[1][1] - q[0][1]) + (q[2][1] - q[3][1])) * 0.5 * imgHeight;
    if (dx !== 0 || dy !== 0) {
      const a = Math.atan2(dy, dx);
      return Number.isFinite(a) && Math.abs(a) >= ZERO_ANGLE_EPS ? a : 0;
    }
  }
  return 0;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const cp = [...values].sort((a, b) => a - b);
  const mid = Math.floor(cp.length / 2);
  return cp.length % 2 === 1 ? cp[mid] : (cp[mid - 1] + cp[mid]) * 0.5;
}

export function getParagraphAngleRad(
  lines: OverlayLineGeom[],
  imgWidth: number,
  imgHeight: number,
): number {
  if (lines.length === 0) return 0;
  const angle = median(lines.map((ln) => getLineAngleRad(ln, imgWidth, imgHeight)));
  return Math.abs(angle) < ZERO_ANGLE_EPS ? 0 : angle;
}

export function inferParagraphAlignment(
  lines: OverlayLineGeom[],
  imgWidth = 1,
  imgHeight = 1,
): OverlayAlign {
  if (lines.length === 0) return "left";

  if (lines.length === 1) {
    const b = lines[0].box;
    const w = b[2] - b[0];
    const cx = (b[0] + b[2]) * 0.5;
    if (
      b[0] > 0.15 &&
      1 - b[2] > 0.15 &&
      w >= 0.12 &&
      w <= 0.75 &&
      Math.abs(cx - 0.5) <= 0.03
    ) {
      return "center";
    }
    return "left";
  }

  const angle = getParagraphAngleRad(lines, imgWidth, imgHeight);
  const cos = Math.cos(-angle);
  const sin = Math.sin(-angle);

  const lefts: number[] = [];
  const rights: number[] = [];
  const centers: number[] = [];

  for (const ln of lines) {
    let x0: number;
    let x1: number;
    if (angle !== 0 && ln.quad && ln.quad.length === 4) {
      const xs = ln.quad.map(
        ([px, py]) => px * imgWidth * cos - py * imgHeight * sin,
      );
      x0 = Math.min(...xs) / Math.max(1, imgWidth);
      x1 = Math.max(...xs) / Math.max(1, imgWidth);
    } else {
      x0 = ln.box[0];
      x1 = ln.box[2];
    }
    lefts.push(x0);
    rights.push(x1);
    centers.push((x0 + x1) * 0.5);
  }

  const spread = (arr: number[]) => Math.max(...arr) - Math.min(...arr);
  const leftSpread = spread(lefts);
  const rightSpread = spread(rights);
  const centerSpread = spread(centers);
  const refWidth = Math.max(0.01, Math.max(...rights) - Math.min(...lefts));
  const eps = Math.max(0.008, refWidth * 0.04);

  if (leftSpread <= eps && rightSpread <= eps) return "left";
  if (
    centerSpread <= eps &&
    centerSpread < leftSpread * 0.55 &&
    centerSpread < rightSpread * 0.55
  ) {
    return "center";
  }
  if (rightSpread <= eps && rightSpread < leftSpread * 0.55) {
    return "right";
  }
  if (centerSpread < leftSpread * 0.5 && centerSpread < rightSpread * 0.5) {
    return "center";
  }
  if (rightSpread < leftSpread * 0.5) {
    return "right";
  }
  return "left";
}

export function computeMaxBoxExpansion(
  target: [number, number, number, number],
  others: [number, number, number, number][],
  edgeMargin = 0.015,
  gap = 0.008,
): BoxExpansion {
  const [x0, y0, x1, y1] = target;
  let maxX1 = Math.max(x1, 1 - edgeMargin);
  let maxY1 = Math.max(y1, 1 - edgeMargin);

  for (const o of others) {
    const vOverlap = Math.min(y1, o[3]) - Math.max(y0, o[1]) > -gap * 0.5;
    if (vOverlap && o[0] >= x1 - 0.005) {
      maxX1 = Math.min(maxX1, o[0] - gap);
    }
    const hOverlap = Math.min(x1, o[2]) - Math.max(x0, o[0]) > -gap * 0.5;
    if (hOverlap && o[1] >= y1 - 0.005) {
      maxY1 = Math.min(maxY1, o[1] - gap);
    }
  }

  return {
    maxX1: Math.max(x1, maxX1),
    maxY1: Math.max(y1, maxY1),
  };
}
