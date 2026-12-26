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

export interface EraseGradientResult {
  backgroundCss: string;
  isGradient: boolean;
  startColor: RGB;
  endColor: RGB;
  midColor: RGB;
  complex: boolean;
}

export interface EraseBlock {
  box: [number, number, number, number];
  quad?: [[number, number], [number, number], [number, number], [number, number]];
  angle: number;
  sourceIndices: number[];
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

function rgbDist(a: RGB, b: RGB): number {
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function medianColor(samples: RGB[]): RGB | null {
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

  // Compute outward unit normals for top (p0->p1), right (p1->p2), bottom (p2->p3), left (p3->p0).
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

  // Sample strictly outside the text box so glyph strokes never contaminate edge colors.
  const dOut = [2, 3, 5];

  // Left and right edge strips (multiple vertical points along the left/right edges).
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

  // Horizontal stations across top and bottom edges (rejecting 1px borders via median).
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

  // Smooth endpoint anchoring: trust leftEdge/rightEdge strongly if they sit cleanly near top/bottom edge.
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

  // Guard: when a line grazes a border/icon on one end (e.g. a sharp single-station outlier while
  // the rest is solid), compute spread against overall median so solid backgrounds stay solid.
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

  // Uniform background -> degenerate to solid rgb().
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

  // Check if vertical gradient is significantly stronger than horizontal gradient.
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
    };
  }

  // If both horizontal AND vertical gradients are strong (e.g. diagonal sky gradient like 04),
  // layer a smooth vertical gradient tint using top/bottom medians over the horizontal stops?
  // Note: keeping strictly opaque linear-gradient(90deg, ...) stops ensures zero ghost bleed-through!
  const stopList = stationColors
    .map((c, idx) => {
      const pct = Math.round((idx / (stationColors.length - 1)) * 100);
      return `${toRgbCss(c)} ${pct}%`;
    })
    .join(", ");

  let backgroundCss = `linear-gradient(90deg, ${stopList})`;
  if (vertDist > 12 && horizDist > 8 && topMed && bottomMed) {
    // Diagonal 2D blend: top-half subtle top tint fading into bottom-half bottom tint over opaque horizontal base.
    backgroundCss = `linear-gradient(180deg, ${toRgbaCss(topMed, 0.32)} 0%, rgba(0, 0, 0, 0) 50%, ${toRgbaCss(bottomMed, 0.32)} 100%), ${backgroundCss}`;
  }

