import type { OverlayLineGeom, PixelBuffer, RGB } from "./color";

export interface InpaintPatch {
  /** Normalized axis-aligned box [x0, y0, x1, y1]. */
  box: [number, number, number, number];
  /** Optional normalized 4-corner quad [[x,y]x4] for tilted patches. */
  quad?: [[number, number], [number, number], [number, number], [number, number]];
  /** Optional pixel-space rotation angle in radians. */
  angle?: number;
}

export interface InpaintOptions {
  /** Outward pixel padding around each patch before sampling the border ring. */
  pad?: number;
  /** Distances (in pixels) outside the patch boundary used for median border sampling. */
  sampleDistances?: number[];
  /** Half-window radius for 1D median denoising along each border strip. */
  denoiseRadius?: number;
  /** Optional feather width (in pixels) at the outer rim of each patch (0 = fully opaque). */
  featherPx?: number;
}

const DEFAULT_PAD = 2;
const DEFAULT_DISTANCES = [1, 2, 3];
const DEFAULT_DENOISE_RADIUS = 2;

function clampInt(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, Math.round(v)));
}

function clampByte(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(255, Math.round(v)));
}

function medianOf(values: number[]): number {
  const n = values.length;
  if (n === 0) return 0;
  values.sort((a, b) => a - b);
  const mid = n >> 1;
  return n & 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) * 0.5;
}

