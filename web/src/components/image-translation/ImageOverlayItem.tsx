import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  defaultSampledColors,
  sampleParagraphColors,
  toRgbCss,
  type OverlayLineGeom,
} from "../../image-overlay-color";
import {
  bilinearAverageColor,
  buildOverlayFillRects,
  finalizeOverlayFrame,
  getBilinearDataUrl,
  resolveOpaqueOverlayBg,
  sampleBilinearFillForQuad,
  sampleBilinearFillFromBuffer,
  type BilinearFillResult,
} from "../../image-overlay-erase";
import {
  computeOrientedRect,
  estimateLineHeightPx,
  getParagraphAngleRad,
  inferParagraphAlignment,
  lineToPixelQuad,
  median,
} from "../../image-overlay-geometry";
import { estimateFontWeight } from "../../image-overlay-grouping";
import { wrapOverlayTextLines } from "../../image-overlay-wrap";
import {
  computeEffectiveOverlayScale,
  computeOverlayMinFontPx,
} from "../../translate-input";
import {
  computeSegmentBoxPlan,
  searchNaturalSingleLineFont,
} from "./overlay-layout";
import {
  LINE_HEIGHT_RATIO,
  MIN_FONT_PX,
  MIN_FONT_RATIO,
  SOURCE_FONT_SCALE,
  type OverlaySegmentProps,
} from "./types";

let sharedMeasureCanvas: HTMLCanvasElement | null = null;

function createDomTextMeasurer(fontWeight: number, fontFamily: string) {
  let ctx: CanvasRenderingContext2D | null = null;
  if (typeof document !== "undefined") {
    if (!sharedMeasureCanvas) {
      sharedMeasureCanvas = document.createElement("canvas");
    }
    ctx = sharedMeasureCanvas.getContext("2d");
  }
  return (fontPx: number) => {
    if (!ctx) {
      return (s: string) => Array.from(s).length * fontPx * 0.65;
    }
    ctx.font = `${fontWeight} ${fontPx}px ${fontFamily}`;
    return (s: string) => ctx!.measureText(s).width;
  };
}

function applyOverlayBackground(
  frame: HTMLDivElement,
  bilinearFill: BilinearFillResult | undefined,
  fallbackBgCss: string,
): void {
  if (bilinearFill?.kind === "bilinear") {
    const dataUrl = getBilinearDataUrl(
      bilinearFill.tl,
      bilinearFill.tr,
      bilinearFill.bl,
      bilinearFill.br,
    );
    frame.style.setProperty("--mg-overlay-bg", toRgbCss(bilinearAverageColor(bilinearFill)));
    if (dataUrl) {
      frame.style.setProperty("--mg-overlay-bg-image", `url("${dataUrl}")`);
      return;
    }
  } else if (bilinearFill?.kind === "solid") {
    frame.style.setProperty("--mg-overlay-bg", toRgbCss(bilinearFill.color));
    frame.style.removeProperty("--mg-overlay-bg-image");
    return;
  }
  frame.style.setProperty("--mg-overlay-bg", fallbackBgCss);
  frame.style.removeProperty("--mg-overlay-bg-image");
}

