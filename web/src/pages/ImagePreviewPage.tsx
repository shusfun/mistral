import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { flushUiTraces, getWailsRuntime, nativeCommand, recordUiTrace } from "../api";
import {
  ImageOverlayLayer,
  exportTranslatedImagePng,
  type ImageOverlay,
  type ImageView,
} from "../components/ImageTranslation";
import {
  applyTheme,
  Button,
  CopyButton,
  IconClose,
  IconDownload,
  IconMinus,
  IconPlus,
  SegmentedControl,
  ToastViewport,
  toast,
} from "@shared/design-system";

interface PreviewSnapshot {
  src: string;
  overlays: ImageOverlay[];
  view: ImageView;
  theme: string;
  lang: string;
  revision: number;
  trace: string;
}

interface PreviewImage extends PreviewSnapshot {
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

const center: Point = { x: 0, y: 0 };
const zoomStep = 1.25;
const maxZoom = 8;
const limit = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

// 仅 dev-mock 使用：按样例直接喂预览数据。生产构建里 import.meta.env.DEV 为 false，整段被剔除。
async function loadMockPreview(mockSampleId: string, params: URLSearchParams): Promise<PreviewSnapshot> {
  const listRes = await fetch("/__mock/ocr-samples");
  if (!listRes.ok) throw new Error();
  const { samples } = (await listRes.json()) as {
    samples: {
      id: string;
      file: string;
      segments: {
        source: string;
        raw_source: string;
        box: [number, number, number, number];
        lines?: ImageOverlay["lines"];
        translation: string;
      }[];
    }[];
  };
  const found = samples.find((s) => s.id === mockSampleId) || samples[0];
  if (!found) throw new Error();
  const imgRes = await fetch(`/__mock/ocr-samples/${found.file}`);
  if (!imgRes.ok) throw new Error();
  const blob = await imgRes.blob();
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return {
    src: dataUrl,
    overlays: found.segments.map((seg: (typeof found.segments)[number]) => ({
      box: seg.box,
      lines: seg.lines,
      text: seg.translation,
      sourceLines: Math.max(
        1,
        (seg.raw_source || seg.source)
          .split(/\r\n?|\n/)
          .filter((l) => l.trim()).length,
      ),
    })),
    view: params.get("mode") === "original" ? "original" : "translated",
    theme: params.get("theme") || "light",
    lang: params.get("lang") || "zh-CN",
    revision: 1,
    trace: "mock-preview",
  };
}

export function ImagePreviewPage() {
  const [image, setImage] = useState<PreviewImage>();
  const [failure, setFailure] = useState<string>();

  useEffect(() => {
    let disposed = false;
    let requested = 0;
    let revision = 0;
    let unsubscribe: (() => void) | undefined;
    const refresh = async () => {
      const request = ++requested;
      let snapshot: PreviewSnapshot | undefined;
      try {
        const mockSampleId = import.meta.env.DEV
          ? new URLSearchParams(window.location.search).get("mock-preview")
          : null;
        if (import.meta.env.DEV && mockSampleId) {
          snapshot = await loadMockPreview(mockSampleId, new URLSearchParams(window.location.search));
        } else {
          snapshot = await nativeCommand<PreviewSnapshot>("read-image-preview");
        }
        if (disposed || request !== requested || snapshot.revision <= revision) return;
        const decoded = new Image();
        decoded.src = snapshot.src;
        await decoded.decode();
        if (disposed || request !== requested) return;
        if (decoded.naturalWidth * decoded.naturalHeight > 32 * 1024 * 1024) throw new Error();
        revision = snapshot.revision;
        applyTheme(snapshot.theme);
        document.documentElement.lang = snapshot.lang === "en" ? "en" : "zh-CN";
        setFailure(undefined);
        setImage({ ...snapshot, width: decoded.naturalWidth, height: decoded.naturalHeight });
      } catch {
        if (disposed || request !== requested) return;
        if (snapshot) {
          recordUiTrace(snapshot.trace, "image.preview.render", "failed");
          flushUiTraces();
        }
        setImage(undefined);
        setFailure(snapshot?.lang || document.documentElement.lang);
      }
    };
    void getWailsRuntime().then((runtime) => {
      if (disposed) return;
      unsubscribe = runtime?.Events?.On?.("desktop:image-preview-changed", () => void refresh());
      void refresh();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        void getWailsRuntime().then((runtime) => runtime?.Window?.Close?.());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      disposed = true;
      unsubscribe?.();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  if (image) return <ImageViewer key={image.revision} image={image} />;
  if (!failure) return null;
  return (
    <main class="mg-viewer-message">
      <div role="alert">
        {failure.startsWith("en") ? "Could not display the image." : "无法显示图片。"}
      </div>
    </main>
  );
}

function ImageViewer({ image }: { image: PreviewImage }) {
  const viewport = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ pointer: number; origin: Point; offset: Point } | undefined>(undefined);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState<{ zoom: number | null; offset: Point }>({ zoom: null, offset: center });
  const [dragging, setDragging] = useState(false);
  const [view, setView] = useState(image.view);
  const [exporting, setExporting] = useState(false);
  const en = image.lang === "en";
  const allTranslatedText = image.overlays
    .map((ov) => ov.text)
    .filter(Boolean)
    .join("\n\n");
  const handleExport = async () => {
    if (!image.overlays.length || exporting) return;
    setExporting(true);
    try {
      await exportTranslatedImagePng(image.src, image.overlays);
    } catch {
      toast(en ? "Could not export the translated image." : "无法导出译图 PNG。", "error");
    } finally {
      setExporting(false);
    }
  };
  const handleClose = () => {
    void getWailsRuntime().then((runtime) => {
      if (runtime?.Window?.Close) {
        runtime.Window.Close();
      } else {
        window.close();
      }
    });
  };
  const fit = Math.min(1, size.width / image.width, size.height / image.height);
  const artworkScale = Math.max(fit, Math.min(1, 2048 / Math.max(image.width, image.height)));
  const zoom = camera.zoom ?? fit;
  const minimum = Math.min(fit, 0.1);

  const constrain = (offset: Point, scale: number) => {
    const horizontal = Math.max(0, (image.width * scale - size.width) / 2);
    const vertical = Math.max(0, (image.height * scale - size.height) / 2);
    return { x: limit(offset.x, -horizontal, horizontal), y: limit(offset.y, -vertical, vertical) };
  };

  const offset = constrain(camera.offset, zoom);
  const canPan = image.width * zoom > size.width || image.height * zoom > size.height;
  const zoomTo = (scale: (previous: number) => number, anchor = center) => {
    if (!fit) return;
    setCamera((current) => {
      const previous = current.zoom ?? fit;
      const next = limit(scale(previous), minimum, maxZoom);
      const ratio = next / previous;
      const position = constrain(current.offset, previous);
      return { zoom: next, offset: constrain({
        x: anchor.x + (position.x - anchor.x) * ratio,
        y: anchor.y + (position.y - anchor.y) * ratio,
      }, next) };
    });
  };

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    recordUiTrace(image.trace, "image.preview.render", "success");
    flushUiTraces();
  }, [image.trace]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const distance = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size.height : 1);
      const factor = Math.exp(limit(-distance * 0.002, -0.7, 0.7));
      zoomTo((previous) => previous * factor, {
        x: event.clientX - rect.left - size.width / 2,
        y: event.clientY - rect.top - size.height / 2,
      });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [fit, size]);

  const zoomOut = en ? "Zoom out" : "缩小";
  const zoomIn = en ? "Zoom in" : "放大";
  return (
    <main class="mg-viewer">
      <header class="mg-viewer-toolbar">
        <SegmentedControl<ImageView>
          value={view}
          onChange={setView}
          ariaLabel={en ? "Image view" : "图片预览模式"}
          options={[
            { value: "original", label: en ? "Original" : "原图" },
            { value: "translated", label: en ? "Translated" : "译图", disabled: !image.overlays.length },
          ]}
        />
        <div class="mg-viewer-zoom">
          <Button size="sm" variant="ghost" aria-pressed={camera.zoom === null} onClick={() => setCamera({ zoom: null, offset: center })}>
            {en ? "Fit" : "适应窗口"}
          </Button>
          <Button size="sm" variant="ghost" aria-pressed={camera.zoom === 1} onClick={() => zoomTo(() => 1)}>
            {en ? "Actual size" : "实际大小"}
          </Button>
          <Button
            class="mg-preview-icon-button"
            size="sm"
            variant="ghost"
            icon={<IconMinus size={15} />}
            aria-label={zoomOut}
            title={zoomOut}
            disabled={!fit || zoom <= minimum}
            onClick={() => zoomTo((previous) => previous / zoomStep)}
          />
          <output>{`${Math.round(zoom * 100)}%`}</output>
          <Button
            class="mg-preview-icon-button"
            size="sm"
            variant="ghost"
            icon={<IconPlus size={15} />}
            aria-label={zoomIn}
            title={zoomIn}
            disabled={!fit || zoom >= maxZoom}
            onClick={() => zoomTo((previous) => previous * zoomStep)}
          />
        </div>
        <div class="mg-viewer-actions">
          <CopyButton
            text={allTranslatedText}
            label={en ? "Copy all" : "复制全部译文"}
            size="sm"
            lang={en ? "en" : "zh-CN"}
          />
          <Button
            size="sm"
            icon={<IconDownload size={14} />}
            disabled={!image.overlays.length}
            busy={exporting}
            onClick={() => void handleExport()}
          >
            {en ? "Save PNG" : "保存译图"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={<IconClose size={14} />}
            title={en ? "Close (Esc)" : "关闭 (Esc)"}
            aria-label={en ? "Close preview (Esc)" : "关闭预览 (Esc)"}
            onClick={handleClose}
          >
            {en ? "Close (Esc)" : "关闭 (Esc)"}
          </Button>
        </div>
      </header>
      <div
        ref={viewport}
        class="mg-viewer-viewport"
        data-pan={dragging ? "dragging" : canPan ? "available" : undefined}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary || !canPan) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          gesture.current = { pointer: event.pointerId, origin: { x: event.clientX, y: event.clientY }, offset };
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const drag = gesture.current;
          if (drag?.pointer !== event.pointerId) return;
          setCamera((current) => ({ ...current, offset: constrain({
            x: drag.offset.x + event.clientX - drag.origin.x,
            y: drag.offset.y + event.clientY - drag.origin.y,
          }, zoom) }));
        }}
        onLostPointerCapture={(event) => {
          if (gesture.current?.pointer !== event.pointerId) return;
          gesture.current = undefined;
          setDragging(false);
        }}
      >
        {fit > 0 && (
          <div class="mg-viewer-image" style={{
            width: image.width * artworkScale,
            height: image.height * artworkScale,
            transform: `translate(${offset.x}px, ${offset.y}px) translate(-50%, -50%) scale(${zoom / artworkScale})`,
          }}>
            <img src={image.src} alt={en ? "Previewed image" : "预览图片"} draggable={false} />
            <ImageOverlayLayer
              src={image.src}
              overlays={image.overlays}
              active={view === "translated"}
              referenceScale={artworkScale / fit}
              naturalWidth={image.width}
              lang={image.lang}
            />
          </div>
        )}
      </div>
      <ToastViewport />
    </main>
  );
}
