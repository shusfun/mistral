import type { OverlayLineGeom, PixelBuffer } from "../../image-overlay-color";

export interface ImageOverlay {
  box: [number, number, number, number];
  lines?: OverlayLineGeom[];
  text: string;
  sourceLines: number;
}

export type ImageView = "original" | "translated";

export interface OverlaySegmentMetrics {
  fitFont: number;
  minFont: number;
  weight: 400 | 600 | 700;
  singleLine: boolean;
}

export interface OverlaySegmentProps extends ImageOverlay {
  index: number;
  siblingBoxes: [number, number, number, number][];
  pixelBuffer: PixelBuffer | null;
  erasedBuffer?: PixelBuffer | null;
  originalErased?: boolean;
  naturalWidth?: number;
  stageSize: { width: number; height: number };
  referenceScale: number;
  lang?: string | null;
  groupFontSize?: number;
  groupCenterYPx?: number;
  columnFontWeight?: 400 | 600 | 700;
  onReportMetrics?: (index: number, metrics: OverlaySegmentMetrics) => void;
  onPointerDownSegment?: (index: number, event: PointerEvent) => void;
}

export interface ImageOverlayLayerProps {
  src: string;
  overlays: ImageOverlay[];
  active: boolean;
  referenceScale?: number;
  naturalWidth?: number;
  lang?: string | null;
  onError?: (message: string) => void;
  onShowOriginal?: () => void;
}

export const MAX_INPAINT_SIDE = 2048;
export const CLICK_MOVE_THRESHOLD_PX = 6;
export const COPY_BADGE_DURATION_MS = 1400;
export const LINE_HEIGHT_RATIO = 1.25;
export const SOURCE_FONT_SCALE = 0.8;
export const MIN_FONT_RATIO = 0.7;
export const MIN_FONT_PX = 10;
