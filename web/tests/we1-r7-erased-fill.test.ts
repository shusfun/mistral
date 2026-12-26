import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { PixelBuffer } from "../src/image-overlay-color.ts";
import * as erase from "../src/image-overlay-erase.ts";
import { buildOverlayFillRects } from "../src/image-overlay-erase.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(__dirname, "../src");

type FillEntry = Parameters<typeof buildOverlayFillRects>[0][number] & {
  originalErased?: boolean;
};

describe("WE1-R7: buildOverlayFillRects narrows fill rect when originalErased is true", () => {
  it("hugs translated text width + 2*padX instead of unioning wider origBox when originalErased=true", () => {
    const origBox = { x: 120, y: 100, width: 300, height: 48 };
    const finalBox = { x: 120, y: 100, width: 300, height: 48 };
    const entry: FillEntry = {
      index: 0,
      origBox,
      finalBox,
      fillColor: "rgb(80, 40, 90)",
      textWidth: 180,
      padX: 6,
      align: "left",
      originalErased: true,
    };

    const [fill] = buildOverlayFillRects([entry]);
    assert.equal(fill.x, 120);
    assert.equal(fill.width, 192);
    assert.ok(fill.width < 300, `expected narrowed width < 300, got ${fill.width}`);
    assert.equal(fill.y, 100);
    assert.equal(fill.height, 48);
  });

  it("keeps full union with origBox when originalErased=false", () => {
    const origBox = { x: 120, y: 100, width: 300, height: 48 };
    const finalBox = { x: 120, y: 100, width: 300, height: 48 };
    const entry: FillEntry = {
      index: 0,
      origBox,
      finalBox,
      fillColor: "rgb(80, 40, 90)",
      textWidth: 180,
      padX: 6,
      align: "left",
      originalErased: false,
    };

    const [fill] = buildOverlayFillRects([entry]);
    assert.equal(fill.x, 120);
    assert.equal(fill.width, 300);
  });

  it("aligns narrowed fill rect for center and right alignment and handles zero textWidth", () => {
    const origBox = { x: 100, y: 80, width: 300, height: 40 };
    const finalBox = { x: 100, y: 80, width: 300, height: 40 };

    const [centered] = buildOverlayFillRects([
      {
        index: 0,
        origBox,
        finalBox,
        fillColor: "rgb(30, 30, 30)",
        textWidth: 180,
        padX: 6,
        align: "center",
        originalErased: true,
      } as FillEntry,
    ]);
    assert.equal(centered.x, 154);
    assert.equal(centered.width, 192);

    const [rightAligned] = buildOverlayFillRects([
      {
        index: 1,
        origBox,
        finalBox,
        fillColor: "rgb(30, 30, 30)",
        textWidth: 180,
        padX: 6,
        align: "right",
        originalErased: true,
      } as FillEntry,
    ]);
    assert.equal(rightAligned.x, 208);
    assert.equal(rightAligned.width, 192);

    const [empty] = buildOverlayFillRects([
      {
        index: 2,
        origBox,
        finalBox,
        fillColor: "rgb(30, 30, 30)",
        textWidth: 0,
        padX: 6,
        align: "left",
        originalErased: true,
      } as FillEntry,
    ]);
    assert.equal(empty.width, 12);
  });

  it("uses finalBox without unioning origBox when originalErased=true and textWidth is omitted", () => {
    const [fill] = buildOverlayFillRects([
      {
        index: 0,
        origBox: { x: 50, y: 50, width: 300, height: 40 },
        finalBox: { x: 50, y: 50, width: 160, height: 40 },
        fillColor: "rgb(30, 30, 30)",
        originalErased: true,
      } as FillEntry,
    ]);
    assert.equal(fill.x, 50);
    assert.equal(fill.width, 160);
  });
});

