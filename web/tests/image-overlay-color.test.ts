import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  contrastRatio,
  sampleLineColors,
  type OverlayLineGeom,
  type PixelBuffer,
  type RGB,
} from "../src/image-overlay-color.ts";
import {
  groupAdjacentEraseBlocks,
  sampleEraseGradient,
} from "../src/image-overlay-erase.ts";
import {
  computeMaxBoxExpansion,
  getLineAngleRad,
  inferParagraphAlignment,
  isCenteredInContainer,
} from "../src/image-overlay-geometry.ts";
import {
  estimateFontWeight,
  groupColumnLabelIndices,
  groupSiblingLabelIndices,
  smoothColumnWeights,
} from "../src/image-overlay-grouping.ts";

function makeSolidBuffer(width: number, height: number, bg: RGB): PixelBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = bg.r;
    data[i * 4 + 1] = bg.g;
    data[i * 4 + 2] = bg.b;
    data[i * 4 + 3] = 255;
  }
  return { data, width, height };
}

function fillRect(
  buf: PixelBuffer,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: RGB,
) {
  for (let y = Math.max(0, y0); y < Math.min(buf.height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(buf.width, x1); x++) {
      const i = (y * buf.width + x) * 4;
      buf.data[i] = color.r;
      buf.data[i + 1] = color.g;
      buf.data[i + 2] = color.b;
      buf.data[i + 3] = 255;
    }
  }
}

function drawGlyphStrokes(
  buf: PixelBuffer,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  fg: RGB,
) {
  for (let y = y0 + 4; y < y1 - 4; y += 3) {
    for (let x = x0 + 6; x < x1 - 6; x += 4) {
      fillRect(buf, x, y, x + 2, y + 2, fg);
    }
  }
}

function colorClose(a: RGB, b: RGB, tol = 12): boolean {
  return (
    Math.abs(a.r - b.r) <= tol &&
    Math.abs(a.g - b.g) <= tol &&
    Math.abs(a.b - b.b) <= tol
  );
}

