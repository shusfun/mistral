import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import {
  Button,
  IconRefresh,
  IconSpinner,
  normalizeUiLang,
  toast,
} from "@shared/design-system";
import { estimateLineHeightPx, median } from "../../image-overlay-geometry";
import {
  groupSiblingLabelIndices,
  smoothColumnWeights,
} from "../../image-overlay-grouping";
import { deriveOverlayRenderState } from "../../image-overlay-wrap";
import { ImageTranslation } from "./ImageOverlayItem";
import {
  useHoldAltPeek,
  useImagePixelBuffer,
  useInpaintOverlayUrl,
} from "./hooks";
import {
  CLICK_MOVE_THRESHOLD_PX,
  COPY_BADGE_DURATION_MS,
  type ImageOverlayLayerProps,
  type OverlaySegmentMetrics,
} from "./types";

export function ImageOverlayLayer({
  src,
  overlays,
  active,
  referenceScale = 1,
  naturalWidth,
  lang,
  onError,
  onShowOriginal,
}: ImageOverlayLayerProps) {
  const layerRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [retryKey, setRetryKey] = useState(0);
  const [dismissedToOriginal, setDismissedToOriginal] = useState(false);
  const [copiedState, setCopiedState] = useState<{
    index: number;
    leftPct: number;
    topPct: number;
    below: boolean;
  } | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDownRef = useRef<{
    index: number;
    pointerId: number;
    x: number;
    y: number;
  } | null>(null);

  const en = normalizeUiLang(lang) === "en";
  const effectiveActive = active && !dismissedToOriginal;
  const hasOverlays = overlays.length > 0;

  useEffect(() => {
    setDismissedToOriginal(false);
  }, [active, src, overlays]);

  const pixelState = useImagePixelBuffer(
    effectiveActive && hasOverlays ? src : undefined,
    retryKey,
  );
  const resolvedNaturalWidth =
    naturalWidth || pixelState.naturalWidth || pixelState.buffer?.width || 0;
  const inpaintState = useInpaintOverlayUrl(
    pixelState.buffer,
    overlays,
    effectiveActive,
    retryKey,
  );
  const peeking = useHoldAltPeek(effectiveActive && hasOverlays);

  const renderState = deriveOverlayRenderState({
    active: effectiveActive,
    hasOverlays,
    loading:
      pixelState.status === "loading" ||
      (pixelState.status === "ready" && inpaintState.status === "loading"),
    ready:
      pixelState.status === "ready" &&
      (inpaintState.status === "ready" || inpaintState.status === "idle"),
    error: pixelState.status === "error" || inpaintState.status === "error",
  });

  const metricsRef = useRef(new Map<number, OverlaySegmentMetrics>());
  const [groupOverrides, setGroupOverrides] = useState<
    Record<number, { fontSize?: number; centerYPx?: number; fontWeight?: 400 | 600 | 700 }>
  >({});

  const labelItems = useMemo(() => {
    if (stageSize.width <= 0 || stageSize.height <= 0 || overlays.length === 0) {
      return [];
    }
    return overlays.map((ov, idx) => {
      const lns = ov.lines && ov.lines.length > 0 ? ov.lines : [{ box: ov.box }];
      const hPx =
        lns.length === 1
          ? estimateLineHeightPx(lns[0], stageSize.width, stageSize.height)
          : (ov.box[3] - ov.box[1]) * stageSize.height;
      return {
        index: idx,
        box: ov.box,
        lineCount: lns.length,
        lineHeightPx: hPx,
        leftXPx: ov.box[0] * stageSize.width,
        centerXPx: ((ov.box[0] + ov.box[2]) * 0.5) * stageSize.width,
        centerYPx: ((ov.box[1] + ov.box[3]) * 0.5) * stageSize.height,
      };
    });
  }, [overlays, stageSize.width, stageSize.height]);

  const siblingGroups = useMemo(
    () =>
      labelItems.length >= 2
        ? groupSiblingLabelIndices(labelItems).filter((g) => g.length >= 2)
        : ([] as number[][]),
    [labelItems],
  );

  useEffect(() => {
    metricsRef.current.clear();
    setGroupOverrides({});
  }, [overlays, src]);

  const handleReportMetrics = useMemo(
    () => (idx: number, metrics: OverlaySegmentMetrics) => {
      metricsRef.current.set(idx, metrics);
      if (labelItems.length === 0) return;

      const next: Record<
        number,
        { fontSize?: number; centerYPx?: number; fontWeight?: 400 | 600 | 700 }
      > = {};

      const byIndex = new Map(labelItems.map((it) => [it.index, it]));
      for (const group of siblingGroups) {
        const collected = group
          .map((i) => metricsRef.current.get(i))
          .filter((m): m is OverlaySegmentMetrics => Boolean(m));
        if (collected.length < group.length) continue;
        const groupMin = Math.max(...collected.map((m) => m.minFont));
        const unifiedSize = Number(
          Math.max(groupMin, Math.min(...collected.map((m) => m.fitFont))).toFixed(2),
        );
        const baselineY = Number(
          median(group.map((i) => byIndex.get(i)!.centerYPx)).toFixed(2),
        );
        for (const i of group) {
          next[i] = { ...(next[i] || {}), fontSize: unifiedSize, centerYPx: baselineY };
        }
      }

      const singleItems = labelItems.filter((it) => it.lineCount <= 1);
      const allSinglesReady = singleItems.every((it) => metricsRef.current.has(it.index));
      if (allSinglesReady && singleItems.length >= 2) {
        const colInputs = singleItems.map((it) => ({
          ...it,
          weight: metricsRef.current.get(it.index)!.weight,
        }));
        const smoothed = smoothColumnWeights(colInputs);
        for (const it of singleItems) {
          next[it.index] = {
            ...(next[it.index] || {}),
            fontWeight: smoothed[it.index],
          };
        }
      }

      if (Object.keys(next).length === 0) return;
      setGroupOverrides((prev) => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(next);
        if (prevKeys.length === nextKeys.length) {
          let same = true;
          for (const k of nextKeys) {
            const p = prev[Number(k)];
            const n = next[Number(k)];
            if (
              !p ||
              Math.abs((p.fontSize ?? -1) - (n.fontSize ?? -1)) > 0.15 ||
              Math.abs((p.centerYPx ?? -1) - (n.centerYPx ?? -1)) > 0.25 ||
              p.fontWeight !== n.fontWeight
            ) {
              same = false;
              break;
            }
          }
          if (same) return prev;
        }
        return next;
      });
    },
    [labelItems, siblingGroups],
  );

  useLayoutEffect(() => {
    const el = layerRef.current;
    if (!el) return;
    const measure = () => {
      setStageSize({ width: el.clientWidth, height: el.clientHeight });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [effectiveActive, hasOverlays, renderState.status]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const onPointerUp = (event: PointerEvent) => {
      const start = pointerDownRef.current;
      if (!start || start.pointerId !== event.pointerId) return;
      pointerDownRef.current = null;
      const dist = Math.hypot(event.clientX - start.x, event.clientY - start.y);
      if (dist >= CLICK_MOVE_THRESHOLD_PX) return;
      const target = overlays[start.index];
      if (!target?.text) return;
      void (async () => {
        try {
          await navigator.clipboard.writeText(target.text);
          const b = target.box;
          const topPct = b[1] * 100;
          const below = topPct < 10;
          setCopiedState({
            index: start.index,
            leftPct: Math.min(92, Math.max(8, ((b[0] + b[2]) * 0.5) * 100)),
            topPct: below ? Math.min(96, b[3] * 100) : Math.max(4, topPct),
            below,
          });
          if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
          copyTimerRef.current = setTimeout(() => {
            copyTimerRef.current = null;
            setCopiedState(null);
          }, COPY_BADGE_DURATION_MS);
        } catch {
          const msg = en ? "Copy failed." : "复制失败。";
          if (onError) onError(msg);
          else toast(msg, "error");
        }
      })();
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (pointerDownRef.current?.pointerId === event.pointerId) {
        pointerDownRef.current = null;
      }
    };
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    return () => {
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    };
  }, [overlays, en, onError]);

  const handleSegmentPointerDown = (index: number, event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary || peeking) return;
    pointerDownRef.current = {
      index,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
  };

  const handleShowOriginal = () => {
    if (onShowOriginal) onShowOriginal();
    else setDismissedToOriginal(true);
  };

  const handleRetry = () => {
    setDismissedToOriginal(false);
    setRetryKey((k) => k + 1);
  };

  if (!effectiveActive || !hasOverlays) return null;

  return (
    <>
      <div
        ref={layerRef}
        class="mg-image-overlay-layer"
        data-peeking={peeking ? "true" : undefined}
        data-render-status={renderState.status}
        aria-hidden={renderState.status === "ready" ? "true" : undefined}
      >
        {renderState.status === "ready" && inpaintState.url && (
          <img
            class="mg-image-inpaint-layer"
            src={inpaintState.url}
            alt=""
            draggable={false}
          />
        )}
        {renderState.status === "ready" &&
          overlays.map((overlay, index) => (
            <ImageTranslation
              key={index}
              {...overlay}
              index={index}
              siblingBoxes={overlays
                .filter((_, i) => i !== index)
                .map((o) => o.box)}
              pixelBuffer={pixelState.buffer}
              erasedBuffer={inpaintState.buffer}
              originalErased={inpaintState.status === "ready" && Boolean(inpaintState.url)}
              naturalWidth={resolvedNaturalWidth}
              stageSize={stageSize}
              referenceScale={referenceScale}
              lang={lang}
              groupFontSize={groupOverrides[index]?.fontSize}
              groupCenterYPx={groupOverrides[index]?.centerYPx}
              columnFontWeight={groupOverrides[index]?.fontWeight}
              onReportMetrics={handleReportMetrics}
              onPointerDownSegment={handleSegmentPointerDown}
            />
          ))}
        {renderState.status === "rendering" && (
          <div class="mg-image-overlay-status" role="status" aria-live="polite">
            <IconSpinner size={16} />
            <span>{en ? "Generating translated image…" : "正在生成译图…"}</span>
          </div>
        )}
        {renderState.status === "error" && (
          <div class="mg-image-overlay-error" role="alert">
            <p class="mg-image-overlay-error-text">
              {en
                ? "Could not generate the translated image."
                : "无法生成译图。"}
            </p>
            <div class="mg-image-overlay-error-actions">
              {renderState.actions.includes("show-original") && (
                <Button size="sm" variant="secondary" onClick={handleShowOriginal}>
                  {en ? "View original" : "改看原图"}
                </Button>
              )}
              {renderState.actions.includes("retry") && (
                <Button
                  size="sm"
                  variant="secondary"
                  class="mg-image-overlay-retry"
                  icon={<IconRefresh size={14} />}
                  onClick={handleRetry}
                >
                  {en ? "Retry" : "重试"}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
      {copiedState && (
        <div
          class="mg-overlay-copied-badge"
          role="status"
          aria-live="polite"
          style={{
            left: `${copiedState.leftPct}%`,
            top: `${copiedState.topPct}%`,
            "--mg-overlay-reference-scale": referenceScale,
            transform: copiedState.below
              ? "translate(-50%, 6px)"
              : "translate(-50%, calc(-100% - 6px))",
          }}
        >
          {en ? "Copied" : "已复制"}
        </div>
      )}
    </>
  );
}
