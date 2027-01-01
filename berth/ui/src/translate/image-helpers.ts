import type { ImageOverlay } from "../image-overlay/types";
import type { TranslateSegmentResult } from "../types";

export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_OCR_SIDE = 4096;
export const ACCEPTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export interface CropRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

export interface NormalizedRect {
  readonly nx0: number;
  readonly ny0: number;
  readonly nx1: number;
  readonly ny1: number;
}

export const FULL_RECT: NormalizedRect = { nx0: 0, ny0: 0, nx1: 1, ny1: 1 };

export function normalizeCrop(crop: CropRect | null): NormalizedRect {
  if (!crop) return FULL_RECT;
  const nx0 = Math.max(0, Math.min(1, Math.min(crop.x0, crop.x1)));
  const ny0 = Math.max(0, Math.min(1, Math.min(crop.y0, crop.y1)));
  const nx1 = Math.max(0, Math.min(1, Math.max(crop.x0, crop.x1)));
  const ny1 = Math.max(0, Math.min(1, Math.max(crop.y0, crop.y1)));
  if (nx1 - nx0 < 0.02 || ny1 - ny0 < 0.02) return FULL_RECT;
  return { nx0, ny0, nx1, ny1 };
}

function remapBoxToFullImage(
  box: [number, number, number, number],
  rect: NormalizedRect,
): [number, number, number, number] {
  const rw = rect.nx1 - rect.nx0;
  const rh = rect.ny1 - rect.ny0;
  return [
    rect.nx0 + box[0] * rw,
    rect.ny0 + box[1] * rh,
    rect.nx0 + box[2] * rw,
    rect.ny0 + box[3] * rh,
  ];
}

export function buildImageOverlays(
  segments: readonly TranslateSegmentResult[],
  cropRect: NormalizedRect,
): ImageOverlay[] {
  const out: ImageOverlay[] = [];
  const rw = cropRect.nx1 - cropRect.nx0;
  const rh = cropRect.ny1 - cropRect.ny0;
  for (const seg of segments) {
    if (!seg.box || !seg.translation) continue;
    const remappedLines = seg.lines?.map((ln) => ({
      box: remapBoxToFullImage(ln.box, cropRect),
      quad: ln.quad
        ? ([
            [cropRect.nx0 + ln.quad[0][0] * rw, cropRect.ny0 + ln.quad[0][1] * rh],
            [cropRect.nx0 + ln.quad[1][0] * rw, cropRect.ny0 + ln.quad[1][1] * rh],
            [cropRect.nx0 + ln.quad[2][0] * rw, cropRect.ny0 + ln.quad[2][1] * rh],
            [cropRect.nx0 + ln.quad[3][0] * rw, cropRect.ny0 + ln.quad[3][1] * rh],
          ] as [[number, number], [number, number], [number, number], [number, number]])
        : undefined,
      angle: ln.angle,
    }));
    const rawLines = (seg.raw_source || seg.source).split(/\r?\n/).filter((l) => l.trim()).length;
    out.push({
      box: remapBoxToFullImage(seg.box, cropRect),
      lines: remappedLines,
      text: seg.translation,
      sourceLines: Math.max(1, rawLines),
    });
  }
  return out;
}

export async function prepareImageBlobForOcr(
  img: HTMLImageElement,
  rect: NormalizedRect,
): Promise<{ blob: Blob; ext: ".png" | ".jpg" }> {
  const sw = Math.max(1, Math.round((rect.nx1 - rect.nx0) * img.naturalWidth));
  const sh = Math.max(1, Math.round((rect.ny1 - rect.ny0) * img.naturalHeight));
  const scale = Math.min(1, MAX_OCR_SIDE / Math.max(sw, sh));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas_unavailable");
  ctx.drawImage(
    img,
    rect.nx0 * img.naturalWidth,
    rect.ny0 * img.naturalHeight,
    sw,
    sh,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  const toBlob = (type: string, quality?: number): Promise<Blob | null> =>
    new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, quality));
  const png = await toBlob("image/png");
  if (png && png.size <= MAX_IMAGE_BYTES) {
    return { blob: png, ext: ".png" };
  }
  const jpg = await toBlob("image/jpeg", 0.9);
  if (jpg && jpg.size <= MAX_IMAGE_BYTES) {
    return { blob: jpg, ext: ".jpg" };
  }
  throw new Error("image_too_large");
}