  return {
    backgroundCss,
    isGradient: true,
    startColor,
    endColor,
    midColor,
    complex,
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

/**
 * Detect whether a single-line text label sits symmetrically centered inside a bounded UI container
 * (such as a colored button or pill) by scanning horizontally left and right until pixel color
 * diverges sharply from the sampled background color.
 */
export function isCenteredInContainer(
  buf: PixelBuffer,
  line: OverlayLineGeom,
  bgColor?: RGB,
  colorThreshold = 28,
): boolean {
  if (buf.width <= 0 || buf.height <= 0 || buf.data.length === 0) return false;
  const x0 = Math.round(clamp01(line.box[0]) * buf.width);
  const y0 = Math.round(clamp01(line.box[1]) * buf.height);
  const x1 = Math.round(clamp01(line.box[2]) * buf.width);
  const y1 = Math.round(clamp01(line.box[3]) * buf.height);
  const lineH = Math.max(1, y1 - y0);
  if (x1 <= x0 || lineH < 4) return false;

  const midY = (y0 + y1) * 0.5;
  const probeYs = [
    Math.round(midY - lineH * 0.22),
    Math.round(midY),
    Math.round(midY + lineH * 0.22),
  ].filter((y) => y >= 0 && y < buf.height);
  if (probeYs.length === 0) return false;

  const refBg = bgColor || sampleLineColors(buf, line).background;
  // Allow up to 2.5x line height so padded buttons (e.g. short labels like "Approve") are recognized,
  // while still rejecting wide banners/page containers.
  const maxScan = Math.max(4, Math.round(lineH * 2.5));

  const scan = (startX: number, dir: -1 | 1): number => {
    const stepBack = 3;
    for (let d = 1; d <= maxScan; d++) {
      const x = startX + dir * d;
      if (x < 0 || x >= buf.width) return -1;
      const prevX = Math.max(0, Math.min(buf.width - 1, x - dir * stepBack));
      let hitCount = 0;
      for (const y of probeYs) {
        const px = readPixel(buf, x, y);
        const prev = readPixel(buf, prevX, y);
        if (
          px &&
          prev &&
          // Require both deviation from background AND a real sharp edge step so smooth gradients
          // don't falsely trigger container centering.
          rgbDist(px, refBg) > colorThreshold &&
          rgbDist(px, prev) > 20
        ) {
          hitCount++;
        }
      }
      if (hitCount >= Math.ceil(probeYs.length * 0.67)) {
        return d;
      }
    }
    return -1;
  };

  const leftDist = scan(x0, -1);
  const rightDist = scan(x1, 1);
  if (leftDist < 0 || rightDist < 0) return false;
  const maxSide = Math.max(leftDist, rightDist);
  if (maxSide === 0) return false;
  return Math.abs(leftDist - rightDist) / maxSide <= 0.3;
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
  const maxCount = sorted[0].count;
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
  pixelBuffer?: PixelBuffer | null,
  bgColor?: RGB,
): OverlayAlign {
  if (lines.length === 0) return "left";

  if (lines.length === 1) {
    if (pixelBuffer && isCenteredInContainer(pixelBuffer, lines[0], bgColor)) {
      return "center";
    }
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

export interface BoxExpansion {
  maxX1: number;
  maxY1: number;
}

/**
 * Group single-line sibling labels that have similar line height (<= 15% difference) and sit in
 * the same horizontal band (vertical center difference <= 0.5 * min line height).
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
      parent[x] = parent[parent[x]];
      x = parent[x];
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
      const a = singles[i];
      const b = singles[j];
      const maxH = Math.max(a.lineHeightPx, b.lineHeightPx);
      const minH = Math.min(a.lineHeightPx, b.lineHeightPx);
      // Allow up to 30% height variance so Latin words without descenders (e.g. "Approve", "Healthy")
      // still group with same-row siblings containing descenders ("Publish", "Gateway").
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
    arr.push(singles[i].index);
  }
  return Array.from(buckets.values());
}

/**
 * Group single-line labels that form vertical columns (left edge or center x within 0.5 * minH,
 * similar height, and vertically adjacent within 4.5 * minH) and return smoothed majority-voted
 * font weights per index. Solo labels outside any column group keep their independent estimate.
 */
export function groupColumnLabelIndices(
  items: Omit<ColumnGroupItem, "weight">[],
): number[][] {
  const singles = items.filter((it) => it.lineCount <= 1 && it.lineHeightPx > 0);
  if (singles.length === 0) return [];

  const parent = singles.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  // Sort top-to-bottom so adjacency check connects consecutive rows in the same column.
  const ordered = [...singles].sort((a, b) => a.centerYPx - b.centerYPx);
  const idxMap = new Map<number, number>();
  singles.forEach((it, i) => idxMap.set(it.index, i));

  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i];
    for (let j = i + 1; j < ordered.length; j++) {
      const b = ordered[j];
      const maxH = Math.max(a.lineHeightPx, b.lineHeightPx);
      const minH = Math.min(a.lineHeightPx, b.lineHeightPx);
      const dy = Math.abs(b.centerYPx - a.centerYPx);
      if (dy > 4.5 * minH) break;
      // Avoid merging distinct horizontal rows that happen to overlap vertically.
      if (dy < 0.7 * minH) continue;
      // Allow up to 22% height difference inside a column so body rows stay distinct from smaller headers.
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
    arr.push(singles[i].index);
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
 * foreground density inside a line's pixel region using an adaptive FWHM threshold (50% of
 * foreground-to-background color distance).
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

  // Scan middle band vertically to avoid top/bottom empty padding and edge borders.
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
