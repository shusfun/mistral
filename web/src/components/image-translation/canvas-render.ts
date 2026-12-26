import {
  defaultSampledColors,
  sampleParagraphColors,
  toRgbCss,
  type OverlayLineGeom,
  type PixelBuffer,
} from "../../image-overlay-color";
import {
  bilinearAverageColor,
  buildOverlayFillRects,
  compositeInpaintBuffer,
  createBilinearTileCanvas,
  finalizeOverlayFrame,
  groupAdjacentEraseBlocks,
  resolveOpaqueOverlayBg,
  sampleBilinearFillForQuad,
  sampleBilinearFillFromBuffer,
  type BilinearFillResult,
  type OverlayFillRect,
  type PixelRect,
} from "../../image-overlay-erase";
import {
  computeOrientedRect,
  estimateLineHeightPx,
  getParagraphAngleRad,
  inferParagraphAlignment,
  lineToPixelQuad,
  median,
} from "../../image-overlay-geometry";
import {
  estimateFontWeight,
  groupSiblingLabelIndices,
  smoothColumnWeights,
} from "../../image-overlay-grouping";
import {
  inpaintPatchesToBuffer,
  type InpaintPatch,
} from "../../image-overlay-inpaint";
import {
  truncateOverlayLine,
  wrapOverlayTextLines,
} from "../../image-overlay-wrap";
import { computeOverlayMinFontPx } from "../../translate-input";
import {
  computeSegmentBoxPlan,
  searchNaturalSingleLineFont,
} from "./overlay-layout";
import {
  LINE_HEIGHT_RATIO,
  MAX_INPAINT_SIDE,
  MIN_FONT_PX,
  MIN_FONT_RATIO,
  SOURCE_FONT_SCALE,
  type ImageOverlay,
} from "./types";

function paintOverlayFillRect(
  ctx: CanvasRenderingContext2D,
  fillRect: OverlayFillRect,
  bilinearFill: BilinearFillResult | undefined,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  if (bilinearFill?.kind === "bilinear") {
    const tile = createBilinearTileCanvas(
      bilinearFill.tl,
      bilinearFill.tr,
      bilinearFill.bl,
      bilinearFill.br,
    );
    if (tile) {
      const prevSmoothing = ctx.imageSmoothingEnabled;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(tile, x, y, width, height);
      ctx.imageSmoothingEnabled = prevSmoothing;
      return;
    }
    ctx.fillStyle = toRgbCss(bilinearAverageColor(bilinearFill));
    ctx.fillRect(x, y, width, height);
    return;
  }
  ctx.fillStyle =
    bilinearFill?.kind === "solid" ? toRgbCss(bilinearFill.color) : fillRect.fillColor;
  ctx.fillRect(x, y, width, height);
}

