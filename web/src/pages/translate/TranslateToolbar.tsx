import { createPortal } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  IconCheck,
  IconChevronDown,
  SegmentedControl,
  Select,
} from "@shared/design-system";
import sharedRules from "@shared/translation-rules.json";
import { formatDetectedSourceLabel } from "../../translate-input";
import type { DeploymentView } from "../../types";
import { IconMore, IconSwap } from "../../ui/icons";
import { Menu, usePopoverPosition } from "../../ui/overlays";
import { IconButton } from "../../ui/primitives";
import {
  formatEngineLabel,
  formatEngineOptionLabel,
  type TranslateRouting,
} from "./helpers";

export function TranslateToolbar({
  uiLang,
  en,
  sourceLang,
  detectedSourceLang,
  targetLang,
  routing,
  hasCloudChannel,
  selectedDeployment,
  deployments,
  defaultModelName,
  preserveLines,
  canSwap,
  onSourceLangChange,
  onTargetLangChange,
  onSwap,
  onRoutingChange,
  onDeploymentChange,
  onPreserveLinesChange,
}: {
  uiLang: "zh-CN" | "en";
  en: boolean;
  sourceLang: string;
  detectedSourceLang?: string;
  targetLang: string;
  routing: TranslateRouting;
  hasCloudChannel: boolean;
  selectedDeployment: string;
  deployments: DeploymentView[];
  defaultModelName: string;
  preserveLines: boolean;
  canSwap: boolean;
  onSourceLangChange: (value: string) => void;
  onTargetLangChange: (value: string) => void;
  onSwap: () => void;
  onRoutingChange: (value: TranslateRouting) => void;
  onDeploymentChange: (value: string) => void;
  onPreserveLinesChange: (next: boolean) => void;
}) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsTriggerRef = useRef<HTMLSpanElement>(null);
  const [optionsPopEl, setOptionsPopEl] = useState<HTMLDivElement | null>(null);
  const optionsPos = usePopoverPosition(
    optionsOpen,
    optionsTriggerRef.current,
    optionsPopEl,
    "end",
    false,
  );

  useEffect(() => {
    if (!optionsOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        !optionsTriggerRef.current?.contains(target) &&
        !optionsPopEl?.contains(target)
      ) {
        setOptionsOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setOptionsOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [optionsOpen, optionsPopEl]);

  const langOptions = sharedRules.targetLanguages.map((item) => ({
    value: item.code,
    label: en ? item.enLabel : item.zhLabel,
  }));

  const sourceOptions = [
    {
      value: "auto",
      label: formatDetectedSourceLabel(detectedSourceLang, uiLang),
    },
    ...langOptions,
  ];

  const engineOptions: TranslateRouting[] = ["", "cloud-only", "local-only"];

  return (
    <div class="mg-translator-bar">
      <div class="mg-translator-bar-left">
        <div class="mg-lang-pill">
          <div class="mg-lang-select">
            <Select
              aria-label={en ? "Source language" : "源语言"}
              value={sourceLang}
              options={sourceOptions}
              onValueChange={onSourceLangChange}
            />
          </div>
          <IconButton
            class="mg-swap-btn"
            label={en ? "Swap languages" : "互换语言"}
            icon={<IconSwap size={14} />}
            disabled={!canSwap}
            onClick={onSwap}
          />
          <div class="mg-lang-select">
            <Select
              aria-label={en ? "Target language" : "目标语言"}
              value={targetLang}
              options={langOptions}
              onValueChange={onTargetLangChange}
            />
          </div>
        </div>
      </div>

      <div class="mg-translator-bar-right">
        <Menu
          label={en ? "Translation engine" : "翻译引擎"}
          triggerClass="mg-engine-trigger"
          trigger={
            <>
              <span class="mg-engine-trigger-label">
                {formatEngineLabel(routing, uiLang)}
              </span>
              <IconChevronDown size={14} />
            </>
          }
          items={engineOptions.map((opt) => ({
            key: opt || "auto",
            label: formatEngineOptionLabel(opt, uiLang),
            disabled: opt === "cloud-only" && !hasCloudChannel,
            icon: routing === opt ? <IconCheck size={14} /> : undefined,
            onSelect: () => {
              if (opt !== routing) onRoutingChange(opt);
            },
          }))}
        />

        <span ref={optionsTriggerRef} class="mg-options-trigger-wrap">
          <IconButton
            label={en ? "More options" : "更多选项"}
            icon={<IconMore size={16} />}
            aria-expanded={optionsOpen ? "true" : "false"}
            aria-haspopup="dialog"
            onClick={() => setOptionsOpen((open) => !open)}
          />
        </span>
      </div>

      {optionsOpen
        ? createPortal(
            <div
              ref={setOptionsPopEl}
              class="ui-popover mg-options-popover"
              data-open=""
              role="dialog"
              aria-label={en ? "Translation options" : "翻译选项"}
              style={
                optionsPos
                  ? {
                      top: `${optionsPos.top}px`,
                      left: `${optionsPos.left}px`,
                      maxHeight: `${optionsPos.maxHeight}px`,
                    }
                  : { visibility: "hidden" }
              }
            >
              {deployments.length > 1 ? (
                <div class="mg-options-group">
                  <div class="mg-options-label">
                    {en ? "Local instance" : "本地实例"}
                  </div>
                  <Select
                    value={selectedDeployment}
                    options={[
                      {
                        value: "",
                        label: en ? `Default (${defaultModelName})` : "默认实例",
                      },
                      ...deployments
                        .filter((d) => !d.default)
                        .map((d) => ({
                          value: d.id,
                          label: d.id,
                        })),
                    ]}
                    onValueChange={onDeploymentChange}
                  />
                </div>
              ) : null}

              <div class="mg-options-group">
                <div class="mg-options-label">
                  {en ? "Paragraphs" : "段落处理"}
                </div>
                <SegmentedControl
                  value={preserveLines ? "lines" : "smart"}
                  onChange={(m) => onPreserveLinesChange(m === "lines")}
                  options={[
                    { value: "smart", label: en ? "Smart Merge" : "智能合并段落" },
                    { value: "lines", label: en ? "Line-by-line" : "逐行翻译" },
                  ]}
                  ariaLabel={en ? "Paragraph handling" : "段落处理"}
                />
              </div>

              {!hasCloudChannel ? (
                <p class="mg-options-hint">
                  {en
                    ? "Cloud only is unavailable until a cloud channel is configured."
                    : "未配置可用云端渠道，「只用云端」暂不可用。"}
                </p>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