describe("sampleLineColors", () => {
  it("white background with dark text", () => {
    const buf = makeSolidBuffer(200, 80, { r: 255, g: 255, b: 255 });
    drawGlyphStrokes(buf, 40, 20, 160, 56, { r: 24, g: 30, b: 42 });
    const line: OverlayLineGeom = { box: [40 / 200, 20 / 80, 160 / 200, 56 / 80] };
    const result = sampleLineColors(buf, line);
    assert.equal(result.complex, false);
    assert.ok(colorClose(result.background, { r: 255, g: 255, b: 255 }, 4));
    assert.ok(colorClose(result.text, { r: 24, g: 30, b: 42 }, 8));
    assert.ok(result.contrastRatio >= 4.5);
  });

  it("dark background with white text", () => {
    const buf = makeSolidBuffer(200, 80, { r: 20, g: 24, b: 33 });
    drawGlyphStrokes(buf, 40, 20, 160, 56, { r: 245, g: 247, b: 250 });
    const line: OverlayLineGeom = { box: [40 / 200, 20 / 80, 160 / 200, 56 / 80] };
    const result = sampleLineColors(buf, line);
    assert.equal(result.complex, false);
    assert.ok(colorClose(result.background, { r: 20, g: 24, b: 33 }, 4));
    assert.ok(colorClose(result.text, { r: 245, g: 247, b: 250 }, 8));
    assert.ok(result.contrastRatio >= 4.5);
  });

  it("blue button with white text", () => {
    const buf = makeSolidBuffer(240, 100, { r: 255, g: 255, b: 255 });
    // Blue button occupies 30..210 x 20..80
    fillRect(buf, 30, 20, 210, 80, { r: 37, g: 99, b: 235 });
    drawGlyphStrokes(buf, 60, 34, 180, 66, { r: 255, g: 255, b: 255 });
    const line: OverlayLineGeom = { box: [60 / 240, 34 / 100, 180 / 240, 66 / 100] };
    const result = sampleLineColors(buf, line);
    assert.equal(result.complex, false);
    assert.ok(colorClose(result.background, { r: 37, g: 99, b: 235 }, 8));
    assert.ok(colorClose(result.text, { r: 255, g: 255, b: 255 }, 8));
    assert.ok(result.contrastRatio >= 4.5);
  });

  it("detects gradient background as complex", () => {
    const width = 240;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const t = x / (width - 1);
        const i = (y * width + x) * 4;
        data[i] = Math.round(28 + t * 210);
        data[i + 1] = Math.round(52 + t * 30);
        data[i + 2] = Math.round(180 - t * 60);
        data[i + 3] = 255;
      }
    }
    const buf: PixelBuffer = { data, width, height };
    drawGlyphStrokes(buf, 40, 30, 200, 70, { r: 255, g: 255, b: 255 });
    const line: OverlayLineGeom = { box: [40 / width, 30 / height, 200 / width, 70 / height] };
    const result = sampleLineColors(buf, line);
    assert.equal(result.complex, true);
    assert.ok(result.backgroundCss.startsWith("rgba("));
    assert.ok(result.contrastRatio >= 4.5);
  });

  it("detects noisy photo-like background as complex", () => {
    const width = 200;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4);
    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return seed % 256;
    };
    for (let i = 0; i < width * height; i++) {
      data[i * 4] = rand();
      data[i * 4 + 1] = rand();
      data[i * 4 + 2] = rand();
      data[i * 4 + 3] = 255;
    }
    const buf: PixelBuffer = { data, width, height };
    const result = sampleLineColors(buf, { box: [0.2, 0.25, 0.8, 0.75] });
    assert.equal(result.complex, true);
    assert.ok(result.backgroundCss.startsWith("rgba("));
    assert.ok(result.contrastRatio >= 4.5);
  });

  it("preserves white text on green button even when contrast is 3.3:1", () => {
    const buf = makeSolidBuffer(240, 100, { r: 255, g: 255, b: 255 });
    fillRect(buf, 30, 20, 210, 80, { r: 22, g: 163, b: 74 });
    drawGlyphStrokes(buf, 60, 34, 180, 66, { r: 255, g: 255, b: 255 });
    const line: OverlayLineGeom = { box: [60 / 240, 34 / 100, 180 / 240, 66 / 100] };
    const result = sampleLineColors(buf, line);
    assert.equal(result.complex, false);
    assert.ok(colorClose(result.text, { r: 255, g: 255, b: 255 }, 8));
    assert.ok(result.contrastRatio < 4.5 && result.contrastRatio > 3.0);
  });

  it("falls back to black or white when foreground is too close to background", () => {
    // Mid-light gray background with low-contrast gray text
    const buf = makeSolidBuffer(200, 80, { r: 190, g: 195, b: 205 });
    drawGlyphStrokes(buf, 40, 20, 160, 56, { r: 130, g: 135, b: 145 });
    const line: OverlayLineGeom = { box: [40 / 200, 20 / 80, 160 / 200, 56 / 80] };
    const result = sampleLineColors(buf, line);
    assert.ok(
      result.contrastRatio >= 4.5,
      `expected contrast >= 4.5, got ${result.contrastRatio}`,
    );
    assert.ok(contrastRatio(result.text, result.background) >= 4.5);
    assert.ok(result.text.r < 32 && result.text.g < 32 && result.text.b < 32);
  });

  it("falls back to white on mid-dark background with unreadable text", () => {
    const buf = makeSolidBuffer(200, 80, { r: 90, g: 95, b: 105 });
    drawGlyphStrokes(buf, 40, 20, 160, 56, { r: 130, g: 135, b: 145 });
    const line: OverlayLineGeom = { box: [40 / 200, 20 / 80, 160 / 200, 56 / 80] };
    const result = sampleLineColors(buf, line);
    assert.ok(result.contrastRatio >= 4.5);
    assert.ok(result.text.r > 240 && result.text.g > 240 && result.text.b > 240);
  });
});