describe("WE1-R7: compositeInpaintBuffer keeps opaque pixels outside patches for corner sampling", () => {
  it("composites patch RGBA onto source buffer instead of leaving alpha=0 outside patches", () => {
    const fn = (erase as Record<string, unknown>).compositeInpaintBuffer as
      | ((src: PixelBuffer, patchRgba: Uint8ClampedArray | Uint8Array) => PixelBuffer)
      | undefined;
    assert.equal(typeof fn, "function", "compositeInpaintBuffer must be exported");

    const src: PixelBuffer = {
      width: 3,
      height: 1,
      data: new Uint8ClampedArray([
        // px 0: outside patch (should stay untouched)
        10, 20, 30, 255,
        // px 1: fully overwritten by patch
        10, 20, 30, 255,
        // px 2: half-feathered blend
        100, 100, 100, 255,
      ]),
    };
    const patch = new Uint8ClampedArray([
      0, 0, 0, 0,
      200, 120, 40, 255,
      200, 0, 0, 128,
    ]);
    const out = fn!(src, patch);
    assert.equal(out.width, 3);
    assert.equal(out.height, 1);
    assert.deepEqual(Array.from(out.data.slice(0, 4)), [10, 20, 30, 255]);
    assert.deepEqual(Array.from(out.data.slice(4, 8)), [200, 120, 40, 255]);
    assert.ok(out.data[8] > 140 && out.data[8] < 160, `expected blended R, got ${out.data[8]}`);
    assert.equal(out.data[11], 255);
  });
});

describe("WE1-R7: DOM preview and canvas export wire originalErased and erasedBuffer", () => {
  it("ImageOverlayLayer passes inpaint ready state and erased buffer to ImageTranslation", () => {
    const layerSrc = fs.readFileSync(
      path.join(webSrcDir, "components/image-translation/ImageOverlayLayer.tsx"),
      "utf8",
    );
    assert.match(
      layerSrc,
      /originalErased\s*=\s*\{\s*inpaintState\.status\s*===\s*"ready"\s*&&\s*Boolean\(inpaintState\.url\)\s*\}/,
      "ImageOverlayLayer must pass inpaint ready boolean as originalErased",
    );
    assert.match(
      layerSrc,
      /erasedBuffer\s*=\s*\{\s*inpaintState\.buffer\s*\}/,
      "ImageOverlayLayer must pass inpaintState.buffer as erasedBuffer",
    );
  });

  it("ImageOverlayItem forwards originalErased and samples corners from erasedBuffer ?? pixelBuffer", () => {
    const itemSrc = fs.readFileSync(
      path.join(webSrcDir, "components/image-translation/ImageOverlayItem.tsx"),
      "utf8",
    );
    const erasedPropMatches = itemSrc.match(/originalErased/g) ?? [];
    assert.ok(
      erasedPropMatches.length >= 4,
      "ImageOverlayItem must accept, forward, and depend on originalErased",
    );
    assert.ok(
      itemSrc.includes("erasedBuffer ?? pixelBuffer"),
      "ImageOverlayItem must sample bilinear corners from erasedBuffer with pixelBuffer fallback",
    );
  });

  it("canvas-render sets originalErased only after patch writeback and forwards it", () => {
    const canvasSrc = fs.readFileSync(
      path.join(webSrcDir, "components/image-translation/canvas-render.ts"),
      "utf8",
    );
    assert.match(
      canvasSrc,
      /let\s+originalErased\s*=\s*false/,
      "canvas-render must default originalErased to false",
    );
    assert.match(
      canvasSrc,
      /ctx\.drawImage\(patchCanvas[\s\S]{0,200}originalErased\s*=\s*true/,
      "canvas-render must set originalErased=true only after drawing patchCanvas onto ctx",
    );
    assert.ok(
      canvasSrc.includes("erasedBuffer ?? pixelBuffer"),
      "canvas-render must sample bilinear corners from erasedBuffer with pixelBuffer fallback",
    );
    const forwardMatches = canvasSrc.match(/originalErased,/g) ?? [];
    assert.ok(
      forwardMatches.length >= 3,
      `expected originalErased forwarded to buildOverlayFillRects/finalizeOverlayFrame calls, got ${forwardMatches.length}`,
    );
  });
});
