import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharedRules from "../../shared/translation-rules.json";
import { formatBytes } from "../src/format";
import {
  buildTargetLangOptions,
  deriveColdStartView,
  deriveOcrStatusView,
} from "../src/pages/settings/model";

const here = path.dirname(fileURLToPath(import.meta.url));
const advancedGroupPath = path.resolve(here, "../src/pages/settings/AdvancedGroup.tsx");
const translationGroupPath = path.resolve(here, "../src/pages/settings/TranslationGroup.tsx");
const generalGroupPath = path.resolve(here, "../src/pages/settings/GeneralGroup.tsx");
const storageGroupPath = path.resolve(here, "../src/pages/settings/StorageGroup.tsx");
const settingsCssPath = path.resolve(here, "../src/pages/settings/settings.css");

function readText(filePath: string): string {
  return fs.readFileSync(filePath, "utf8");
}

function extractBlock(css: string, selectorStart: string): string {
  const idx = css.indexOf(selectorStart);
  assert.notEqual(idx, -1, `未找到 CSS 块: ${selectorStart}`);
  const open = css.indexOf("{", idx);
  assert.notEqual(open, -1, `未找到 CSS 块左大括号: ${selectorStart}`);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(idx, i + 1);
    }
  }
  assert.fail(`CSS 块未闭合: ${selectorStart}`);
}

test("buildTargetLangOptions: 标签只含语言名，不含括号语言代码，代码放在 title", () => {
  const zhOpts = buildTargetLangOptions(sharedRules.targetLanguages, false);
  const enOpts = buildTargetLangOptions(sharedRules.targetLanguages, true);

  assert.equal(zhOpts.length, sharedRules.targetLanguages.length);
  for (let i = 0; i < sharedRules.targetLanguages.length; i += 1) {
    const lang = sharedRules.targetLanguages[i];
    assert.equal(zhOpts[i].value, lang.code);
    assert.equal(zhOpts[i].title, lang.code);
    assert.equal(zhOpts[i].label, lang.zhLabel);
    assert.equal(zhOpts[i].label.includes(`（${lang.code}）`), false);
    assert.equal(zhOpts[i].label.includes(`(${lang.code})`), false);

    assert.equal(enOpts[i].value, lang.code);
    assert.equal(enOpts[i].title, lang.code);
    assert.equal(enOpts[i].label, lang.enLabel);
    assert.equal(enOpts[i].label.includes(`（${lang.code}）`), false);
    assert.equal(enOpts[i].label.includes(`(${lang.code})`), false);
  }
});

test("TranslationGroup.tsx: 默认目标语言不再拼接语言代码括号，冷启动提供渠道页直达", () => {
  const src = readText(translationGroupPath);
  assert.equal(src.includes("（${l.code}）"), false, "中文选项标签不应拼接（zh-CN）");
  assert.equal(src.includes("(${l.code})"), false, "英文选项标签不应拼接 (zh-CN)");
  assert.ok(src.includes("buildTargetLangOptions"), "应复用 buildTargetLangOptions");
  assert.ok(src.includes("deriveColdStartView"), "应复用 deriveColdStartView");
  assert.ok(src.includes("去渠道页调整"), "冷启动不可用时应提供「去渠道页调整」入口");
  assert.ok(
    src.includes('location.hash = "#channels"') || src.includes('onNavigate("channels")'),
    "应跳转到渠道页",
  );
});

test("deriveColdStartView: 有阻塞原因时禁用并提示暂不可用，无原因时可用（负向）", () => {
  const blockedZh = deriveColdStartView("先下载并启用本地模型", false);
  assert.equal(blockedZh.disabled, true);
  assert.ok(
    blockedZh.note.startsWith("暂不可用："),
    `期望以「暂不可用：」开头，实际: ${blockedZh.note}`,
  );
  assert.ok(blockedZh.note.includes("先下载并启用本地模型"));
  assert.equal(blockedZh.showChannelsLink, true);

  const blockedEn = deriveColdStartView("Download and enable the local model first", true);
  assert.equal(blockedEn.disabled, true);
  assert.ok(blockedEn.note.startsWith("Unavailable:"));
  assert.equal(blockedEn.showChannelsLink, true);

  const enabledZh = deriveColdStartView("", false);
  assert.equal(enabledZh.disabled, false);
  assert.equal(enabledZh.showChannelsLink, false);
  assert.equal(enabledZh.note.startsWith("暂不可用"), false);

  const enabledWhitespace = deriveColdStartView("   ", true);
  assert.equal(enabledWhitespace.disabled, false);
  assert.equal(enabledWhitespace.showChannelsLink, false);
});