describe("inferParagraphAlignment", () => {
  it("infers left alignment when left edges align", () => {
    const lines: OverlayLineGeom[] = [
      { box: [0.08, 0.1, 0.62, 0.14] },
      { box: [0.08, 0.15, 0.54, 0.19] },
      { box: [0.08, 0.2, 0.36, 0.24] },
    ];
    assert.equal(inferParagraphAlignment(lines), "left");
  });

  it("infers center alignment when centers align tightly", () => {
    const lines: OverlayLineGeom[] = [
      { box: [0.22, 0.1, 0.78, 0.15] },
      { box: [0.32, 0.17, 0.68, 0.22] },
      { box: [0.38, 0.24, 0.62, 0.29] },
    ];
    assert.equal(inferParagraphAlignment(lines), "center");
  });

  it("infers right alignment when right edges align", () => {
    const lines: OverlayLineGeom[] = [
      { box: [0.32, 0.1, 0.9, 0.14] },
      { box: [0.46, 0.15, 0.9, 0.19] },
      { box: [0.64, 0.2, 0.9, 0.24] },
    ];
    assert.equal(inferParagraphAlignment(lines), "right");
  });

  it("infers center for a single centered title on canvas", () => {
    assert.equal(inferParagraphAlignment([{ box: [0.28, 0.08, 0.72, 0.14] }]), "center");
    assert.equal(inferParagraphAlignment([{ box: [0.08, 0.08, 0.52, 0.14] }]), "left");
  });

  it("defaults to left when all lines have equal width", () => {
    const lines: OverlayLineGeom[] = [
      { box: [0.1, 0.1, 0.9, 0.14] },
      { box: [0.1, 0.15, 0.9, 0.19] },
    ];
    assert.equal(inferParagraphAlignment(lines), "left");
  });
});

describe("getLineAngleRad & computeMaxBoxExpansion", () => {
  it("uses explicit finite angle and ignores near-zero jitter", () => {
    assert.equal(getLineAngleRad({ box: [0.1, 0.1, 0.5, 0.2], angle: 0.18 }, 1000, 500), 0.18);
    assert.equal(getLineAngleRad({ box: [0.1, 0.1, 0.5, 0.2], angle: 0.002 }, 1000, 500), 0);
  });

  it("expands right and bottom without overlapping neighbor boxes", () => {
    const target: [number, number, number, number] = [0.1, 0.1, 0.4, 0.2];
    const neighbors: [number, number, number, number][] = [
      [0.52, 0.1, 0.85, 0.22], // right neighbor
      [0.1, 0.31, 0.42, 0.45], // bottom neighbor
      [0.7, 0.7, 0.9, 0.8], // unrelated far neighbor
    ];
    const exp = computeMaxBoxExpansion(target, neighbors);
    assert.ok(exp.maxX1 > 0.4 && exp.maxX1 < 0.52);
    assert.ok(exp.maxY1 > 0.2 && exp.maxY1 < 0.31);
  });
});

describe("sampleEraseGradient", () => {
  it("produces linear-gradient with accurate endpoints when left and right differ", () => {
    const width = 300;
    const height = 80;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const t = x / (width - 1);
        const i = (y * width + x) * 4;
        data[i] = Math.round(20 + t * 180);
        data[i + 1] = Math.round(60 + t * 20);
        data[i + 2] = Math.round(220 - t * 120);
        data[i + 3] = 255;
      }
    }
    const buf: PixelBuffer = { data, width, height };
    const line: OverlayLineGeom = { box: [0.1, 0.25, 0.9, 0.75] };
    const res = sampleEraseGradient(buf, line);
    assert.equal(res.isGradient, true);
    assert.ok(res.backgroundCss.includes("linear-gradient("));
    assert.ok(res.backgroundCss.includes("90deg"));
    assert.ok(colorClose(res.startColor, { r: 38, g: 62, b: 208 }, 10));
    assert.ok(colorClose(res.endColor, { r: 182, g: 78, b: 112 }, 10));
  });

  it("degenerates to solid rgb() on uniform background", () => {
    const buf = makeSolidBuffer(200, 80, { r: 248, g: 250, b: 252 });
    const res = sampleEraseGradient(buf, { box: [0.15, 0.25, 0.85, 0.75] });
    assert.equal(res.isGradient, false);
    assert.equal(res.backgroundCss, "rgb(248, 250, 252)");
    assert.equal(res.complex, false);
  });
});

