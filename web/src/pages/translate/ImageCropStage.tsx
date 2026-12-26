import { useRef } from "preact/hooks";
import {
  ImageOverlayLayer,
  type ImageOverlay,
  type ImageView,
} from "../../components/ImageTranslation";
import type { CropBox, LoadedImage } from "./helpers";

function cropPoint(event: PointerEvent, stage: HTMLDivElement) {
  const rect = stage.getBoundingClientRect();
  const clamp = (value: number) => Math.max(0, Math.min(1, value));
  return {
    x: clamp((event.clientX - rect.left) / rect.width),
    y: clamp((event.clientY - rect.top) / rect.height),
  };
}

export function ImageCropStage({
  uiLang,
  en,
  image,
  imageView,
  imageTranslations,
  cropBox,
  onCropBoxChange,
  onCancelTranslation,
  onOverlayError,
}: {
  uiLang: "zh-CN" | "en";
  en: boolean;
  image: LoadedImage;
  imageView: ImageView;
  imageTranslations: ImageOverlay[];
  cropBox: CropBox | null;
  onCropBoxChange: (next: CropBox | null | ((prev: CropBox | null) => CropBox | null)) => void;
  onCancelTranslation: () => void;
  onOverlayError: (message: string) => void;
}) {
  const cropPointer = useRef<number | undefined>(undefined);

  return (
    <>
      <div class="mg-crop-stage-wrap">
        <div
          class="mg-crop-stage"
          style={{ "--mg-image-ratio": image.aspect }}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            onCancelTranslation();
            const point = cropPoint(event, event.currentTarget);
            event.currentTarget.setPointerCapture(event.pointerId);
            cropPointer.current = event.pointerId;
            onCropBoxChange({ x0: point.x, y0: point.y, x1: point.x, y1: point.y });
          }}
          onPointerMove={(event) => {
            if (cropPointer.current !== event.pointerId) return;
            const point = cropPoint(event, event.currentTarget);
            onCropBoxChange((prev) => (prev ? { ...prev, x1: point.x, y1: point.y } : null));
          }}
          onPointerUp={(event) => {
            if (cropPointer.current !== event.pointerId) return;
            cropPointer.current = undefined;
            const point = cropPoint(event, event.currentTarget);
            const rect = event.currentTarget.getBoundingClientRect();
            onCropBoxChange((prev) => {
              if (
                !prev ||
                Math.abs(point.x - prev.x0) * rect.width < 8 ||
                Math.abs(point.y - prev.y0) * rect.height < 8
              ) {
                return null;
              }
              return { ...prev, x1: point.x, y1: point.y };
            });
          }}
          onLostPointerCapture={(event) => {
            if (cropPointer.current === event.pointerId) {
              cropPointer.current = undefined;
              onCropBoxChange(null);
            }
          }}
        >
          <img
            src={image.src}
            alt={en ? "Image to translate" : "待翻译图片"}
            draggable={false}
          />
          <ImageOverlayLayer
            src={image.src}
            overlays={imageTranslations}
            active={imageView === "translated"}
            naturalWidth={image.naturalWidth}
            lang={uiLang}
            onError={onOverlayError}
          />
          {cropBox ? (
            <div
              class="mg-crop-rect"
              aria-hidden="true"
              style={{
                left: `${Math.min(cropBox.x0, cropBox.x1) * 100}%`,
                top: `${Math.min(cropBox.y0, cropBox.y1) * 100}%`,
                width: `${Math.abs(cropBox.x1 - cropBox.x0) * 100}%`,
                height: `${Math.abs(cropBox.y1 - cropBox.y0) * 100}%`,
              }}
            />
          ) : null}
        </div>
      </div>
      <div class="mg-image-gesture-hint">
        {en
          ? "Drag to select region · Click text to copy · Hold Alt to peek original"
          : "拖拽框选区域 · 点击译文复制 · 按住 Alt 看原图"}
      </div>
    </>
  );
}
