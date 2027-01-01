import {
  readPixel,
  rgbDist,
  sampleLineColors,
  type OverlayLineGeom,
  type PixelBuffer,
  type RGB,
} from "./color";

export type OverlayAlign = "left" | "center" | "right";

export interface BoxExpansion {
  maxX1: number;
  maxY1: number;
}

export interface OrientedRect {
  cx: number;
  cy: number;
  w: number;
  h: number;
  cxPx: number;
  cyPx: number;
  wPx: number;
  hPx: number;
  angle: number;
}

const ZERO_ANGLE_EPS = 0.008; // ~0.46 deg

export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const cp = [...values].sort((a, b) => a - b);
  const mid = Math.floor(cp.length / 2);
  return cp.length % 2 === 1 ? cp[mid]! : (cp[mid - 1]! + cp[mid]!) * 0.5;
}

export function lineToPixelQuad(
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

export function signedArea(quad: [number, number][]): number {
  let area = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i]!;
    const b = quad[(i + 1) % 4]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area * 0.5;
}

export function computeOrientedRect(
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

export function estimateLineHeightPx(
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

export function getParagraphAngleRad(
  lines: OverlayLineGeom[],
  imgWidth: number,
  imgHeight: number,
): number {
  if (lines.length === 0) return 0;
  const angle = median(lines.map((ln) => getLineAngleRad(ln, imgWidth, imgHeight)));
  return Math.abs(angle) < ZERO_ANGLE_EPS ? 0 : angle;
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

export function inferParagraphAlignment(
  lines: OverlayLineGeom[],
  imgWidth = 1,
  imgHeight = 1,
  pixelBuffer?: PixelBuffer | null,
  bgColor?: RGB,
): OverlayAlign {
  if (lines.length === 0) return "left";

  if (lines.length === 1) {
    const first = lines[0]!;
    if (pixelBuffer && isCenteredInContainer(pixelBuffer, first, bgColor)) {
      return "center";
    }
    const b = first.box;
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