export function ImageTranslation({
  box,
  lines,
  text,
  sourceLines,
  index,
  siblingBoxes,
  pixelBuffer,
  erasedBuffer,
  originalErased = false,
  naturalWidth,
  stageSize,
  referenceScale = 1,
  lang,
  groupFontSize,
  groupCenterYPx,
  columnFontWeight,
  onReportMetrics,
  onPointerDownSegment,
}: OverlaySegmentProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);

  const effectiveLines: OverlayLineGeom[] = useMemo(
    () => (lines && lines.length > 0 ? lines : [{ box }]),
    [lines, box],
  );

  const sampled = useMemo(() => {
    if (!pixelBuffer) {
      const def = defaultSampledColors();
      return { paragraph: def, perLine: effectiveLines.map(() => def) };
    }
    return sampleParagraphColors(pixelBuffer, effectiveLines, box);
  }, [pixelBuffer, effectiveLines, box]);

  // Always use an opaque fill color covering the full draw box so original text cannot bleed through.
  const opaqueBgCss = useMemo(
    () => resolveOpaqueOverlayBg(sampled.paragraph.background),
    [sampled.paragraph.background],
  );

  const stageW = stageSize.width || pixelBuffer?.width || 1000;
  const stageH = stageSize.height || pixelBuffer?.height || 600;
  const effectiveScale = computeEffectiveOverlayScale(
    stageW,
    naturalWidth || pixelBuffer?.width,
    referenceScale,
  );
  const padX = Math.max(1, Math.round(3 * effectiveScale));
  const padY = Math.max(1, Math.round(2 * effectiveScale));

  const paraAngle = useMemo(
    () => getParagraphAngleRad(effectiveLines, stageW, stageH),
    [effectiveLines, stageW, stageH],
  );

  const align = useMemo(
    () =>
      inferParagraphAlignment(
        effectiveLines,
        stageW,
        stageH,
        pixelBuffer,
        sampled.paragraph.background,
      ),
    [effectiveLines, stageW, stageH, pixelBuffer, sampled.paragraph.background],
  );

  const paraOriented = useMemo(() => {
    if (paraAngle === 0) return null;
    const quads = effectiveLines.map((ln) => lineToPixelQuad(ln, stageW, stageH));
    return computeOrientedRect(quads, paraAngle, stageW, stageH);
  }, [effectiveLines, paraAngle, stageW, stageH]);

  const singleLine = effectiveLines.length <= 1;

  const estimatedWeight = useMemo<400 | 600 | 700>(() => {
    if (!pixelBuffer) return 400;
    return estimateFontWeight(
      pixelBuffer,
      effectiveLines[0],
      sampled.paragraph.background,
      sampled.paragraph.text,
    ).weight;
  }, [pixelBuffer, effectiveLines, sampled.paragraph.background, sampled.paragraph.text]);

  const appliedFontWeight = columnFontWeight ?? estimatedWeight;

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const label = labelRef.current;
    if (!frame || !label || stageSize.width <= 0 || stageSize.height <= 0) {
      return;
    }

    const w = stageSize.width;
    const h = stageSize.height;
    const origW = paraOriented ? paraOriented.wPx : (box[2] - box[0]) * w;
    const origH = paraOriented ? paraOriented.hPx : (box[3] - box[1]) * h;

    const lineHeights = effectiveLines.map((ln) => estimateLineHeightPx(ln, w, h));
    const medLineH = median(lineHeights) || origH / Math.max(1, sourceLines);
    const estimatedSource = medLineH * SOURCE_FONT_SCALE;
    const minFont = computeOverlayMinFontPx(
      estimatedSource,
      w,
      naturalWidth || pixelBuffer?.width,
      referenceScale,
      MIN_FONT_RATIO,
      MIN_FONT_PX,
    );
    const startFont = Math.max(minFont, estimatedSource);

    const fontFamily =
      (typeof window !== "undefined"
        ? window.getComputedStyle(label).fontFamily
        : "") || '"Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    const makeMeasure = createDomTextMeasurer(appliedFontWeight, fontFamily);

    label.style.fontWeight = String(appliedFontWeight);
    label.style.wordBreak = "keep-all";
    label.style.lineBreak = "strict";

    const applySize = (widthPx: number, heightPx: number, fontPx: number, nowrap = false) => {
      frame.style.width = `${widthPx}px`;
      frame.style.height = `${heightPx}px`;
      label.style.fontSize = `${fontPx}px`;
      label.style.display = "block";
      label.style.whiteSpace = nowrap ? "nowrap" : "pre-wrap";
      label.style.webkitLineClamp = "";
      label.style.webkitBoxOrient = "";
      label.style.overflow = "visible";
      label.style.textOverflow = "clip";
      if (nowrap) {
        label.textContent = text;
      } else {
        const availW = Math.max(1, widthPx - padX * 2);
        const measure = makeMeasure(fontPx);
        label.textContent = wrapOverlayTextLines(text, availW, measure, lang).join("\n");
      }
    };

    const fitsIn = (widthPx: number, heightPx: number, fontPx: number, nowrap = false) => {
      applySize(widthPx, heightPx, fontPx, nowrap);
      const vPad = nowrap ? 0 : padY * 2;
      const availW = Math.max(1, widthPx - padX * 2);
      const availH = Math.max(1, heightPx - vPad);
      return label.offsetHeight <= availH + 1 && label.scrollWidth <= availW + 1;
    };

    const naturalFitFont = singleLine
      ? searchNaturalSingleLineFont(
          origW,
          origH,
          w,
          box,
          siblingBoxes,
          align,
          paraAngle,
          startFont,
          minFont,
          fitsIn,
        )
      : startFont;

    if (singleLine) {
      onReportMetrics?.(index, {
        fitFont: Number(naturalFitFont.toFixed(2)),
        minFont: Number(minFont.toFixed(2)),
        weight: estimatedWeight,
        singleLine: true,
      });
    }

    const plan = computeSegmentBoxPlan({
      box,
      siblingBoxes,
      origW,
      origH,
      stageW: w,
      stageH: h,
      angle: paraAngle,
      singleLine,
      startFont,
      minFont,
      naturalFitFont,
      groupFontSize,
      fitsIn,
    });

    const finalAvailW = Math.max(1, plan.finalW - padX * 2);
    const finalMeasure = makeMeasure(plan.finalFont);
    const finalLines = plan.renderNowrap
      ? [text]
      : wrapOverlayTextLines(text, finalAvailW, finalMeasure, lang);
    const finalText = finalLines.join("\n");
    const maxLineW = finalLines.reduce((m, ln) => Math.max(m, finalMeasure(ln)), 0);
    const textHeight =
      plan.centeredSingleLine && finalLines.length === 1
        ? undefined
        : finalLines.length * plan.lineHeightPx;

    const sampleBuf = erasedBuffer ?? pixelBuffer;
    if (paraAngle === 0) {
      const origRect = {
        x: box[0] * w,
        y: box[1] * h,
        width: origW,
        height: origH,
      };
      const finalTop =
        plan.centeredSingleLine &&
        typeof groupCenterYPx === "number" &&
        Number.isFinite(groupCenterYPx)
          ? groupCenterYPx - plan.finalH * 0.5
          : box[1] * h;
      const finalRect = {
        x: box[0] * w,
        y: finalTop,
        width: plan.finalW,
        height: plan.finalH,
      };
      const [prelimRect] = buildOverlayFillRects([
        {
          index,
          origBox: origRect,
          finalBox: finalRect,
          angle: 0,
          fillColor: opaqueBgCss,
          backgroundColor: sampled.paragraph.background,
          textWidth: maxLineW,
          textHeight,
          padX,
          padY,
          align,
          originalErased,
        },
      ]);
      const avoidRects = sampleBuf
        ? siblingBoxes.map((b) => ({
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
          index,
          origBox: origRect,
          finalBox: finalRect,
          angle: 0,
          fillColor: opaqueBgCss,
          backgroundColor: sampled.paragraph.background,
          textWidth: maxLineW,
          textHeight,
          padX,
          padY,
          align,
          originalErased,
        },
      ]);
      const frameRect = finalizeOverlayFrame({
        candidate: finalRect,
        fillRect,
        originalErased,
      });
      frame.style.left = `${frameRect.x}px`;
      frame.style.top = `${frameRect.y}px`;
      frame.style.width = `${frameRect.width}px`;
      frame.style.height = `${frameRect.height}px`;
      applyOverlayBackground(frame, bilinearFill, fillRect.backgroundCss);
      frame.dataset.overflowed =
        frameRect.width > origW + 2 || frameRect.height > origH + 2 ? "true" : "false";
    } else {
      const avoidRects = sampleBuf
        ? siblingBoxes.map((b) => ({
            x: b[0] * sampleBuf.width,
            y: b[1] * sampleBuf.height,
            width: Math.max(0, (b[2] - b[0]) * sampleBuf.width),
            height: Math.max(0, (b[3] - b[1]) * sampleBuf.height),
          }))
        : [];
      const bilinearFill = sampleBuf
        ? sampleBilinearFillForQuad(
            sampleBuf,
            lineToPixelQuad(effectiveLines[0] ?? { box }, sampleBuf.width, sampleBuf.height),
            { avoidBoxes: avoidRects },
          )
        : undefined;
      const finalRect = { x: 0, y: 0, width: plan.finalW, height: plan.finalH };
      const [fillRect] = buildOverlayFillRects([
        {
          index,
          origBox: { x: 0, y: 0, width: origW, height: origH },
          finalBox: finalRect,
          angle: paraAngle,
          fillColor: opaqueBgCss,
          backgroundColor: sampled.paragraph.background,
          textWidth: maxLineW,
          textHeight,
          padX,
          padY,
          align,
          originalErased,
        },
      ]);
      const frameRect = finalizeOverlayFrame({
        candidate: finalRect,
        fillRect,
        originalErased,
      });
      frame.style.width = `${frameRect.width}px`;
      frame.style.height = `${frameRect.height}px`;
      applyOverlayBackground(frame, bilinearFill, fillRect.backgroundCss);
      frame.dataset.overflowed =
        frameRect.width > origW + 2 || frameRect.height > origH + 2 ? "true" : "false";
    }
    frame.style.padding = plan.centeredSingleLine ? `0 ${padX}px` : `${padY}px ${padX}px`;
    frame.style.display = "flex";
    frame.style.alignItems = plan.centeredSingleLine ? "center" : "flex-start";
    frame.style.justifyContent =
      align === "center" ? "center" : align === "right" ? "flex-end" : "flex-start";

    label.textContent = finalText;
    label.style.fontSize = `${plan.finalFont}px`;
    label.style.fontWeight = String(appliedFontWeight);
    label.style.lineHeight = plan.centeredSingleLine ? "1.1" : String(LINE_HEIGHT_RATIO);

    if (plan.didTruncate) {
      const availH = Math.max(1, plan.finalH - (plan.centeredSingleLine ? 0 : padY * 2));
      const maxLines = plan.renderNowrap
        ? 1
        : Math.max(1, Math.floor(availH / (plan.finalFont * LINE_HEIGHT_RATIO)));
      if (maxLines <= 1) {
        label.style.display = "block";
        label.style.whiteSpace = "nowrap";
        label.style.overflow = "hidden";
        label.style.textOverflow = "ellipsis";
        label.style.webkitLineClamp = "";
        label.style.webkitBoxOrient = "";
      } else {
        label.style.display = "-webkit-box";
        label.style.whiteSpace = "pre-wrap";
        label.style.overflow = "hidden";
        label.style.textOverflow = "ellipsis";
        label.style.webkitBoxOrient = "vertical";
        label.style.webkitLineClamp = String(maxLines);
      }
    } else {
      label.style.display = "block";
      label.style.whiteSpace = plan.renderNowrap ? "nowrap" : "pre-wrap";
      label.style.overflow = "visible";
      label.style.textOverflow = "clip";
      label.style.webkitLineClamp = "";
      label.style.webkitBoxOrient = "";
    }
    setTruncated(plan.didTruncate);
  }, [
    text,
    lang,
    box,
    effectiveLines,
    siblingBoxes,
    sourceLines,
    referenceScale,
    naturalWidth,
    pixelBuffer?.width,
    erasedBuffer,
    originalErased,
    stageSize.width,
    stageSize.height,
    paraAngle,
    paraOriented,
    singleLine,
    padX,
    padY,
    align,
    index,
    estimatedWeight,
    appliedFontWeight,
    groupFontSize,
    groupCenterYPx,
    onReportMetrics,
  ]);

  return (
    <div
      ref={frameRef}
      class="mg-image-overlay-box"
      data-overlay-index={index}
      title={truncated ? text : undefined}
      style={
        paraOriented
          ? {
              left: `${paraOriented.cx}%`,
              top: `${paraOriented.cy}%`,
              width: `${paraOriented.w}%`,
              height: `${paraOriented.h}%`,
              transform: `translate(-50%, -50%) rotate(${paraOriented.angle}rad)`,
              color: sampled.paragraph.textCss,
              textAlign: align,
              "--mg-overlay-bg": opaqueBgCss,
            }
          : {
              left: `${box[0] * 100}%`,
              top: `${box[1] * 100}%`,
              width: `${(box[2] - box[0]) * 100}%`,
              height: `${(box[3] - box[1]) * 100}%`,
              color: sampled.paragraph.textCss,
              textAlign: align,
              "--mg-overlay-bg": opaqueBgCss,
            }
      }
      onPointerDown={(event) => onPointerDownSegment?.(index, event)}
    >
      <span ref={labelRef} class="mg-image-overlay-label">
        {text}
      </span>
    </div>
  );
}