describe("groupAdjacentEraseBlocks", () => {
  it("merges vertically adjacent axis-aligned lines into one union block", () => {
    const lines: OverlayLineGeom[] = [
      { box: [0.1, 0.1, 0.6, 0.14] },
      { box: [0.1, 0.15, 0.52, 0.19] },
      { box: [0.1, 0.4, 0.55, 0.44] },
    ];
    const blocks = groupAdjacentEraseBlocks(lines, 1000, 600);
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0].box, [0.1, 0.1, 0.6, 0.19]);
    assert.deepEqual(blocks[0].sourceIndices, [0, 1]);
    assert.deepEqual(blocks[1].sourceIndices, [2]);
  });

  it("keeps tilted lines separate", () => {
    const lines: OverlayLineGeom[] = [
      { box: [0.1, 0.1, 0.5, 0.16], angle: 0.12 },
      { box: [0.1, 0.17, 0.5, 0.23], angle: 0.12 },
    ];
    const blocks = groupAdjacentEraseBlocks(lines, 1000, 600);
    assert.equal(blocks.length, 2);
  });
});

describe("isCenteredInContainer", () => {
  it("detects symmetric colored button label as centered", () => {
    const buf = makeSolidBuffer(400, 100, { r: 255, g: 255, b: 255 });
    fillRect(buf, 40, 20, 200, 80, { r: 37, g: 99, b: 235 });
    const line: OverlayLineGeom = { box: [78 / 400, 38 / 100, 162 / 400, 62 / 100] };
    assert.equal(isCenteredInContainer(buf, line, { r: 37, g: 99, b: 235 }), true);
    assert.equal(inferParagraphAlignment([line], 400, 100, buf, { r: 37, g: 99, b: 235 }), "center");
  });

  it("keeps asymmetric left-aligned label inside wide card as left", () => {
    const buf = makeSolidBuffer(400, 100, { r: 255, g: 255, b: 255 });
    fillRect(buf, 20, 20, 380, 80, { r: 37, g: 99, b: 235 });
    const line: OverlayLineGeom = { box: [40 / 400, 38 / 100, 120 / 400, 62 / 100] };
    assert.equal(isCenteredInContainer(buf, line, { r: 37, g: 99, b: 235 }), false);
    assert.equal(inferParagraphAlignment([line], 400, 100, buf, { r: 37, g: 99, b: 235 }), "left");
  });

  it("does not falsely center a headline over a smooth gradient background", () => {
    const width = 400;
    const height = 100;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const t = x / (width - 1);
        const i = (y * width + x) * 4;
        data[i] = Math.round(30 + t * 200);
        data[i + 1] = Math.round(25 + t * 70);
        data[i + 2] = Math.round(80 + t * 30);
        data[i + 3] = 255;
      }
    }
    const buf: PixelBuffer = { data, width, height };
    const line: OverlayLineGeom = { box: [0.08, 0.25, 0.55, 0.7] };
    assert.equal(isCenteredInContainer(buf, line, { r: 90, g: 45, b: 90 }), false);
  });
});

describe("groupSiblingLabelIndices", () => {
  it("groups same-row single-line labels with similar height and separates different rows/heights", () => {
    const groups = groupSiblingLabelIndices([
      { index: 0, box: [0.1, 0.7, 0.22, 0.74], lineCount: 1, lineHeightPx: 24, centerYPx: 432 },
      { index: 1, box: [0.3, 0.7, 0.42, 0.74], lineCount: 1, lineHeightPx: 25, centerYPx: 434 },
      { index: 2, box: [0.5, 0.7, 0.62, 0.74], lineCount: 1, lineHeightPx: 23, centerYPx: 431 },
      // Much taller heading on same band -> separate group
      { index: 3, box: [0.7, 0.68, 0.9, 0.76], lineCount: 1, lineHeightPx: 42, centerYPx: 432 },
      // Same height on a different vertical band -> separate group
      { index: 4, box: [0.1, 0.2, 0.25, 0.24], lineCount: 1, lineHeightPx: 24, centerYPx: 132 },
      // Multi-line paragraph -> excluded from single-line groups
      { index: 5, box: [0.1, 0.7, 0.4, 0.8], lineCount: 2, lineHeightPx: 24, centerYPx: 432 },
    ]);
    assert.deepEqual(groups, [[0, 1, 2], [3], [4]]);
  });
});