test("AdvancedGroup.tsx 与 settings.css: 占位改说明句，危险区独立成 .st-danger-zone 且不含 --status-", () => {
  const adv = readText(advancedGroupPath);
  const css = readText(settingsCssPath);

  assert.equal(
    adv.includes('placeholder="https://hf-mirror.com/"'),
    false,
    "下载镜像占位不应使用像已存值的 URL",
  );
  assert.ok(
    adv.includes("每行一个 https:// 地址，留空用官方源"),
    "下载镜像占位应为中文说明句",
  );
  assert.equal(
    adv.includes("epficbaecbjclndbkkkdoliihpnbdejm"),
    false,
    "扩展 ID 占位不应出现真实样子的 32 位 ID",
  );
  assert.ok(
    adv.includes("每行一个扩展 ID，留空只允许随附的轻译扩展"),
    "扩展 ID 占位应为中文说明句",
  );
  assert.ok(adv.includes("例如"), "示例说明应在 description 中以「例如」表述");

  assert.equal(adv.includes("st-danger-divider"), false, "危险区不应再使用 .st-danger-divider");
  assert.ok(adv.includes("st-danger-zone"), "危险区应独立包裹为 .st-danger-zone");
  assert.equal(css.includes(".st-danger-divider"), false, "settings.css 不应保留 .st-danger-divider");

  const dangerBlock = extractBlock(css, ".st-danger-zone {");
  assert.match(dangerBlock, /margin-top:\s*var\(--space-[678]\);/, "危险区上方间距应 >= var(--space-6)");
  assert.equal(dangerBlock.includes("--status-"), false, ".st-danger-zone 不得直接写 --status-*");
  assert.equal(css.includes("--status-"), false, "settings.css 不得直接写 --status-*");
});

test("deriveOcrStatusView: 未安装直说「未安装」，已安装直说「已安装」", () => {
  const uninstalledZh = deriveOcrStatusView(
    { installed: false, downloadSizeLabel: "约 137 MiB" },
    "zh-CN",
    formatBytes,
  );
  assert.equal(uninstalledZh.state, "off");
  assert.equal(uninstalledZh.statusLabel, "未安装 · 下载约 137 MiB");
  assert.ok(uninstalledZh.statusLabel.includes("未安装"));

  const uninstalledEn = deriveOcrStatusView(
    { installed: false, downloadSizeLabel: "~137 MiB" },
    "en",
    formatBytes,
  );
  assert.ok(uninstalledEn.statusLabel.includes("Not installed"));

  const installedZh = deriveOcrStatusView(
    { installed: true, running: true, engine: "RapidOCR", diskBytes: 143654912, downloadSizeLabel: "约 137 MiB" },
    "zh-CN",
    formatBytes,
  );
  assert.equal(installedZh.state, "ok");
  assert.ok(installedZh.statusLabel.startsWith("已安装 · 占用 "));
  assert.ok(installedZh.statusLabel.includes("已安装"));

  const storageSrc = readText(storageGroupPath);
  assert.ok(storageSrc.includes("deriveOcrStatusView"), "StorageGroup 应使用 deriveOcrStatusView");
});

test("GeneralGroup.tsx 与 settings.css: 快捷键使用正常正文色且禁用开关有禁用样式", () => {
  const generalSrc = readText(generalGroupPath);
  const css = readText(settingsCssPath);

  assert.ok(generalSrc.includes("st-hotkey-input"), "截图快捷键输入应使用 .st-hotkey-input");
  const hotkeyBlock = extractBlock(css, ".st-hotkey-input {");
  assert.match(hotkeyBlock, /color:\s*var\(--color-text\);/, "快捷键文字应使用正文色 --color-text");
  const disabledSwitchBlock = extractBlock(css, ".st-content .switch-control:disabled {");
  assert.match(disabledSwitchBlock, /cursor:\s*not-allowed;/, "禁用开关应显示 not-allowed 光标");
});
