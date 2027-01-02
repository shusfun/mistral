import { useId, type ReactNode } from "react";
import {
  ExtButton,
  ExtFormDialog,
  ExtFormPair,
  ExtFormRow,
  ExtSelect,
  ExtSettingRow,
  ExtSwitch,
  ExtTextField,
  type ExtBannerError,
} from "@berth/ui-sdk";
import { CHANNEL_KINDS, CHANNEL_PROTOCOLS } from "../contract.gen";
import type { TranslateFn } from "../i18n";
import type { ChannelKind, ChannelProtocol, ChannelView } from "../types";

export interface ChannelFormState {
  id?: string;
  label: string;
  kind: ChannelKind;
  protocol: ChannelProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens: string;
  temperature: string;
  enabled: boolean;
  disableThinking: boolean;
}

export function emptyChannelForm(): ChannelFormState {
  return {
    label: "",
    kind: "llm",
    protocol: "auto",
    baseUrl: "",
    apiKey: "",
    model: "",
    maxTokens: "4096",
    temperature: "",
    enabled: true,
    disableThinking: true,
  };
}

export function channelFormFromView(ch: ChannelView): ChannelFormState {
  return {
    id: ch.id,
    label: ch.label,
    kind: ch.kind,
    protocol: ch.protocol ?? "auto",
    baseUrl: ch.base_url,
    apiKey: "",
    model: ch.model ?? "",
    maxTokens: String(ch.params?.max_tokens ?? 4096),
    temperature: ch.params?.temperature_set ? String(ch.params.temperature) : "",
    enabled: ch.enabled,
    disableThinking: ch.params?.disable_thinking ?? true,
  };
}

export interface ChannelsEditorDialogProps {
  readonly t: TranslateFn;
  readonly editor: ChannelFormState | null;
  readonly probedModels: readonly string[];
  readonly saving: boolean;
  readonly probing: boolean;
  readonly error: ExtBannerError | null;
  readonly onChange: (next: ChannelFormState) => void;
  readonly onProbe: () => void;
  readonly onSubmit: () => void;
  readonly onClose: () => void;
}

