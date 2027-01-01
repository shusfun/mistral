import { computeMaxBoxExpansion } from "./geometry";
import { LINE_HEIGHT_RATIO } from "./types";

export function computeEffectiveOverlayScale(
  stageWidth: number,
  naturalWidth: number | undefined,
  referenceScale = 1,
): number {
  const safeRef = Number.isFinite(referenceScale) && referenceScale > 0 ? referenceScale : 1;
  const safeStage = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : 0;
  const safeNatural =
    typeof naturalWidth === "number" && Number.isFinite(naturalWidth) && naturalWidth > 0
      ? naturalWidth
      : 0;
  const displayScale = safeStage > 0 && safeNatural > 0 ? Math.min(1, safeStage / safeNatural) : 1;
  return displayScale * safeRef;
}

export function computeOverlayMinFontPx(
  estimatedSourcePx: number,
  stageWidth: number,
  naturalWidth: number | undefined,
  referenceScale = 1,
  minFontRatio = 0.7,
  minFontPx = 10,
): number {
  const safeEstimated = Number.isFinite(estimatedSourcePx) && estimatedSourcePx > 0 ? estimatedSourcePx : 0;
  const effectiveScale = computeEffectiveOverlayScale(stageWidth, naturalWidth, referenceScale);
  return Math.max(safeEstimated * minFontRatio, Math.max(4, minFontPx * effectiveScale));
}

export interface SegmentBoxPlanInput {
  box: [number, number, number, number];
  siblingBoxes: [number, number, number, number][];
  origW: number;
  origH: number;
  stageW: number;
  stageH: number;
  angle: number;
  singleLine: boolean;
  startFont: number;
  minFont: number;
  naturalFitFont: number;
  groupFontSize?: number;
  fitsIn: (widthPx: number, heightPx: number, fontPx: number, nowrap?: boolean) => boolean;
}

export interface SegmentBoxPlan {
  finalW: number;
  finalH: number;
  finalFont: number;
  renderNowrap: boolean;
  didTruncate: boolean;
  centeredSingleLine: boolean;
  lineHeightPx: number;
}

