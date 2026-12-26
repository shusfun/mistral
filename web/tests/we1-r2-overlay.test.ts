import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PixelBuffer } from "../src/image-overlay-color.ts";
import {
  buildOverlayFillRects,
  sampleEraseGradient,
} from "../src/image-overlay-erase.ts";
import { wrapOverlayTextLines } from "../src/image-overlay-wrap.ts";

function makeHorizontalGradientBuffer(
  width: number,
  height: number,
  from: { r: number; g: number; b: number },
  to: { r: number; g: number; b: number },
): PixelBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const t = x / Math.max(1, width - 1);
      const i = (y * width + x) * 4;
      data[i] = Math.round(from.r + (to.r - from.r) * t);
      data[i + 1] = Math.round(from.g + (to.g - from.g) * t);
      data[i + 2] = Math.round(from.b + (to.b - from.b) * t);
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

function makeSolidBuffer(
  width: number,
  height: number,
  rgb: { r: number; g: number; b: number },
): PixelBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgb.r;
    data[i + 1] = rgb.g;
    data[i + 2] = rgb.b;
    data[i + 3] = 255;
  }
  return { data, width, height };
}

describe("WE1-R2: overlay fill rect hugs actual text instead of blank expansion", () => {
  it("sizes fill width to origBox union actual textWidth + 2*padX", () => {
    const origBox = { x: 100, y: 80, width: 150, height: 40 };
    const finalBox = { x: 100, y: 80, width: 300, height: 40 };
    const padX = 4;
    const textWidth = 180;

    const [fill] = buildOverlayFillRects([
      {
        index: 0,
        origBox,
        finalBox,
        fillColor: "rgb(40, 20, 70)",
        backgroundColor: { r: 40, g: 20, b: 70 },
        textWidth,
        padX,
      } as Parameters<typeof buildOverlayFillRects>[0][number],
    ]);

    assert.ok(fill.width <= textWidth + 2 * padX, `fill too wide: ${fill.width}`);
    assert.ok(fill.width >= origBox.width, `fill narrower than origBox: ${fill.width}`);
    assert.ok(fill.x <= origBox.x, "must cover origBox left edge");
    assert.ok(fill.x + fill.width >= origBox.x + origBox.width, "must cover origBox right edge");
    assert.ok(fill.y <= origBox.y, "must cover origBox top edge");
    assert.ok(fill.y + fill.height >= origBox.y + origBox.height, "must cover origBox bottom edge");
  });

  it("still fully covers origBox when translated text is narrower than origBox", () => {
    const origBox = { x: 100, y: 80, width: 200, height: 40 };
    const finalBox = { x: 100, y: 80, width: 300, height: 40 };

    const [fill] = buildOverlayFillRects([
      {
        index: 0,
        origBox,
        finalBox,
        fillColor: "rgb(40, 20, 70)",
        backgroundColor: { r: 40, g: 20, b: 70 },
        textWidth: 110,
        padX: 3,
      } as Parameters<typeof buildOverlayFillRects>[0][number],
    ]);

    assert.equal(fill.x, 100);
    assert.equal(fill.width, 200);
  });

  it("returns kind=gradient with start/end colors on gradient background", () => {
    const buf = makeHorizontalGradientBuffer(
      300,
      80,
      { r: 50, g: 20, b: 95 },
      { r: 225, g: 95, b: 30 },
    );
    const gradient = sampleEraseGradient(buf, { box: [0.1, 0.25, 0.85, 0.75] });
    assert.equal(gradient.isGradient, true);

    const [fill] = buildOverlayFillRects([
      {
        index: 0,
        origBox: { x: 30, y: 20, width: 150, height: 40 },
        finalBox: { x: 30, y: 20, width: 225, height: 40 },
        fillColor: "rgb(120, 50, 70)",
        textWidth: 180,
        padX: 3,
        gradient,
      } as Parameters<typeof buildOverlayFillRects>[0][number],
    ]);

    const typed = fill as typeof fill & {
      kind?: string;
      backgroundCss?: string;
      startColor?: { r: number; g: number; b: number };
      endColor?: { r: number; g: number; b: number };
    };
    assert.equal(typed.kind, "gradient");
    assert.ok(typed.backgroundCss?.includes("linear-gradient("));
    assert.deepEqual(typed.startColor, gradient.startColor);
    assert.deepEqual(typed.endColor, gradient.endColor);
  });

  it("returns kind=solid on uniform background", () => {
    const buf = makeSolidBuffer(200, 80, { r: 248, g: 250, b: 252 });
    const gradient = sampleEraseGradient(buf, { box: [0.1, 0.25, 0.8, 0.75] });

    const [fill] = buildOverlayFillRects([
      {
        index: 0,
        origBox: { x: 20, y: 20, width: 140, height: 40 },
        finalBox: { x: 20, y: 20, width: 140, height: 40 },
        fillColor: "rgb(248, 250, 252)",
        gradient,
      } as Parameters<typeof buildOverlayFillRects>[0][number],
    ]);

    const typed = fill as typeof fill & { kind?: string; backgroundCss?: string };
    assert.equal(typed.kind, "solid");
    assert.equal(typed.backgroundCss, "rgb(248, 250, 252)");
  });
});

describe("WE1-R2: single CJK character words do not orphan at line end", () => {
  const measure = (s: string) => [...s].length * 10;

  it("keeps 仍 together with 可 instead of ending line 1 with 仍", () => {
    const lines = wrapOverlayTextLines(
      "离线草稿仍可在笔记本上继续编辑。",
      50,
      measure,
      "zh-CN",
    );
    assert.ok(lines.length >= 2, `expected wrapping: ${JSON.stringify(lines)}`);
    assert.ok(
      !lines[0].endsWith("仍"),
      `first line should not end with 仍: ${JSON.stringify(lines)}`,
    );
    assert.ok(
      lines.some((line) => line.includes("仍可")),
      `expected 仍可 kept together on one line: ${JSON.stringify(lines)}`,
    );
  });

  it("still preserves 十二 and kinsoku rules", () => {
    const twelve = wrapOverlayTextLines("今天是十二月二十六日", 40, measure, "zh-CN");
    assert.ok(twelve.some((l) => l.includes("十二")), JSON.stringify(twelve));

    const punct = wrapOverlayTextLines("人工智能，真的吗。", 40, measure, "zh-CN");
    for (const line of punct) {
      assert.ok(!line.startsWith("，"), JSON.stringify(punct));
      assert.ok(!line.startsWith("。"), JSON.stringify(punct));
    }

    assert.deepEqual(wrapOverlayTextLines("测试", 0, measure, "zh-CN"), ["测", "试"]);
  });
});
