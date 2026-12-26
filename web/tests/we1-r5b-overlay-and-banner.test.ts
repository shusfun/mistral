import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as erase from "../src/image-overlay-erase.ts";
import { wrapOverlayTextLines } from "../src/image-overlay-wrap.ts";
import type { ChannelView } from "../src/llm-types.ts";
import { pickTranslateBanner } from "../src/pages/translate/translate-banners.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webSrcDir = path.resolve(__dirname, "../src");

function extractCssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `expected CSS rule for ${selector}`);
  return match[2];
}

const makeChannel = (
  id: string,
  label: string,
  extra: Partial<ChannelView> = {},
): ChannelView =>
  ({
    id,
    label,
    kind: "llm",
    base_url: "https://example.com/v1",
    has_key: true,
    enabled: true,
    params: {
      temperature: 0,
      max_tokens: 1024,
      disable_thinking: false,
    },
    ...extra,
  }) as ChannelView;

describe("WE1-R5b item 1: overlay frame hugs fillRect and removes box-shadow halo", () => {
  it("exports finalizeOverlayFrame returning exact fillRect bounds", () => {
    const fn = (erase as Record<string, unknown>).finalizeOverlayFrame;
    assert.equal(typeof fn, "function", "finalizeOverlayFrame must be exported from image-overlay-erase.ts");
    const finalize = fn as (input: {
      candidate: { x: number; y: number; width: number; height: number };
      fillRect: { x: number; y: number; width: number; height: number };
    }) => { x: number; y: number; width: number; height: number };

    const result = finalize({
      candidate: { x: 80, y: 60, width: 420, height: 64 },
      fillRect: { x: 80, y: 60, width: 240, height: 48 },
    });
    assert.deepEqual(result, { x: 80, y: 60, width: 240, height: 48 });

    const degenerate = finalize({
      candidate: { x: 0, y: 0, width: 100, height: 40 },
      fillRect: { x: Number.NaN, y: Number.NaN, width: -5, height: Number.POSITIVE_INFINITY },
    });
    assert.deepEqual(degenerate, { x: 0, y: 0, width: 0, height: 0 });
  });

  it("removes box-shadow and non-hover outline from .mg-image-overlay-box and adds 2px edge mask", () => {
    const css = fs.readFileSync(
      path.join(webSrcDir, "components/image-translation/image-translation.css"),
      "utf8",
    );
    const baseBlock = extractCssBlock(css, ".mg-image-overlay-box");
    assert.ok(
      !/box-shadow\s*:/i.test(baseBlock),
      `.mg-image-overlay-box must not declare box-shadow:\n${baseBlock}`,
    );
    assert.ok(
      !/outline\s*:|outline-color\s*:/i.test(baseBlock),
      `.mg-image-overlay-box non-hover rule must not declare outline:\n${baseBlock}`,
    );

    const beforeBlock = extractCssBlock(css, ".mg-image-overlay-box::before");
    assert.ok(/mask-image\s*:/i.test(beforeBlock), "expected mask-image on ::before");
    assert.ok(/-webkit-mask-image\s*:/i.test(beforeBlock), "expected -webkit-mask-image on ::before");
    assert.ok(beforeBlock.includes("2px"), "expected 2px fade in mask-image");

    const hoverBlock = extractCssBlock(css, ".mg-image-overlay-box:hover");
    assert.ok(/outline\s*:|outline-color\s*:/i.test(hoverBlock), "expected outline on :hover");
  });

  it("uses finalizeOverlayFrame in all branches of ImageOverlayItem.tsx and canvas-render.ts without shadow halo", () => {
    const itemSrc = fs.readFileSync(
      path.join(webSrcDir, "components/image-translation/ImageOverlayItem.tsx"),
      "utf8",
    );
    assert.ok(
      !itemSrc.includes("--mg-overlay-shadow"),
      "ImageOverlayItem.tsx must not set --mg-overlay-shadow",
    );
    assert.ok(
      !itemSrc.includes("coverW"),
      "ImageOverlayItem.tsx must not use coverW instead of fillRect",
    );
    const itemCalls = itemSrc.match(/finalizeOverlayFrame\(/g) ?? [];
    assert.equal(itemCalls.length, 2, "expected finalizeOverlayFrame in both non-rotated and rotated branches");

    const canvasSrc = fs.readFileSync(
      path.join(webSrcDir, "components/image-translation/canvas-render.ts"),
      "utf8",
    );
    assert.ok(
      !canvasSrc.includes("shadowColor") && !canvasSrc.includes("shadowBlur"),
      "canvas-render.ts must not draw shadow halo around overlay fill rects",
    );
    assert.ok(
      !canvasSrc.includes("coverW"),
      "canvas-render.ts must not use coverW instead of fillRect",
    );
    const canvasCalls = canvasSrc.match(/finalizeOverlayFrame\(/g) ?? [];
    assert.equal(canvasCalls.length, 2, "expected finalizeOverlayFrame in both canvas branches");
  });
});

describe("WE1-R5b item 2: Chinese trailing particles do not start a wrapped line", () => {
  const measure = (s: string) => [...s].length * 10;

  it("never starts a line with 了 and never splits 十二", () => {
    const text = "审校人员已在周五下午冻结前解决了十二条待处理批注。";
    for (const maxWidth of [140, 150, 160]) {
      const lines = wrapOverlayTextLines(text, maxWidth, measure, "zh-CN");
      for (const line of lines) {
        assert.ok(
          !line.startsWith("了"),
          `maxWidth=${maxWidth} started a line with 了: ${JSON.stringify(lines)}`,
        );
      }
      assert.ok(
        lines.some((line) => line.includes("十二")),
        `maxWidth=${maxWidth} split 十二: ${JSON.stringify(lines)}`,
      );
    }
  });

  it("keeps other trailing particles (吗呢吧啊着过) off line start", () => {
    const cases: Array<[string, number, string]> = [
      ["今天天气真的很不错吗。", 90, "吗"],
      ["这个方案应该怎么写呢。", 90, "呢"],
      ["我们明天早上出发吧。", 80, "吧"],
      ["这里的风景真的美啊。", 80, "啊"],
      ["他一直认真观察着变化。", 80, "着"],
      ["大家以前从来没有试过。", 90, "过"],
    ];
    for (const [text, maxWidth, particle] of cases) {
      const lines = wrapOverlayTextLines(text, maxWidth, measure, "zh-CN");
      for (const line of lines) {
        assert.ok(
          !line.startsWith(particle),
          `particle ${particle} appeared at line start for maxWidth=${maxWidth}: ${JSON.stringify(lines)}`,
        );
      }
    }
  });

  it("does not split multi-character words containing particle chars like 经过 or 了解", () => {
    const lines = wrapOverlayTextLines("大家先了解整体方案再经过审批。", 60, measure, "zh-CN");
    assert.ok(lines.some((l) => l.includes("了解")), `了解 was split: ${JSON.stringify(lines)}`);
    assert.ok(lines.some((l) => l.includes("经过")), `经过 was split: ${JSON.stringify(lines)}`);
  });
});

describe("WE1-R5b item 3: degraded translate banner reason ends with a sentence period", () => {
  it("appends Chinese period 。 in zh and period . in en while leaving impact unchanged", () => {
    const base = {
      noSourceDisplayError: null,
      hasCloudChannel: true,
      routing: "",
      routeOrder: ["ch_openai", "ch_backup"],
      channels: [
        makeChannel("ch_openai", "OpenAI"),
        makeChannel("ch_backup", "Backup"),
      ],
      routeHealth: {
        ch_openai: { state: "half_open" as const },
        ch_backup: { state: "ok" as const },
      },
      nowMs: Date.parse("2026-12-26T16:00:00Z"),
    };

    const zh = pickTranslateBanner({ ...base, en: false });
    assert.ok(zh);
    assert.equal(zh.reason, "主渠道 OpenAI 连接失败，已自动改用 Backup。");
    assert.equal(zh.impact, "正在等待试探恢复");

    const en = pickTranslateBanner({ ...base, en: true });
    assert.ok(en);
    assert.equal(en.reason, "Primary channel OpenAI failed to connect, switched to Backup.");
    assert.equal(en.impact, "Waiting to try recovery");
  });
});