export function ChannelsEditorDialog({
  t,
  editor,
  probedModels,
  saving,
  probing,
  error,
  onChange,
  onProbe,
  onSubmit,
  onClose,
}: ChannelsEditorDialogProps): ReactNode {
  const idPrefix = useId();
  const labelId = `${idPrefix}-label`;
  const baseUrlId = `${idPrefix}-base-url`;
  const apiKeyId = `${idPrefix}-api-key`;
  const modelId = `${idPrefix}-model`;
  const maxTokensId = `${idPrefix}-max-tokens`;
  const temperatureId = `${idPrefix}-temperature`;

  const title = editor
    ? editor.id
      ? t("channels.editorTitleEdit", { label: editor.label || editor.id })
      : t("channels.editorTitleNew")
    : t("channels.editorTitleNew");

  return (
    <ExtFormDialog
      open={editor !== null}
      title={title}
      width="lg"
      submitLabel={t("common.save")}
      submitting={saving}
      canSubmit={!probing}
      disabledReason={probing ? t("common.loading") : undefined}
      error={error}
      onClose={onClose}
      onSubmit={onSubmit}
      footerStart={
        <ExtButton
          icon="search"
          variant="secondary"
          size="sm"
          busy={probing}
          disabled={saving}
          disabledReason={t("common.loading")}
          onClick={onProbe}
        >
          {t("channels.probe")}
        </ExtButton>
      }
    >
      {editor ? (
        <div className="ms-stack">
          <div className="ms-stack-sm">
            <ExtFormRow label={t("channels.field.label")} htmlFor={labelId}>
              <ExtTextField
                id={labelId}
                type="text"
                value={editor.label}
                onChange={(e) => onChange({ ...editor, label: e.target.value })}
                aria-label={t("channels.field.label")}
              />
            </ExtFormRow>

            <ExtFormRow label={t("channels.field.kind")}>
              <ExtFormPair
                secondaryLabel={t("channels.field.protocol")}
                secondaryWidth="minmax(0, 1fr)"
                secondary={
                  <ExtSelect<ChannelProtocol>
                    label={t("channels.field.protocol")}
                    value={editor.protocol}
                    options={CHANNEL_PROTOCOLS.map((protocol) => ({
                      value: protocol,
                      label: protocol === "auto" ? t("lang.auto") : protocol,
                    }))}
                    onChange={(next) => onChange({ ...editor, protocol: next })}
                  />
                }
              >
                <ExtSelect<ChannelKind>
                  label={t("channels.field.kind")}
                  value={editor.kind}
                  options={CHANNEL_KINDS.map((kind) => ({
                    value: kind,
                    label: kind === "llm" ? "LLM" : "DeepL",
                  }))}
                  onChange={(next) => onChange({ ...editor, kind: next })}
                />
              </ExtFormPair>
            </ExtFormRow>

            <ExtFormRow label={t("channels.field.baseUrl")} htmlFor={baseUrlId}>
              <ExtTextField
                id={baseUrlId}
                type="url"
                mono
                value={editor.baseUrl}
                onChange={(e) => onChange({ ...editor, baseUrl: e.target.value })}
                aria-label={t("channels.field.baseUrl")}
              />
            </ExtFormRow>

            <ExtFormRow label={t("channels.field.apiKey")} htmlFor={apiKeyId}>
              <ExtTextField
                id={apiKeyId}
                type="password"
                mono
                autoComplete="off"
                spellCheck={false}
                placeholder={t("channels.field.apiKeyPlaceholder")}
                value={editor.apiKey}
                onChange={(e) => onChange({ ...editor, apiKey: e.target.value })}
                aria-label={t("channels.field.apiKey")}
              />
            </ExtFormRow>

            <ExtFormRow label={t("channels.field.model")} htmlFor={modelId}>
              <ExtTextField
                id={modelId}
                type="text"
                mono
                value={editor.model}
                onChange={(e) => onChange({ ...editor, model: e.target.value })}
                aria-label={t("channels.field.model")}
              />
            </ExtFormRow>

            {probedModels.length > 0 ? (
              <ExtFormRow label={t("channels.probe")}>
                <ExtSelect
                  label={t("channels.probe")}
                  value={probedModels.includes(editor.model) ? editor.model : (probedModels[0] ?? "")}
                  options={probedModels.map((m) => ({ value: m, label: m }))}
                  onChange={(next) => onChange({ ...editor, model: next })}
                />
              </ExtFormRow>
            ) : null}

            <ExtFormRow label={t("channels.field.maxTokens")} htmlFor={maxTokensId}>
              <ExtTextField
                id={maxTokensId}
                type="number"
                min={1}
                inputMode="numeric"
                mono
                value={editor.maxTokens}
                onChange={(e) => onChange({ ...editor, maxTokens: e.target.value })}
                aria-label={t("channels.field.maxTokens")}
              />
            </ExtFormRow>

            <ExtFormRow label={t("channels.field.temperature")} htmlFor={temperatureId}>
              <ExtTextField
                id={temperatureId}
                type="number"
                step="any"
                inputMode="decimal"
                mono
                value={editor.temperature}
                onChange={(e) => onChange({ ...editor, temperature: e.target.value })}
                aria-label={t("channels.field.temperature")}
              />
            </ExtFormRow>
          </div>

          <div className="ms-stack-sm">
            <ExtSettingRow title={t("channels.field.enabled")} hint={t("channels.disabledHint")}>
              <ExtSwitch
                checked={editor.enabled}
                label={t("channels.field.enabled")}
                onChange={(checked) => onChange({ ...editor, enabled: checked })}
              />
            </ExtSettingRow>
            <ExtSettingRow
              title={t("channels.field.disableThinking")}
              hint={t("channels.disableThinkingHint")}
            >
              <ExtSwitch
                checked={editor.disableThinking}
                label={t("channels.field.disableThinking")}
                onChange={(checked) => onChange({ ...editor, disableThinking: checked })}
              />
            </ExtSettingRow>
          </div>
        </div>
      ) : null}
    </ExtFormDialog>
  );
}
