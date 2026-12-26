import { Button, Disclosure, Slider } from "@shared/design-system";
import type { TranslationStyleConfig } from "../types";

export function BilingualTypographyDisclosure({
  styleCfg,
  isReadingDirty,
  en,
  onChangeStyle,
  onResetStyle,
}: {
  styleCfg: Required<TranslationStyleConfig>;
  isReadingDirty: boolean;
  en: boolean;
  onChangeStyle: (
    updater: (
      current: Required<TranslationStyleConfig>,
    ) => Required<TranslationStyleConfig>,
  ) => void;
  onResetStyle: () => void;
}) {
  return (
    <Disclosure
      summary={
        en ? "Bilingual Typography & Live Preview" : "双语对照排版微调与预览"
      }
    >
      <div class="qy-grid-2">
        <Slider
          label={en ? "Opacity" : "译文不透明度"}
          min={0.5}
          max={1}
          step={0.02}
          value={styleCfg.opacity}
          onValueInput={(value) =>
            onChangeStyle((current) => ({ ...current, opacity: value }))
          }
        />
        <Slider
          label={en ? "Spacing" : "上下间距"}
          min={0}
          max={16}
          step={1}
          unit="px"
          value={styleCfg.gapPx}
          onValueInput={(value) =>
            onChangeStyle((current) => ({ ...current, gapPx: value }))
          }
        />
        <Slider
          label={en ? "Bar width" : "引线粗细"}
          min={0}
          max={6}
          step={1}
          unit="px"
          value={styleCfg.strokePx}
          onValueInput={(value) =>
            onChangeStyle((current) => ({ ...current, strokePx: value }))
          }
        />
        <Slider
          label={en ? "Left inset" : "左侧缩进"}
          min={0}
          max={20}
          step={1}
          unit="px"
          value={styleCfg.insetPx}
          onValueInput={(value) =>
            onChangeStyle((current) => ({ ...current, insetPx: value }))
          }
        />
      </div>
      <div class="copy-box" style={{ marginTop: "10px", display: "block" }}>
        <p style={{ margin: 0, fontSize: "var(--font-sm)" }}>
          Clear, fast, local-first web translation without page clutter.
          <span
            style={{
              display: "block",
              opacity: styleCfg.opacity,
              marginBlockStart: `${styleCfg.gapPx}px`,
              borderInlineStart: `${styleCfg.strokePx}px solid color-mix(in srgb, currentColor 28%, transparent)`,
              paddingInlineStart: `${styleCfg.insetPx}px`,
            }}
          >
            清晰、快速、本地优先的网页翻译，不打扰原有页面排版。
          </span>
        </p>
      </div>
      <div class="actions" style={{ marginBottom: 0, alignItems: "center" }}>
        <Button size="sm" onClick={onResetStyle}>
          {en ? "Reset Style" : "恢复默认样式"}
        </Button>
        {isReadingDirty ? (
          <span class="hint" style={{ margin: 0 }}>
            {en
              ? "Click 'Save Preferences' above to apply."
              : "修改后点击上方「保存阅读设置」生效。"}
          </span>
        ) : null}
      </div>
    </Disclosure>
  );
}
