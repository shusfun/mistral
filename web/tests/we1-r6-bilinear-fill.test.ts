import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { PixelBuffer, RGB } from "../src/image-overlay-color.ts";
import * as erase from "../src/image-overlay-erase.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(__dirname, "../src");

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type BilinearFillResult =
  | { kind: "solid"; color: RGB }
  | { kind: "bilinear"; tl: RGB; tr: RGB; bl: RGB; br: RGB };

type BilinearFillFn = (
  sample: (x: number, y: number) => RGB | null,
  rect: Rect,
  opts?: {
    offset?: number;
    solidThreshold?: number;
    avoidBoxes?: Rect[];
    bounds?: { width: number; height: number };
  },
) => BilinearFillResult;

function pointInRect(x: number, y: number, r: Rect): boolean {
  return x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
}

function getBilinearFillFn(): BilinearFillFn {
  const fn = (erase as Record<string, unknown>).bilinearFillColors;
  assert.equal(
    typeof fn,
    "function",
    "bilinearFillColors must be exported from image-overlay-erase.ts",
  );
  return fn as BilinearFillFn;
}

describe("WE1-R6: bilinear 4-corner fill sampling", () => {
  it("returns kind=bilinear with matching tl/tr/bl/br for distinct corner colors", () => {
    const bilinearFillColors = getBilinearFillFn();
    const rect: Rect = { x: 100, y: 80, width: 200, height: 60 };
    const midX = rect.x + rect.width * 0.5;
    const midY = rect.y + rect.height * 0.5;
    const tl: RGB = { r: 60, g: 30, b: 90 };
    const tr: RGB = { r: 230, g: 110, b: 30 };
    const bl: RGB = { r: 30, g: 25, b: 60 };
    const br: RGB = { r: 40, g: 30, b: 50 };

    const result = bilinearFillColors((x, y) => {
      if (y < midY) return x < midX ? tl : tr;
      return x < midX ? bl : br;
    }, rect);

    assert.equal(result.kind, "bilinear");
    if (result.kind === "bilinear") {
      assert.deepEqual(result.tl, tl);
      assert.deepEqual(result.tr, tr);
      assert.deepEqual(result.bl, bl);
      assert.deepEqual(result.br, br);
    }
  });

  it("returns kind=solid when all four corners are within the solid threshold", () => {
    const bilinearFillColors = getBilinearFillFn();
    const rect: Rect = { x: 50, y: 40, width: 120, height: 40 };
    const midX = rect.x + rect.width * 0.5;
    const midY = rect.y + rect.height * 0.5;

    const result = bilinearFillColors((x, y) => {
      if (y < midY) {
        return x < midX
          ? { r: 250, g: 250, b: 250 }
          : { r: 251, g: 250, b: 249 };
      }
      return x < midX
        ? { r: 249, g: 251, b: 250 }
        : { r: 250, g: 249, b: 251 };
    }, rect);

    assert.equal(result.kind, "solid");
    if (result.kind === "solid") {
      assert.ok(Math.abs(result.color.r - 250) <= 2);
      assert.ok(Math.abs(result.color.g - 250) <= 2);
      assert.ok(Math.abs(result.color.b - 250) <= 2);
    }
  });

  it("denoises each corner using a 3x3 median", () => {
    const bilinearFillColors = getBilinearFillFn();
    const rect: Rect = { x: 100, y: 100, width: 100, height: 50 };
    const result = bilinearFillColors((x, y) => {
      // Inject a bright outlier right at the nominal tl sample point (97, 97).
      if (Math.round(x) === 97 && Math.round(y) === 97) {
        return { r: 255, g: 255, b: 255 };
      }
      if (y < 125) return x < 150 ? { r: 60, g: 30, b: 90 } : { r: 220, g: 100, b: 30 };
      return x < 150 ? { r: 30, g: 25, b: 60 } : { r: 40, g: 30, b: 50 };
    }, rect);

    assert.equal(result.kind, "bilinear");
    if (result.kind === "bilinear") {
      assert.deepEqual(result.tl, { r: 60, g: 30, b: 90 });
    }
  });

  it("shifts corner sample coordinates outside adjacent OCR boxes", () => {
    const bilinearFillColors = getBilinearFillFn();
    const rect: Rect = { x: 40, y: 40, width: 100, height: 40 };
    const neighbor: Rect = { x: 142, y: 30, width: 80, height: 60 };
    const visited: Array<{ x: number; y: number }> = [];

    const result = bilinearFillColors(
      (x, y) => {
        visited.push({ x, y });
        if (y < 60) return x < 90 ? { r: 60, g: 30, b: 90 } : { r: 220, g: 100, b: 30 };
        return x < 90 ? { r: 30, g: 25, b: 60 } : { r: 40, g: 30, b: 50 };
      },
      rect,
      { avoidBoxes: [neighbor], offset: 3 },
    );

    assert.equal(result.kind, "bilinear");
    assert.ok(visited.length >= 4, "expected sample points for all 4 corners");
    for (const pt of visited) {
      assert.ok(
        !pointInRect(pt.x, pt.y, rect),
        `sampled inside target rect at (${pt.x}, ${pt.y})`,
      );
      assert.ok(
        !pointInRect(pt.x, pt.y, neighbor),
        `sampled inside adjacent OCR box at (${pt.x}, ${pt.y})`,
      );
    }
  });

  it("samples accurately from a 2D gradient PixelBuffer", () => {
    const sampleBuf = (erase as Record<string, unknown>).sampleBilinearFillFromBuffer;
    assert.equal(typeof sampleBuf, "function", "sampleBilinearFillFromBuffer must be exported");
    const w = 200;
    const h = 120;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        data[i] = Math.round((x / (w - 1)) * 220);
        data[i + 1] = Math.round((y / (h - 1)) * 120);
        data[i + 2] = Math.round((1 - x / (w - 1)) * 160);
        data[i + 3] = 255;
      }
    }
    const buf: PixelBuffer = { data, width: w, height: h };
    const result = (sampleBuf as (b: PixelBuffer, r: Rect) => BilinearFillResult)(buf, {
      x: 40,
      y: 30,
      width: 100,
      height: 50,
    });
    assert.equal(result.kind, "bilinear");
    if (result.kind === "bilinear") {
      assert.ok(result.tr.r > result.tl.r + 80);
      assert.ok(result.bl.g > result.tl.g + 30);
    }
  });
});

