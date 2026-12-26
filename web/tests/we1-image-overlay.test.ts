import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildOverlayFillRects,
  computeFinalDrawBoxFromExpansion,
  resolveOpaqueOverlayBg,
} from "../src/image-overlay-erase.ts";
import { computeMaxBoxExpansion } from "../src/image-overlay-geometry.ts";
import {
  deriveOverlayRenderState,
  wrapOverlayTextLines,
} from "../src/image-overlay-wrap.ts";

describe("V02-1: translated overlay opaque fill covers expanded draw box", () => {
  it("covers the full expanded draw box with the exact sampled opaque background color", () => {
    const stageW = 1000;
    const stageH = 500;
    const origNormBox: [number, number, number, number] = [0.1, 0.2, 0.3, 0.3];
    const expansion = computeMaxBoxExpansion(origNormBox, [
      [0.6, 0.2, 0.8, 0.3],
      [0.1, 0.55, 0.4, 0.65],
    ]);
    assert.ok(expansion.maxX1 > origNormBox[2], "expected right expansion");
    assert.ok(expansion.maxY1 > origNormBox[3], "expected bottom expansion");

    const origBox = {
      x: origNormBox[0] * stageW,
      y: origNormBox[1] * stageH,
      width: (origNormBox[2] - origNormBox[0]) * stageW,
      height: (origNormBox[3] - origNormBox[1]) * stageH,
    };
    const finalBox = computeFinalDrawBoxFromExpansion(
      origNormBox,
      expansion,
      stageW,
      stageH,
    );
    const sampledBg = { r: 241, g: 245, b: 249 };
    const fillColor = resolveOpaqueOverlayBg(sampledBg);
    assert.equal(fillColor, "rgb(241, 245, 249)");

    const rects = buildOverlayFillRects([
      {
        index: 0,
        origBox,
        finalBox,
        backgroundColor: sampledBg,
        fillColor: "rgba(241, 245, 249, 0.64)",
      },
    ]);

    assert.equal(rects.length, 1);
    const fill = rects[0];
    assert.equal(fill.fillColor, "rgb(241, 245, 249)");
    assert.ok(fill.x <= Math.min(origBox.x, finalBox.x));
    assert.ok(fill.y <= Math.min(origBox.y, finalBox.y));
    assert.ok(
      fill.x + fill.width >=
        Math.max(origBox.x + origBox.width, finalBox.x + finalBox.width),
    );
    assert.ok(
      fill.y + fill.height >=
        Math.max(origBox.y + origBox.height, finalBox.y + finalBox.height),
    );
    assert.ok(fill.width * fill.height >= finalBox.width * finalBox.height);
    assert.ok(fill.width * fill.height > origBox.width * origBox.height);
  });
});

describe("V02-1: word-aware CJK/Latin line wrapping with kinsoku", () => {
  const charMeasure = (s: string) => Array.from(s).length * 10;

  it("does not split Chinese word 十二 across lines", () => {
    const lines = wrapOverlayTextLines("今天是十二月二十六日", 40, charMeasure, "zh-CN");
    assert.ok(lines.length >= 2);
    for (let i = 1; i < lines.length; i++) {
      assert.ok(
        !(lines[i - 1].endsWith("十") && lines[i].startsWith("二")),
        `word 十二 was split across lines: ${JSON.stringify(lines)}`,
      );
    }
    assert.ok(
      lines.some((line) => line.includes("十二")),
      `expected 十二 on a single line: ${JSON.stringify(lines)}`,
    );
  });

  it("wraps English text at space boundaries", () => {
    const lines = wrapOverlayTextLines("hello world foo", 110, charMeasure, "en");
    assert.deepEqual(lines, ["hello world", "foo"]);
  });

  it("breaks an overlong single word by characters when wider than maxWidth", () => {
    const lines = wrapOverlayTextLines("abcdefghij", 40, charMeasure, "en");
    assert.deepEqual(lines, ["abcd", "efgh", "ij"]);
  });

  it("keeps closing punctuation off line start (kinsoku)", () => {
    const lines = wrapOverlayTextLines("人工智能，真的吗。", 40, charMeasure, "zh-CN");
    for (const line of lines) {
      assert.ok(!line.startsWith("，"), `line started with ，: ${JSON.stringify(lines)}`);
      assert.ok(!line.startsWith("。"), `line started with 。: ${JSON.stringify(lines)}`);
    }
    const openBracketLines = wrapOverlayTextLines("请看（说明", 30, charMeasure, "zh-CN");
    for (const line of openBracketLines) {
      assert.ok(
        !line.endsWith("（"),
        `line ended with （: ${JSON.stringify(openBracketLines)}`,
      );
    }
  });

  it("makes strict forward progress for degenerate empty text and zero width", () => {
    assert.deepEqual(wrapOverlayTextLines("", 40, charMeasure, "zh-CN"), [""]);
    assert.deepEqual(wrapOverlayTextLines("测试", 0, charMeasure, "zh-CN"), ["测", "试"]);
  });
});

describe("overlay render state machine", () => {
  it("returns idle when inactive or no overlays", () => {
    assert.deepEqual(
      deriveOverlayRenderState({
        active: false,
        hasOverlays: true,
        loading: true,
        ready: false,
        error: false,
      }),
      { status: "idle", showSpinner: false, actions: [] },
    );
    assert.deepEqual(
      deriveOverlayRenderState({
        active: true,
        hasOverlays: false,
        loading: false,
        ready: true,
        error: false,
      }),
      { status: "idle", showSpinner: false, actions: [] },
    );
  });

  it("returns rendering with spinner before ready", () => {
    assert.deepEqual(
      deriveOverlayRenderState({
        active: true,
        hasOverlays: true,
        loading: true,
        ready: false,
        error: false,
      }),
      { status: "rendering", showSpinner: true, actions: [] },
    );
  });

  it("returns show-original and retry actions on error", () => {
    assert.deepEqual(
      deriveOverlayRenderState({
        active: true,
        hasOverlays: true,
        loading: false,
        ready: false,
        error: true,
      }),
      { status: "error", showSpinner: false, actions: ["show-original", "retry"] },
    );
  });

  it("returns ready without spinner or actions when rendered", () => {
    assert.deepEqual(
      deriveOverlayRenderState({
        active: true,
        hasOverlays: true,
        loading: false,
        ready: true,
        error: false,
      }),
      { status: "ready", showSpinner: false, actions: [] },
    );
  });
});