export function buildInpaintPatches(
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

export async function renderTranslatedImageToCanvas(
  src: string,
  overlays: ImageOverlay[],
  lang?: string | null,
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

  let erasedBuffer: PixelBuffer | null = null;
  let originalErased = false;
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
        pctx.putImageData(
          new ImageData(new Uint8ClampedArray(rgba), pixelBuffer.width, pixelBuffer.height),
          0,
          0,
        );
        ctx.drawImage(patchCanvas, 0, 0, w, h);
        erasedBuffer = compositeInpaintBuffer(pixelBuffer, rgba);
        originalErased = true;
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
      : {
          paragraph: defaultSampledColors(),
          perLine: effectiveLines.map(() => defaultSampledColors()),
        };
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

  const singleItems = items.filter((it) => it.singleLine);
  const smoothedWeights =
    singleItems.length >= 2 ? smoothColumnWeights(singleItems) : {};

  const setCanvasFont = (fontPx: number, weight: 400 | 600 | 700) => {
    ctx.font = `${weight} ${fontPx}px ${fontFamily}`;
  };
  const measureText = (s: string) => ctx.measureText(s).width;

  const naturalFit = new Map<number, number>();
  for (const it of items) {
    if (!it.singleLine) continue;
    const appliedWeight = smoothedWeights[it.index] ?? it.weight;
    const fit = searchNaturalSingleLineFont(
      it.origW,
      it.origH,
      w,
      it.ov.box,
      it.siblingBoxes,
      it.align,
      it.angle,
      it.startFont,
      it.minFont,
      (widthPx, heightPx, fontPx, nowrap = false) => {
        setCanvasFont(fontPx, appliedWeight);
        const availW = Math.max(1, widthPx - padX * 2);
        const availH = Math.max(1, heightPx - (nowrap ? 0 : padY * 2));
        return measureText(it.ov.text) <= availW + 1 && (!nowrap || fontPx * 1.1 <= availH + 1);
      },
    );
    naturalFit.set(it.index, fit);
  }

  const groupOverrides = new Map<number, { fontSize: number; centerYPx: number }>();
  if (items.length >= 2) {
    const rowGroups = groupSiblingLabelIndices(items).filter((g) => g.length >= 2);
    const byIdx = new Map(items.map((it) => [it.index, it]));
    for (const grp of rowGroups) {
      const groupMin = Math.max(...grp.map((i) => byIdx.get(i)!.minFont));
      const unifiedSize = Math.max(
        groupMin,
        Math.min(...grp.map((i) => naturalFit.get(i) ?? byIdx.get(i)!.minFont)),
      );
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
        return measureText(it.ov.text) <= availW + 1 && fontPx * 1.1 <= availH + 1;
      }
      const wrapped = wrapOverlayTextLines(it.ov.text, availW, measureText, lang);
      return wrapped.length * fontPx * LINE_HEIGHT_RATIO <= availH + 1;
    };

    const plan = computeSegmentBoxPlan({
      box: it.ov.box,
      siblingBoxes: it.siblingBoxes,
      origW: it.origW,
      origH: it.origH,
      stageW: w,
      stageH: h,
      angle: it.angle,
      singleLine: it.singleLine,
      startFont: it.startFont,
      minFont: it.minFont,
      naturalFitFont: naturalFit.get(it.index) ?? it.minFont,
      groupFontSize: grp?.fontSize,
      fitsIn,
    });

    setCanvasFont(plan.finalFont, appliedWeight);
    const availW = Math.max(1, plan.finalW - padX * 2);
    const availH = Math.max(1, plan.finalH - (plan.centeredSingleLine ? 0 : padY * 2));
    let linesToDraw = plan.renderNowrap
      ? [it.ov.text]
      : wrapOverlayTextLines(it.ov.text, availW, measureText, lang);
    if (plan.didTruncate) {
      const maxLines = plan.renderNowrap ? 1 : Math.max(1, Math.floor(availH / plan.lineHeightPx));
      if (linesToDraw.length > maxLines) {
        linesToDraw = linesToDraw.slice(0, maxLines);
        linesToDraw[maxLines - 1] = truncateOverlayLine(linesToDraw[maxLines - 1], availW, measureText);
      } else if (plan.renderNowrap) {
        linesToDraw = [truncateOverlayLine(linesToDraw[0] || "", availW, measureText)];
      }
    }

    const opaqueBg = resolveOpaqueOverlayBg(it.sampled.paragraph.background);
    const maxLineW = linesToDraw.reduce((m, ln) => Math.max(m, measureText(ln)), 0);
    const textHeight =
      plan.centeredSingleLine && linesToDraw.length === 1
        ? undefined
        : linesToDraw.length * plan.lineHeightPx;
    ctx.save();
    let originX = it.ov.box[0] * w;
    let originY =
      it.angle === 0 && plan.centeredSingleLine && grp
        ? grp.centerYPx - plan.finalH * 0.5
        : it.ov.box[1] * h;

    const sampleBuf = erasedBuffer ?? pixelBuffer;
    if (it.oriented) {
      ctx.translate(it.oriented.cxPx, it.oriented.cyPx);
      ctx.rotate(it.oriented.angle);
      const avoidRects = sampleBuf
        ? it.siblingBoxes.map((b) => ({
            x: b[0] * sampleBuf.width,
            y: b[1] * sampleBuf.height,
            width: Math.max(0, (b[2] - b[0]) * sampleBuf.width),
            height: Math.max(0, (b[3] - b[1]) * sampleBuf.height),
          }))
        : [];
      const bilinearFill = sampleBuf
        ? sampleBilinearFillForQuad(
            sampleBuf,
            lineToPixelQuad(it.ov.lines?.[0] ?? { box: it.ov.box }, sampleBuf.width, sampleBuf.height),
            { avoidBoxes: avoidRects },
          )
        : undefined;
      const finalRect: PixelRect = {
        x: -plan.finalW * 0.5,
        y: -plan.finalH * 0.5,
        width: plan.finalW,
        height: plan.finalH,
      };
      const [fillRect] = buildOverlayFillRects([
        {
          index: it.index,
          origBox: { x: -it.origW * 0.5, y: -it.origH * 0.5, width: it.origW, height: it.origH },
          finalBox: finalRect,
          angle: it.angle,
          fillColor: opaqueBg,
          backgroundColor: it.sampled.paragraph.background,
          textWidth: maxLineW,
          textHeight,
          padX,
          padY,
          align: it.align,
          originalErased,
        },
      ]);
      const frameRect = finalizeOverlayFrame({
        candidate: finalRect,
        fillRect,
        originalErased,
      });
      paintOverlayFillRect(ctx, fillRect, bilinearFill, frameRect.x, frameRect.y, frameRect.width, frameRect.height);
      originX = -plan.finalW * 0.5;
      originY = -plan.finalH * 0.5;
    } else {
      const origRect: PixelRect = {
        x: it.ov.box[0] * w,
        y: it.ov.box[1] * h,
        width: it.origW,
        height: it.origH,
      };
      const finalRect: PixelRect = {
        x: originX,
        y: originY,
        width: plan.finalW,
        height: plan.finalH,
      };
      const [prelimRect] = buildOverlayFillRects([
        {
          index: it.index,
          origBox: origRect,
          finalBox: finalRect,
          angle: it.angle,
          fillColor: opaqueBg,
          backgroundColor: it.sampled.paragraph.background,
          textWidth: maxLineW,
          textHeight,
          padX,
          padY,
          align: it.align,
          originalErased,
        },
      ]);
      const avoidRects = sampleBuf
        ? it.siblingBoxes.map((b) => ({
            x: b[0] * sampleBuf.width,
            y: b[1] * sampleBuf.height,
            width: Math.max(0, (b[2] - b[0]) * sampleBuf.width),
            height: Math.max(0, (b[3] - b[1]) * sampleBuf.height),
          }))
        : [];
      const bilinearFill =
        sampleBuf && prelimRect.width > 0 && prelimRect.height > 0
          ? sampleBilinearFillFromBuffer(
              sampleBuf,
              {
                x: (prelimRect.x / w) * sampleBuf.width,
                y: (prelimRect.y / h) * sampleBuf.height,
                width: (prelimRect.width / w) * sampleBuf.width,
                height: (prelimRect.height / h) * sampleBuf.height,
              },
              { avoidBoxes: avoidRects },
            )
          : undefined;
      const [fillRect] = buildOverlayFillRects([
        {
          index: it.index,
          origBox: origRect,
          finalBox: finalRect,
          angle: it.angle,
          fillColor: opaqueBg,
          backgroundColor: it.sampled.paragraph.background,
          textWidth: maxLineW,
          textHeight,
          padX,
          padY,
          align: it.align,
          originalErased,
        },
      ]);
      const frameRect = finalizeOverlayFrame({
        candidate: finalRect,
        fillRect,
        originalErased,
      });
      paintOverlayFillRect(ctx, fillRect, bilinearFill, frameRect.x, frameRect.y, frameRect.width, frameRect.height);
      ctx.translate(originX, originY);
      originX = 0;
      originY = 0;
    }

    ctx.fillStyle = it.sampled.paragraph.textCss;
    ctx.textBaseline = plan.centeredSingleLine ? "middle" : "top";
    ctx.textAlign =
      it.align === "center" ? "center" : it.align === "right" ? "right" : "left";
    const anchorX =
      it.align === "center"
        ? originX + plan.finalW * 0.5
        : it.align === "right"
          ? originX + plan.finalW - padX
          : originX + padX;
    if (plan.centeredSingleLine && linesToDraw.length === 1) {
      ctx.fillText(linesToDraw[0], anchorX, originY + plan.finalH * 0.5);
    } else {
      linesToDraw.forEach((ln, idx) => {
        ctx.fillText(ln, anchorX, originY + padY + idx * plan.lineHeightPx);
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
  lang?: string | null,
): Promise<void> {
  const canvas = await renderTranslatedImageToCanvas(src, overlays, lang);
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
