import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { PixelBuffer } from "../../image-overlay-color";
import { compositeInpaintBuffer } from "../../image-overlay-erase";
import {
  inpaintPatchesToBuffer,
  type InpaintPatch,
} from "../../image-overlay-inpaint";
import { buildInpaintPatches } from "./canvas-render";
import { MAX_INPAINT_SIDE, type ImageOverlay } from "./types";

export type AsyncBufferStatus = "idle" | "loading" | "ready" | "error";

export interface ImagePixelBufferState {
  buffer: PixelBuffer | null;
  naturalWidth: number;
  naturalHeight: number;
  status: AsyncBufferStatus;
}

export function useImagePixelBuffer(
  src: string | undefined,
  retryKey = 0,
): ImagePixelBufferState {
  const [loaded, setLoaded] = useState<ImagePixelBufferState>({
    buffer: null,
    naturalWidth: 0,
    naturalHeight: 0,
    status: "idle",
  });

  useEffect(() => {
    if (!src || typeof Image === "undefined" || typeof document === "undefined") {
      setLoaded({ buffer: null, naturalWidth: 0, naturalHeight: 0, status: "idle" });
      return;
    }
    let cancelled = false;
    setLoaded((prev) => ({ ...prev, status: "loading" }));
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.onload = () => {
      if (cancelled) return;
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      if (nw <= 0 || nh <= 0) {
        setLoaded({ buffer: null, naturalWidth: 0, naturalHeight: 0, status: "error" });
        return;
      }
      const scale = Math.min(1, MAX_INPAINT_SIDE / Math.max(nw, nh));
      const cw = Math.max(1, Math.round(nw * scale));
      const ch = Math.max(1, Math.round(nh * scale));
      try {
        const canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          setLoaded({ buffer: null, naturalWidth: nw, naturalHeight: nh, status: "error" });
          return;
        }
        ctx.drawImage(img, 0, 0, cw, ch);
        const data = ctx.getImageData(0, 0, cw, ch).data;
        if (!cancelled) {
          setLoaded({
            buffer: { data, width: cw, height: ch },
            naturalWidth: nw,
            naturalHeight: nh,
            status: "ready",
          });
        }
      } catch {
        if (!cancelled) {
          setLoaded({ buffer: null, naturalWidth: nw, naturalHeight: nh, status: "error" });
        }
      }
    };
    img.onerror = () => {
      if (!cancelled) {
        setLoaded({ buffer: null, naturalWidth: 0, naturalHeight: 0, status: "error" });
      }
    };
    img.src = src;
    return () => {
      cancelled = true;
    };
  }, [src, retryKey]);

  return loaded;
}

export interface InpaintOverlayState {
  url: string | null;
  buffer: PixelBuffer | null;
  status: AsyncBufferStatus;
}

export function useInpaintOverlayUrl(
  pixelBuffer: PixelBuffer | null,
  overlays: ImageOverlay[],
  active: boolean,
  retryKey = 0,
): InpaintOverlayState {
  const [state, setState] = useState<InpaintOverlayState>({
    url: null,
    buffer: null,
    status: "idle",
  });
  const urlRef = useRef<string | null>(null);

  const patchInfo = useMemo(() => {
    if (!active || !pixelBuffer || overlays.length === 0) {
      return { patches: [] as InpaintPatch[], key: "" };
    }
    const patches = buildInpaintPatches(overlays, pixelBuffer.width, pixelBuffer.height);
    return { patches, key: JSON.stringify(patches) };
  }, [active, pixelBuffer, overlays]);

  useEffect(() => {
    const revokeCurrent = () => {
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    };

    if (!active || !pixelBuffer || patchInfo.patches.length === 0) {
      revokeCurrent();
      setState({ url: null, buffer: null, status: "idle" });
      return;
    }

    let cancelled = false;
    setState({ url: urlRef.current, buffer: null, status: "loading" });
    try {
      const w = pixelBuffer.width;
      const h = pixelBuffer.height;
      const rgba = inpaintPatchesToBuffer(pixelBuffer, patchInfo.patches, {
        pad: 2,
        sampleDistances: [1, 2, 3],
        denoiseRadius: 2,
        featherPx: 2,
      });
      const erasedBuffer = compositeInpaintBuffer(pixelBuffer, rgba);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        revokeCurrent();
        setState({ url: null, buffer: null, status: "error" });
        return;
      }
      ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
      canvas.toBlob((blob) => {
        if (cancelled) return;
        if (!blob) {
          revokeCurrent();
          setState({ url: null, buffer: null, status: "error" });
          return;
        }
        const nextUrl = URL.createObjectURL(blob);
        revokeCurrent();
        urlRef.current = nextUrl;
        setState({ url: nextUrl, buffer: erasedBuffer, status: "ready" });
      }, "image/png");
    } catch {
      revokeCurrent();
      if (!cancelled) setState({ url: null, buffer: null, status: "error" });
    }

    return () => {
      cancelled = true;
    };
  }, [active, pixelBuffer, patchInfo.key, retryKey]);

  useEffect(
    () => () => {
      if (urlRef.current) {
        URL.revokeObjectURL(urlRef.current);
        urlRef.current = null;
      }
    },
    [],
  );

  return state;
}

export function useHoldAltPeek(enabled: boolean): boolean {
  const [peeking, setPeeking] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setPeeking(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Alt" && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        setPeeking(true);
      } else if (event.altKey) {
        setPeeking(false);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Alt") {
        setPeeking(false);
      }
    };
    const reset = () => setPeeking(false);

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, [enabled]);

  return peeking;
}