function sampleBilinear(buf: PixelBuffer, x: number, y: number): RGB {
  const cx = Math.max(0, Math.min(buf.width - 1, x));
  const cy = Math.max(0, Math.min(buf.height - 1, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(buf.width - 1, x0 + 1);
  const y1 = Math.min(buf.height - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;

  const i00 = (y0 * buf.width + x0) * 4;
  const i10 = (y0 * buf.width + x1) * 4;
  const i01 = (y1 * buf.width + x0) * 4;
  const i11 = (y1 * buf.width + x1) * 4;
  const d = buf.data;

  const lerp = (c: number) =>
    (d[i00 + c] ?? 0) * (1 - fx) * (1 - fy) +
    (d[i10 + c] ?? 0) * fx * (1 - fy) +
    (d[i01 + c] ?? 0) * (1 - fx) * fy +
    (d[i11 + c] ?? 0) * fx * fy;

  return { r: lerp(0), g: lerp(1), b: lerp(2) };
}

function sampleOuterMedian(
  buf: PixelBuffer,
  baseX: number,
  baseY: number,
  nx: number,
  ny: number,
  distances: number[],
): RGB {
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (const dist of distances) {
    const px = sampleBilinear(buf, baseX + nx * dist, baseY + ny * dist);
    rs.push(px.r);
    gs.push(px.g);
    bs.push(px.b);
  }
  return { r: medianOf(rs), g: medianOf(gs), b: medianOf(bs) };
}

/**
 * Small-radius 1D median denoising along a border strip.
 * Preserves linear ramps exactly while removing 1px dividers and glyph specks.
 */
function denoiseStrip(strip: RGB[], radius: number): RGB[] {
  const n = strip.length;
  if (n <= 2 || radius <= 0) return strip;
  const out: RGB[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(n - 1, i + radius);
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let j = lo; j <= hi; j++) {
      const sj = strip[j]!;
      rs.push(sj.r);
      gs.push(sj.g);
      bs.push(sj.b);
    }
    out[i] = { r: medianOf(rs), g: medianOf(gs), b: medianOf(bs) };
  }
  return out;
}

function coonsInterpolate(
  u: number,
  v: number,
  top: RGB,
  bottom: RGB,
  left: RGB,
  right: RGB,
  c00: RGB,
  c10: RGB,
  c01: RGB,
  c11: RGB,
): RGB {
  const u1 = 1 - u;
  const v1 = 1 - v;
  const ch = (k: "r" | "g" | "b") => {
    const horiz = v1 * top[k] + v * bottom[k];
    const vert = u1 * left[k] + u * right[k];
    const bilinear =
      u1 * v1 * c00[k] + u * v1 * c10[k] + u1 * v * c01[k] + u * v * c11[k];
    return clampByte(horiz + vert - bilinear);
  };
  return { r: ch("r"), g: ch("g"), b: ch("b") };
}

function avgColor(a: RGB, b: RGB): RGB {
  return {
    r: (a.r + b.r) * 0.5,
    g: (a.g + b.g) * 0.5,
    b: (a.b + b.b) * 0.5,
  };
}

function computePatchAlpha(
  lx: number,
  ly: number,
  w: number,
  h: number,
  featherPx: number,
): number {
  if (featherPx <= 0) return 255;
  const distEdge = Math.min(lx, ly, w - 1 - lx, h - 1 - ly);
  if (distEdge >= featherPx) return 255;
  return clampByte((Math.max(0, distEdge) / featherPx) * 255);
}

function inpaintAxisAlignedPatch(
  src: PixelBuffer,
  dst: Uint8ClampedArray,
  box: [number, number, number, number],
  opts: Required<InpaintOptions>,
): void {
  const x0 = clampInt(box[0] * src.width - opts.pad, 0, src.width - 1);
  const y0 = clampInt(box[1] * src.height - opts.pad, 0, src.height - 1);
  const x1 = clampInt(box[2] * src.width + opts.pad, x0, src.width - 1);
  const y1 = clampInt(box[3] * src.height + opts.pad, y0, src.height - 1);

  const pw = x1 - x0 + 1;
  const ph = y1 - y0 + 1;
  if (pw <= 0 || ph <= 0) return;

  const rawTop: RGB[] = new Array(pw);
  const rawBottom: RGB[] = new Array(pw);
  for (let ix = 0; ix < pw; ix++) {
    const x = x0 + ix;
    rawTop[ix] = sampleOuterMedian(src, x, y0, 0, -1, opts.sampleDistances);
    rawBottom[ix] = sampleOuterMedian(src, x, y1, 0, 1, opts.sampleDistances);
  }
  const rawLeft: RGB[] = new Array(ph);
  const rawRight: RGB[] = new Array(ph);
  for (let iy = 0; iy < ph; iy++) {
    const y = y0 + iy;
    rawLeft[iy] = sampleOuterMedian(src, x0, y, -1, 0, opts.sampleDistances);
    rawRight[iy] = sampleOuterMedian(src, x1, y, 1, 0, opts.sampleDistances);
  }

  const top = denoiseStrip(rawTop, opts.denoiseRadius);
  const bottom = denoiseStrip(rawBottom, opts.denoiseRadius);
  const left = denoiseStrip(rawLeft, opts.denoiseRadius);
  const right = denoiseStrip(rawRight, opts.denoiseRadius);

  const c00 = avgColor(top[0]!, left[0]!);
  const c10 = avgColor(top[pw - 1]!, right[0]!);
  const c01 = avgColor(bottom[0]!, left[ph - 1]!);
  const c11 = avgColor(bottom[pw - 1]!, right[ph - 1]!);

  const uDenom = pw > 1 ? pw - 1 : 1;
  const vDenom = ph > 1 ? ph - 1 : 1;

  for (let iy = 0; iy < ph; iy++) {
    const v = ph > 1 ? iy / vDenom : 0.5;
    const rowOff = (y0 + iy) * src.width;
    const lv = left[iy]!;
    const rv = right[iy]!;
    for (let ix = 0; ix < pw; ix++) {
      const u = pw > 1 ? ix / uDenom : 0.5;
      const col = coonsInterpolate(u, v, top[ix]!, bottom[ix]!, lv, rv, c00, c10, c01, c11);
      const a = computePatchAlpha(ix, iy, pw, ph, opts.featherPx);
      const outIdx = (rowOff + x0 + ix) * 4;
      if (a >= (dst[outIdx + 3] ?? 0)) {
        dst[outIdx] = col.r;
        dst[outIdx + 1] = col.g;
        dst[outIdx + 2] = col.b;
        dst[outIdx + 3] = a;
      }
    }
  }
}

function inpaintRotatedPatch(
  src: PixelBuffer,
  dst: Uint8ClampedArray,
  patch: InpaintPatch,
  angle: number,
  opts: Required<InpaintOptions>,
): void {
  const q = patch.quad;
  if (!q || q.length !== 4) {
    inpaintAxisAlignedPatch(src, dst, patch.box, opts);
    return;
  }

  const pts = q.map(([px, py]) => [px * src.width, py * src.height] as const);
  const cosN = Math.cos(-angle);
  const sinN = Math.sin(-angle);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const [x, y] of pts) {
    const u = x * cosN - y * sinN;
    const v = x * sinN + y * cosN;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  minU -= opts.pad;
  maxU += opts.pad;
  minV -= opts.pad;
  maxV += opts.pad;

  const pw = Math.max(1, Math.ceil(maxU - minU) + 1);
  const ph = Math.max(1, Math.ceil(maxV - minV) + 1);
  const cosP = Math.cos(angle);
  const sinP = Math.sin(angle);
  const toWorld = (u: number, v: number): [number, number] => [
    u * cosP - v * sinP,
    u * sinP + v * cosP,
  ];

  // Outward unit normals in world coordinates
  const nTop: [number, number] = [sinP, -cosP];
  const nBottom: [number, number] = [-sinP, cosP];
  const nLeft: [number, number] = [-cosP, -sinP];
  const nRight: [number, number] = [cosP, sinP];

  const rawTop: RGB[] = new Array(pw);
  const rawBottom: RGB[] = new Array(pw);
  for (let ix = 0; ix < pw; ix++) {
    const u = minU + ix;
    const [tx, ty] = toWorld(u, minV);
    const [bx, by] = toWorld(u, maxV);
    rawTop[ix] = sampleOuterMedian(src, tx, ty, nTop[0], nTop[1], opts.sampleDistances);
    rawBottom[ix] = sampleOuterMedian(src, bx, by, nBottom[0], nBottom[1], opts.sampleDistances);
  }

  const rawLeft: RGB[] = new Array(ph);
  const rawRight: RGB[] = new Array(ph);
  for (let iy = 0; iy < ph; iy++) {
    const v = minV + iy;
    const [lx, ly] = toWorld(minU, v);
    const [rx, ry] = toWorld(maxU, v);
    rawLeft[iy] = sampleOuterMedian(src, lx, ly, nLeft[0], nLeft[1], opts.sampleDistances);
    rawRight[iy] = sampleOuterMedian(src, rx, ry, nRight[0], nRight[1], opts.sampleDistances);
  }

  const top = denoiseStrip(rawTop, opts.denoiseRadius);
  const bottom = denoiseStrip(rawBottom, opts.denoiseRadius);
  const left = denoiseStrip(rawLeft, opts.denoiseRadius);
  const right = denoiseStrip(rawRight, opts.denoiseRadius);

  const c00 = avgColor(top[0]!, left[0]!);
  const c10 = avgColor(top[pw - 1]!, right[0]!);
  const c01 = avgColor(bottom[0]!, left[ph - 1]!);
  const c11 = avgColor(bottom[pw - 1]!, right[ph - 1]!);

  // Axis-aligned destination bounds in image coordinates
  const corners = [
    toWorld(minU, minV),
    toWorld(maxU, minV),
    toWorld(maxU, maxV),
    toWorld(minU, maxV),
  ];
  const bx0 = clampInt(Math.min(...corners.map((c) => c[0])) - 1, 0, src.width - 1);
  const bx1 = clampInt(Math.max(...corners.map((c) => c[0])) + 1, 0, src.width - 1);
  const by0 = clampInt(Math.min(...corners.map((c) => c[1])) - 1, 0, src.height - 1);
  const by1 = clampInt(Math.max(...corners.map((c) => c[1])) + 1, 0, src.height - 1);

  const uSpan = Math.max(1e-6, maxU - minU);
  const vSpan = Math.max(1e-6, maxV - minV);

  for (let wy = by0; wy <= by1; wy++) {
    const rowOff = wy * src.width;
    for (let wx = bx0; wx <= bx1; wx++) {
      const lu = wx * cosN - wy * sinN;
      const lv = wx * sinN + wy * cosN;
      if (lu < minU || lu > maxU || lv < minV || lv > maxV) continue;

      const u = (lu - minU) / uSpan;
      const v = (lv - minV) / vSpan;
      const ix = clampInt(u * (pw - 1), 0, pw - 1);
      const iy = clampInt(v * (ph - 1), 0, ph - 1);

      const col = coonsInterpolate(
        u,
        v,
        top[ix]!,
        bottom[ix]!,
        left[iy]!,
        right[iy]!,
        c00,
        c10,
        c01,
        c11,
      );
      const a = computePatchAlpha(lu - minU, lv - minV, maxU - minU, maxV - minV, opts.featherPx);
      const outIdx = (rowOff + wx) * 4;
      if (a >= (dst[outIdx + 3] ?? 0)) {
        dst[outIdx] = col.r;
        dst[outIdx + 1] = col.g;
        dst[outIdx + 2] = col.b;
        dst[outIdx + 3] = a;
      }
    }
  }
}

/**
 * Pure Coons-patch (transfinite interpolation) inpainter.
 * Takes source pixels and a list of erase patches; returns a transparent RGBA buffer containing
 * ONLY the seamlessly filled erase patches (alpha = 0 outside patches).
 */
export function inpaintPatchesToBuffer(
  src: PixelBuffer,
  patches: InpaintPatch[],
  options?: InpaintOptions,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(Math.max(0, src.width * src.height * 4));
  if (src.width <= 0 || src.height <= 0 || src.data.length === 0 || patches.length === 0) {
    return out;
  }
  const opts: Required<InpaintOptions> = {
    pad: options?.pad ?? DEFAULT_PAD,
    sampleDistances: options?.sampleDistances ?? DEFAULT_DISTANCES,
    denoiseRadius: options?.denoiseRadius ?? DEFAULT_DENOISE_RADIUS,
    featherPx: options?.featherPx ?? 0,
  };

  for (const patch of patches) {
    const angle = typeof patch.angle === "number" && Number.isFinite(patch.angle) ? patch.angle : 0;
    if (Math.abs(angle) >= 0.008 && patch.quad && patch.quad.length === 4) {
      inpaintRotatedPatch(src, out, patch, angle, opts);
    } else {
      inpaintAxisAlignedPatch(src, out, patch.box, opts);
    }
  }
  return out;
}

/** Convert an OverlayLineGeom (plus optional angle override) to an InpaintPatch. */
export function toInpaintPatch(line: OverlayLineGeom, angle?: number): InpaintPatch {
  return {
    box: line.box,
    quad: line.quad,
    angle: angle ?? line.angle,
  };
}