describe("WE1-R6: bilinear 2x2 dataURL LRU cache", () => {
  it("caps cache size at 256 entries and evicts the least recently used entry", () => {
    const getDataUrl = (erase as Record<string, unknown>).getBilinearDataUrl as
      | ((
          tl: RGB,
          tr: RGB,
          bl: RGB,
          br: RGB,
          cache?: { size: number; get(k: string): string | undefined; set(k: string, v: string): string; has(k: string): boolean },
          encoder?: (tl: RGB, tr: RGB, bl: RGB, br: RGB) => string | null,
        ) => string | null)
      | undefined;
    const LruCacheCtor = (erase as Record<string, unknown>).LruCache as
      | (new (limit?: number) => {
          size: number;
          get(k: string): string | undefined;
          set(k: string, v: string): string;
          has(k: string): boolean;
        })
      | undefined;

    assert.equal(typeof getDataUrl, "function", "getBilinearDataUrl must be exported");
    assert.equal(typeof LruCacheCtor, "function", "LruCache must be exported");

    const cache = new LruCacheCtor!(256);
    const encoder = (tl: RGB, tr: RGB, bl: RGB, br: RGB) =>
      `data:image/png;base64,${tl.r}-${tr.g}-${bl.b}-${br.r}`;

    for (let i = 0; i < 300; i++) {
      const r = i % 256;
      const g = Math.floor(i / 256);
      getDataUrl!(
        { r, g, b: 10 },
        { r, g, b: 20 },
        { r, g, b: 30 },
        { r, g, b: 40 },
        cache,
        encoder,
      );
    }
    assert.equal(cache.size, 256);

    // Touch the oldest surviving entry (i = 44), then insert one more so i = 45 is evicted instead.
    const key44 = "44,0,10|44,0,20|44,0,30|44,0,40";
    const key45 = "45,0,10|45,0,20|45,0,30|45,0,40";
    assert.equal(cache.has(key44), true);
    assert.equal(cache.has(key45), true);
    getDataUrl!(
      { r: 44, g: 0, b: 10 },
      { r: 44, g: 0, b: 20 },
      { r: 44, g: 0, b: 30 },
      { r: 44, g: 0, b: 40 },
      cache,
      encoder,
    );
    getDataUrl!(
      { r: 200, g: 200, b: 200 },
      { r: 201, g: 200, b: 200 },
      { r: 202, g: 200, b: 200 },
      { r: 203, g: 200, b: 200 },
      cache,
      encoder,
    );
    assert.equal(cache.size, 256);
    assert.equal(cache.has(key44), true, "recently used key 44 should remain cached");
    assert.equal(cache.has(key45), false, "oldest unused key 45 should be evicted");
  });
});

describe("WE1-R6: DOM preview and canvas export wiring", () => {
  it("styles ::before with background-image, background-size 100% 100%, image-rendering auto, and preserves 2px mask", () => {
    const css = fs.readFileSync(
      path.join(webSrcDir, "components/image-translation/image-translation.css"),
      "utf8",
    );
    const match = css.match(/(^|\n)\.mg-image-overlay-box::before\s*\{([^}]*)\}/);
    assert.ok(match, "expected .mg-image-overlay-box::before block");
    const block = match[2];
    const bgIdx = block.search(/(^|\s)background\s*:/);
    const bgImgIdx = block.search(/background-image\s*:\s*var\(--mg-overlay-bg-image/);
    assert.ok(bgImgIdx > bgIdx, "background-image must appear after background shorthand");
    assert.ok(/background-size\s*:\s*100%\s+100%/.test(block));
    assert.ok(/image-rendering\s*:\s*auto/.test(block));
    assert.ok(/mask-image\s*:/.test(block) && block.includes("2px"));
  });

  it("uses 2x2 bilinear canvas/dataURL fill in ImageOverlayItem.tsx and canvas-render.ts", () => {
    const itemSrc = fs.readFileSync(
      path.join(webSrcDir, "components/image-translation/ImageOverlayItem.tsx"),
      "utf8",
    );
    assert.ok(itemSrc.includes("--mg-overlay-bg-image"), "DOM preview must set --mg-overlay-bg-image");
    assert.ok(itemSrc.includes("getBilinearDataUrl"), "DOM preview must use cached getBilinearDataUrl");
    assert.ok(!itemSrc.includes("sampleEraseGradient"), "DOM preview must no longer use 1D sampleEraseGradient");

    const canvasSrc = fs.readFileSync(
      path.join(webSrcDir, "components/image-translation/canvas-render.ts"),
      "utf8",
    );
    assert.ok(canvasSrc.includes("createBilinearTileCanvas"), "canvas export must use 2x2 bilinear tile canvas");
    assert.ok(canvasSrc.includes("imageSmoothingEnabled = true"), "canvas export must enable imageSmoothingEnabled");
    assert.ok(!canvasSrc.includes("createLinearGradient"), "canvas export must no longer use 1D createLinearGradient");
    assert.ok(!canvasSrc.includes("sampleEraseGradient"), "canvas export must no longer use 1D sampleEraseGradient");
  });
});