describe("estimateFontWeight", () => {
  it("distinguishes regular thin strokes (400) from bold thick strokes (600/700)", () => {
    const w = 160;
    const h = 48;
    // Thin vertical stems (1px wide spaced every 12px) on white background
    const thinBuf = makeSolidBuffer(w, h, { r: 255, g: 255, b: 255 });
    for (let x = 20; x < 140; x += 12) {
      fillRect(thinBuf, x, 10, x + 1, 38, { r: 20, g: 20, b: 20 });
    }
    const line: OverlayLineGeom = { box: [16 / w, 8 / h, 144 / w, 40 / h] };
    const thin = estimateFontWeight(thinBuf, line, { r: 255, g: 255, b: 255 }, { r: 20, g: 20, b: 20 });
    assert.equal(thin.weight, 400);

    // Bold thick vertical stems (5px wide spaced every 12px) on blue background
    const boldBuf = makeSolidBuffer(w, h, { r: 37, g: 99, b: 235 });
    for (let x = 20; x < 140; x += 12) {
      fillRect(boldBuf, x, 10, x + 5, 38, { r: 255, g: 255, b: 255 });
    }
    const bold = estimateFontWeight(boldBuf, line, { r: 37, g: 99, b: 235 }, { r: 255, g: 255, b: 255 });
    assert.ok(bold.weight === 600 || bold.weight === 700, `expected 600/700, got ${bold.weight}`);
  });

  it("detects medium-bold colored strokes on light background with adaptive FWHM threshold", () => {
    const w = 160;
    const h = 48;
    const buf = makeSolidBuffer(w, h, { r: 248, g: 250, b: 252 });
    // Red medium-bold stems (4px core + 1px anti-aliased edge)
    for (let x = 20; x < 140; x += 14) {
      fillRect(buf, x - 1, 10, x + 5, 38, { r: 224, g: 158, b: 158 });
      fillRect(buf, x, 10, x + 4, 38, { r: 185, g: 28, b: 28 });
    }
    const line: OverlayLineGeom = { box: [16 / w, 8 / h, 144 / w, 40 / h] };
    const res = estimateFontWeight(buf, line, { r: 248, g: 250, b: 252 }, { r: 185, g: 28, b: 28 });
    assert.ok(res.weight === 600 || res.weight === 700, `expected bold, got ${res.weight}`);
  });
});

describe("smoothColumnWeights (2 cols x 4 rows)", () => {
  it("smooths left column to 700 and right column to 400 independently of rows", () => {
    const items = [];
    for (let r = 0; r < 4; r++) {
      const cy = 120 + r * 68;
      // Left column: 3 bold (700) + 1 misclassified regular (400) -> all 700
      items.push({
        index: r * 2,
        box: [0.08, (cy - 10) / 600, 0.25, (cy + 10) / 600] as [number, number, number, number],
        lineCount: 1,
        lineHeightPx: 20,
        leftXPx: 80,
        centerXPx: 165,
        centerYPx: cy,
        weight: (r === 2 ? 400 : 700) as 400 | 600 | 700,
      });
      // Right column: 3 regular (400) + 1 misclassified bold (700) -> all 400
      items.push({
        index: r * 2 + 1,
        box: [0.35, (cy - 10) / 600, 0.5, (cy + 10) / 600] as [number, number, number, number],
        lineCount: 1,
        lineHeightPx: 20,
        leftXPx: 350,
        centerXPx: 425,
        centerYPx: cy,
        weight: (r === 1 ? 700 : 400) as 400 | 600 | 700,
      });
    }
    const groups = groupColumnLabelIndices(items);
    assert.equal(groups.length, 2);
    const smoothed = smoothColumnWeights(items);
    for (let r = 0; r < 4; r++) {
      assert.equal(smoothed[r * 2], 700);
      assert.equal(smoothed[r * 2 + 1], 400);
    }
  });
});