export function searchNaturalSingleLineFont(
  origW: number,
  origH: number,
  stageW: number,
  box: [number, number, number, number],
  siblingBoxes: [number, number, number, number][],
  align: "left" | "center" | "right",
  angle: number,
  startFont: number,
  minFont: number,
  fitsIn: (widthPx: number, heightPx: number, fontPx: number, nowrap?: boolean) => boolean,
): number {
  const measureW =
    align === "center" || angle !== 0
      ? origW
      : (() => {
          const exp = computeMaxBoxExpansion(box, siblingBoxes);
          const maxRightW = (exp.maxX1 - box[0]) * stageW;
          return Math.max(origW, Math.min(maxRightW, origW * 1.5));
        })();
  if (fitsIn(measureW, origH, startFont, true)) {
    return startFont;
  }
  if (!fitsIn(measureW, origH, minFont, true)) {
    return minFont;
  }
  let lo = minFont;
  let hi = startFont;
  for (let i = 0; i < 10 && hi - lo > 0.2; i++) {
    const mid = (lo + hi) * 0.5;
    if (fitsIn(measureW, origH, mid, true)) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function computeSegmentBoxPlan(input: SegmentBoxPlanInput): SegmentBoxPlan {
  const {
    box,
    siblingBoxes,
    origW,
    origH,
    stageW,
    stageH,
    angle,
    singleLine,
    startFont,
    minFont,
    naturalFitFont,
    groupFontSize,
    fitsIn,
  } = input;

  let finalW = origW;
  let finalH = origH;
  let finalFont = startFont;
  let renderNowrap = false;
  let didTruncate = false;

  if (singleLine && typeof groupFontSize === "number" && Number.isFinite(groupFontSize)) {
    const targetFont = Math.max(minFont, groupFontSize);
    finalFont = targetFont;
    renderNowrap = true;
    if (!fitsIn(origW, origH, targetFont, true) && angle === 0) {
      const expRight = computeMaxBoxExpansion(box, siblingBoxes);
      const maxRightW = (expRight.maxX1 - box[0]) * stageW;
      if (maxRightW > origW + 1 && fitsIn(maxRightW, origH, targetFont, true)) {
        let lo = origW;
        let hi = maxRightW;
        for (let i = 0; i < 8 && hi - lo > 2; i++) {
          const mid = (lo + hi) * 0.5;
          if (fitsIn(mid, origH, targetFont, true)) hi = mid;
          else lo = mid;
        }
        finalW = hi;
      } else {
        finalW = maxRightW > origW + 1 ? maxRightW : origW;
        didTruncate = !fitsIn(finalW, origH, targetFont, true);
      }
    } else if (angle !== 0) {
      didTruncate = !fitsIn(origW, origH, targetFont, true);
    }
  } else if (singleLine && fitsIn(origW, origH, startFont, true)) {
    finalFont = startFont;
    renderNowrap = true;
  } else if (singleLine && fitsIn(origW, origH, minFont, true)) {
    finalFont = naturalFitFont;
    renderNowrap = true;
  } else if (fitsIn(origW, origH, startFont)) {
    finalFont = startFont;
  } else if (fitsIn(origW, origH, minFont)) {
    let lo = minFont;
    let hi = startFont;
    for (let i = 0; i < 10 && hi - lo > 0.2; i++) {
      const mid = (lo + hi) * 0.5;
      if (fitsIn(origW, origH, mid)) lo = mid;
      else hi = mid;
    }
    finalFont = lo;
  } else {
    finalFont = minFont;
    if (angle === 0) {
      const expRight = computeMaxBoxExpansion(box, siblingBoxes);
      const maxRightW = (expRight.maxX1 - box[0]) * stageW;
      const maxBottomFor = (widthPx: number) => {
        const expanded: [number, number, number, number] = [
          box[0],
          box[1],
          Math.min(1, box[0] + widthPx / stageW),
          box[3],
        ];
        return (computeMaxBoxExpansion(expanded, siblingBoxes).maxY1 - box[1]) * stageH;
      };
      const origMaxBottomH = maxBottomFor(origW);
      const rightMaxBottomH = maxBottomFor(maxRightW);
      const candidates = singleLine
        ? [
            { w: maxRightW, h: origH },
            { w: origW, h: origMaxBottomH },
            { w: maxRightW, h: rightMaxBottomH },
          ]
        : [
            { w: origW, h: origMaxBottomH },
            { w: maxRightW, h: origH },
            { w: maxRightW, h: rightMaxBottomH },
          ];
      let found = false;
      for (const cand of candidates) {
        if (cand.w <= origW + 1 && cand.h <= origH + 1) continue;
        const tryNowrap = singleLine && cand.h <= origH + 1;
        if (fitsIn(cand.w, cand.h, minFont, tryNowrap)) {
          let bestW = cand.w;
          let bestH = cand.h;
          if (cand.w > origW + 1 && cand.h <= origH + 1) {
            let lo = origW;
            let hi = cand.w;
            for (let i = 0; i < 8 && hi - lo > 2; i++) {
              const mid = (lo + hi) * 0.5;
              if (fitsIn(mid, origH, minFont, tryNowrap)) hi = mid;
              else lo = mid;
            }
            bestW = hi;
          } else if (cand.h > origH + 1 && cand.w <= origW + 1) {
            let lo = origH;
            let hi = cand.h;
            for (let i = 0; i < 8 && hi - lo > 2; i++) {
              const mid = (lo + hi) * 0.5;
              if (fitsIn(origW, mid, minFont)) hi = mid;
              else lo = mid;
            }
            bestH = hi;
          }
          finalW = bestW;
          finalH = bestH;
          renderNowrap = tryNowrap;
          found = true;
          break;
        }
      }
      if (!found) {
        finalW = Math.max(origW, singleLine ? maxRightW : origW);
        finalH = Math.max(origH, maxBottomFor(finalW));
        if (!fitsIn(finalW, finalH, minFont) && maxRightW > finalW + 1) {
          finalW = maxRightW;
          finalH = Math.max(origH, rightMaxBottomH);
        }
        didTruncate = !fitsIn(finalW, finalH, minFont);
      }
    } else {
      didTruncate = true;
    }
  }

  const centeredSingleLine = singleLine && (renderNowrap || finalH <= origH + 4);
  const lineHeightPx = centeredSingleLine ? finalFont * 1.1 : finalFont * LINE_HEIGHT_RATIO;

  return {
    finalW,
    finalH,
    finalFont,
    renderNowrap,
    didTruncate,
    centeredSingleLine,
    lineHeightPx,
  };
}
