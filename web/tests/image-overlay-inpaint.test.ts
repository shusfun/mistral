import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { inpaintPatchesToBuffer } from "../src/image-overlay-inpaint.ts";
import type { PixelBuffer } from "../src/image-overlay-color.ts";

function pixelAt(buf: Uint8ClampedArray, w: number, x: number, y: number) {
  const i = (y * w + x) * 4;
  return { r: buf[i], g: buf[i + 1], b: buf[i + 2], a: buf[i + 3] };
}

describe("inpaintPatchesToBuffer (Coons patch transfinite interpolation)", () => {
  it("fills uniform background with exact background color and keeps outside transparent", () => {
    const w = 100;
    const h = 60;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = 37;
      data[i * 4 + 1] = 99;
      data[i * 4 + 2] = 235;
      data[i * 4 + 3] = 255;
    }
    // Paint fake white "text" inside patch area
    for (let y = 20; y < 40; y++) {
      for (let x = 25; x < 75; x++) {
        const i = (y * w + x) * 4;
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
      }
    }
    const src: PixelBuffer = { data, width: w, height: h };
    const out = inpaintPatchesToBuffer(src, [{ box: [0.25, 0.34, 0.75, 0.66] }], { pad: 2 });

    // Inside patch equals exact solid blue
    for (let y = 22; y < 38; y += 3) {
      for (let x = 28; x < 72; x += 5) {
        const px = pixelAt(out, w, x, y);
        assert.equal(px.a, 255);
        assert.equal(px.r, 37);
        assert.equal(px.g, 99);
        assert.equal(px.b, 235);
      }
    }
    // Far outside patch remains transparent
    assert.equal(pixelAt(out, w, 5, 5).a, 0);
    assert.equal(pixelAt(out, w, 95, 55).a, 0);
  });

  it("matches horizontal linear gradient column by column", () => {
    const w = 160;
    const h = 60;
    const data = new Uint8ClampedArray(w * h * 4);
    const colColor = (x: number) => {
      const t = x / (w - 1);
      return {
        r: Math.round(29 + t * 180),
        g: Math.round(78 + t * 60),
        b: Math.round(216 - t * 120),
      };
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const c = colColor(x);
        const i = (y * w + x) * 4;
        data[i] = c.r;
        data[i + 1] = c.g;
        data[i + 2] = c.b;
        data[i + 3] = 255;
      }
    }
    // Corrupt interior with white text strokes
    for (let y = 20; y < 40; y++) {
      for (let x = 30; x < 130; x++) {
        const i = (y * w + x) * 4;
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
      }
    }
    const out = inpaintPatchesToBuffer(
      { data, width: w, height: h },
      [{ box: [30 / w, 20 / h, 130 / w, 40 / h] }],
      { pad: 2 },
    );

    for (let x = 35; x < 125; x += 6) {
      const got = pixelAt(out, w, x, 30);
      const want = colColor(x);
      assert.equal(got.a, 255);
      assert.ok(Math.abs(got.r - want.r) <= 2, `x=${x} r got=${got.r} want=${want.r}`);
      assert.ok(Math.abs(got.g - want.g) <= 2, `x=${x} g got=${got.g} want=${want.g}`);
      assert.ok(Math.abs(got.b - want.b) <= 2, `x=${x} b got=${got.b} want=${want.b}`);
    }
  });

  it("reproduces 2D four-corner bilinear gradient with center error < 3", () => {
    const w = 140;
    const h = 100;
    const c00 = { r: 30, g: 20, b: 100 };
    const c10 = { r: 230, g: 60, b: 90 };
    const c01 = { r: 20, g: 120, b: 180 };
    const c11 = { r: 250, g: 210, b: 40 };

    const field = (x: number, y: number) => {
      const u = x / (w - 1);
      const v = y / (h - 1);
      const lerp = (k: "r" | "g" | "b") =>
        (1 - u) * (1 - v) * c00[k] +
        u * (1 - v) * c10[k] +
        (1 - u) * v * c01[k] +
        u * v * c11[k];
      return { r: lerp("r"), g: lerp("g"), b: lerp("b") };
    };

    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const c = field(x, y);
        const i = (y * w + x) * 4;
        data[i] = Math.round(c.r);
        data[i + 1] = Math.round(c.g);
        data[i + 2] = Math.round(c.b);
        data[i + 3] = 255;
      }
    }
    // Paint opaque dark rectangle inside patch to prove interior pixels are ignored
    for (let y = 30; y < 70; y++) {
      for (let x = 35; x < 105; x++) {
        const i = (y * w + x) * 4;
        data[i] = 0;
        data[i + 1] = 0;
        data[i + 2] = 0;
      }
    }
    const out = inpaintPatchesToBuffer(
      { data, width: w, height: h },
      [{ box: [35 / w, 30 / h, 105 / w, 70 / h] }],
      { pad: 2 },
    );

    const cx = 70;
    const cy = 50;
    const got = pixelAt(out, w, cx, cy);
    const want = field(cx, cy);
    assert.equal(got.a, 255);
    assert.ok(Math.abs(got.r - want.r) < 3, `r got=${got.r} want=${want.r}`);
    assert.ok(Math.abs(got.g - want.g) < 3, `g got=${got.g} want=${want.g}`);
    assert.ok(Math.abs(got.b - want.b) < 3, `b got=${got.b} want=${want.b}`);
  });

  it("inpaints rotated quad in local oriented coordinates", () => {
    const w = 140;
    const h = 100;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = 254;
      data[i * 4 + 1] = 249;
      data[i * 4 + 2] = 195;
      data[i * 4 + 3] = 255;
    }
    const angle = -0.14;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const cx = 70;
    const cy = 50;
    const quad = [
      [-30, -8],
      [30, -8],
      [30, 8],
      [-30, 8],
    ].map(([lx, ly]) => [
      (cx + lx * cos - ly * sin) / w,
      (cy + lx * sin + ly * cos) / h,
    ]) as [[number, number], [number, number], [number, number], [number, number]];
    const xs = quad.map((p) => p[0]);
    const ys = quad.map((p) => p[1]);
    const box: [number, number, number, number] = [
      Math.min(...xs),
      Math.min(...ys),
      Math.max(...xs),
      Math.max(...ys),
    ];

    // Put dark text pixel at patch center
    const ci = (cy * w + cx) * 4;
    data[ci] = 10;
    data[ci + 1] = 10;
    data[ci + 2] = 10;

    const out = inpaintPatchesToBuffer({ data, width: w, height: h }, [{ box, quad, angle }], {
      pad: 2,
    });
    const center = pixelAt(out, w, cx, cy);
    assert.equal(center.a, 255);
    assert.ok(Math.abs(center.r - 254) <= 2);
    assert.ok(Math.abs(center.g - 249) <= 2);
    assert.ok(Math.abs(center.b - 195) <= 2);
    assert.equal(pixelAt(out, w, 5, 5).a, 0);
  });
});
