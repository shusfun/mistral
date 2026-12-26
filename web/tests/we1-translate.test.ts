import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildImageOverlays,
  formatEngineLabel,
  formatEngineOptionLabel,
  formatOcrDuration,
  formatSegmentSourceLabel,
  formatStageHint,
  pickTranslatePrimaryAction,
  shouldShowOcrNotice,
} from "../src/pages/translate/helpers";

test("WE1-E2: 文本模式不显示 OCR 提示", () => {
  // 文本模式无论 OCR 安装状态、错误或任务状态如何，一律不显示 OCR 提示。
  assert.equal(
    shouldShowOcrNotice({ mode: "text", ocrInstalled: false }),
    false,
  );
  assert.equal(
    shouldShowOcrNotice({
      mode: "text",
      ocrInstalled: false,
      ocrInstalling: true,
      ocrError: "boom",
      opState: "failed",
    }),
    false,
  );
  assert.equal(
    shouldShowOcrNotice({ mode: "text", ocrInstalled: true, opState: "cancelled" }),
    false,
  );

  // 图片模式按未安装/安装中/错误/失败/中断/取消状态显示。
  assert.equal(
    shouldShowOcrNotice({ mode: "image", ocrInstalled: false }),
    true,
  );
  assert.equal(
    shouldShowOcrNotice({ mode: "image", ocrInstalled: true, ocrInstalling: true }),
    true,
  );
  assert.equal(
    shouldShowOcrNotice({ mode: "image", ocrInstalled: true, ocrError: "network error" }),
    true,
  );
  assert.equal(
    shouldShowOcrNotice({ mode: "image", ocrInstalled: true, opState: "failed" }),
    true,
  );
  assert.equal(
    shouldShowOcrNotice({ mode: "image", ocrInstalled: true, opState: "interrupted" }),
    true,
  );
  assert.equal(
    shouldShowOcrNotice({ mode: "image", ocrInstalled: true, opState: "cancelled" }),
    true,
  );
  assert.equal(
    shouldShowOcrNotice({ mode: "image", ocrInstalled: true, opState: "success" }),
    false,
  );
  assert.equal(
    shouldShowOcrNotice({ mode: "image", ocrInstalled: true }),
    false,
  );
});

test("WE1-E2: 主按钮唯一", () => {
  assert.equal(
    pickTranslatePrimaryAction({ mode: "image", ocrInstalled: false }),
    "install-ocr",
  );
  assert.equal(
    pickTranslatePrimaryAction({ mode: "image", ocrInstalled: true }),
    "translate",
  );
  assert.equal(
    pickTranslatePrimaryAction({ mode: "text", ocrInstalled: false }),
    "translate",
  );
  assert.equal(
    pickTranslatePrimaryAction({ mode: "text", ocrInstalled: true }),
    "translate",
  );
});

test("WE1-E2: 引擎下拉显示文案（中英）", () => {
  assert.equal(formatEngineLabel("", "zh-CN"), "引擎：自动（按渠道顺序）");
  assert.equal(formatEngineLabel("cloud-only", "zh-CN"), "引擎：只用云端");
  assert.equal(formatEngineLabel("local-only", "zh-CN"), "引擎：只用本地");

  assert.equal(formatEngineLabel("", "en"), "Engine: Auto (route order)");
  assert.equal(formatEngineLabel("cloud-only", "en"), "Engine: Cloud only");
  assert.equal(formatEngineLabel("local-only", "en"), "Engine: Local only");

  assert.equal(formatEngineOptionLabel("", "zh-CN"), "自动（按渠道顺序）");
  assert.equal(formatEngineOptionLabel("cloud-only", "en"), "Cloud only");
});

test("WE1-E2: 段落来源标注显示缓存 / 人工修订 / 渠道名", () => {
  const channels = [{ id: "ch_openai", label: "OpenAI 主力" }];
  assert.equal(
    formatSegmentSourceLabel(
      { index: 0, source: "a", status: "done", channel: "cache" },
      "zh-CN",
      channels,
    ),
    "缓存",
  );
  assert.equal(
    formatSegmentSourceLabel(
      { index: 0, source: "a", status: "done", channel: "revision", source_kind: "user" },
      "zh-CN",
      channels,
    ),
    "人工修订",
  );
  assert.equal(
    formatSegmentSourceLabel(
      { index: 0, source: "a", status: "done", channel: "cloud", route_id: "ch_openai" },
      "zh-CN",
      channels,
    ),
    "OpenAI 主力",
  );
  assert.equal(
    formatSegmentSourceLabel(
      { index: 0, source: "a", status: "done", channel: "cloud" },
      "zh-CN",
      channels,
    ),
    "云端",
  );
  assert.equal(
    formatSegmentSourceLabel(
      { index: 0, source: "a", status: "done", source_kind: "verbatim", channel: "verbatim" },
      "zh-CN",
      channels,
    ),
    "代码",
  );
});

test("WE1-E2: OCR 与阶段耗时使用新 formatDuration", () => {
  assert.equal(formatOcrDuration(420, "zh-CN"), "OCR 420 ms");
  assert.equal(formatOcrDuration(1500, "zh-CN"), "OCR 1.5 秒");
  assert.equal(formatStageHint(2300, "zh-CN"), "正在启动本地模型… 2.3 秒");
  assert.equal(formatStageHint(2300, "en"), "Starting local model… 2.3 s");
});

test("WE1-E2: buildImageOverlays 按裁剪区域映射坐标并跳过 verbatim", () => {
  const overlays = buildImageOverlays(
    [
      {
        index: 0,
        source: "hello\nworld",
        translation: "你好\n世界",
        status: "done",
        box: [0.1, 0.2, 0.5, 0.6],
      },
      {
        index: 1,
        source: "```js\n1\n```",
        translation: "```js\n1\n```",
        source_kind: "verbatim",
        channel: "verbatim",
        status: "done",
        box: [0.1, 0.1, 0.2, 0.2],
      },
    ],
    { nx0: 0.2, ny0: 0.1, nx1: 0.8, ny1: 0.9 },
  );
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0].sourceLines, 2);
  assert.ok(Math.abs(overlays[0].box[0] - 0.26) < 1e-9);
  assert.ok(Math.abs(overlays[0].box[1] - 0.26) < 1e-9);
  assert.ok(Math.abs(overlays[0].box[2] - 0.5) < 1e-9);
  assert.ok(Math.abs(overlays[0].box[3] - 0.58) < 1e-9);
});
