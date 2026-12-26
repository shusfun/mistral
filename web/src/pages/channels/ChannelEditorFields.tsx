// 渠道编辑抽屉的表单字段（新增与编辑完全同一套字段顺序与布局）。
import {
  Button,
  Disclosure,
  IconRefresh,
  NumberStepper,
  SegmentedControl,
  Select,
  Switch,
  TextInput,
} from "@shared/design-system";
import { formatRelative, formatRelativeTitle } from "@shared/design-system/format";
import { protocolLabel } from "../../llm-api";
import type { ChannelDraft, ChannelKind, ChannelModels, ChannelProtocol } from "../../llm-types";
import { IconKey } from "../../ui/icons";
import { Combobox, type ComboOption } from "../../ui/overlays";
import { IconButton } from "../../ui/primitives";
import {
  clampMaxTokens,
  clampTemperature,
  type EditorFieldErrors,
} from "./channel-draft";

const PROTOCOLS: ChannelProtocol[] = ["auto", "openai_chat", "openai_responses", "anthropic", "gemini"];

export interface ChannelEditorFieldIds {
  url: string;
  key: string;
  keyNote: string;
  model: string;
  modelNote: string;
  proto: string;
}

export function ChannelEditorFields({
  ids,
  draft,
  isNew,
  en,
  lang,
  showKeyInput,
  keyInput,
  clearKey,
  replacingKey,
  errors,
  canFetch,
  fetching,
  staleList,
  models,
  modelCount,
  modelOptions,
  modelMissingFromList,
  detectedProtocol,
  targetLabel,
  urlTestError,
  urlTestErrorTone,
  keyTestError,
  modelTestError,
  testErrorTone,
  adaptationNote,
  onPatch,
  onKindChange,
  onKeyInput,
  onReplacingKey,
  onClearKey,
  onClearError,
  onFetchModels,
}: {
  ids: ChannelEditorFieldIds;
  draft: ChannelDraft;
  isNew: boolean;
  en: boolean;
  lang: "en" | "zh-CN";
  showKeyInput: boolean;
  keyInput: string;
  clearKey: boolean;
  replacingKey: boolean;
  errors: EditorFieldErrors;
  canFetch: boolean;
  fetching: boolean;
  staleList: boolean;
  models?: ChannelModels;
  modelCount: number;
  modelOptions: ComboOption[];
  modelMissingFromList: boolean;
  detectedProtocol?: string;
  targetLabel: string;
  urlTestError: string;
  urlTestErrorTone: "error" | "warn";
  keyTestError: string;
  modelTestError: string;
  testErrorTone: "error" | "warn";
  adaptationNote: string;
  onPatch: (patch: Partial<ChannelDraft>) => void;
  onKindChange: (kind: ChannelKind) => void;
  onKeyInput: (value: string) => void;
  onReplacingKey: (value: boolean) => void;
  onClearKey: (value: boolean) => void;
  onClearError: (field: keyof EditorFieldErrors) => void;
  onFetchModels: () => void;
}) {
  const fmtLang = en ? "en" : "zh";
  const keyNoteVisible = Boolean(errors.key || keyTestError || clearKey || replacingKey);
  const fetchLabel = canFetch
    ? modelCount && !staleList
      ? en
        ? "Refresh model list"
        : "刷新模型列表"
      : en
        ? "Fetch model list"
        : "拉取模型列表"
    : en
      ? "Fill in address and API key to fetch models"
      : "填好地址和 Key 后可拉取模型列表";

  const fetchedRel = models?.fetched_at ? formatRelative(models.fetched_at, fmtLang) : "";
  const fetchedTitle = models?.fetched_at ? formatRelativeTitle(models.fetched_at, fmtLang) : undefined;

  return (
    <div class="ui-form">
      {errors.form ? (
        <div class="feedback-banner" data-tone="error" role="alert">
          {errors.form}
        </div>
      ) : null}

      <div class="ui-form-row">
        <TextInput
          label={en ? "Name" : "名称"}
          placeholder={en ? "e.g. Work proxy" : "例如：公司中转"}
          value={draft.label}
          onValueInput={(v) => onPatch({ label: v })}
        />
        <div class="field">
          <span class="field-label-text">{en ? "Type" : "类型"}</span>
          <SegmentedControl<ChannelKind>
            value={draft.kind}
            ariaLabel={en ? "Channel type" : "渠道类型"}
            onChange={onKindChange}
            options={[
              { value: "llm", label: en ? "LLM" : "大模型", disabled: !isNew && draft.kind !== "llm" },
              { value: "deepl", label: "DeepL", disabled: !isNew && draft.kind !== "deepl" },
            ]}
          />
        </div>
      </div>

      <div class="field">
        <TextInput
          id={ids.url}
          label={en ? "Service address" : "服务地址"}
          type="url"
          placeholder={draft.kind === "deepl" ? "https://api-free.deepl.com" : "https://api.example.com"}
          value={draft.base_url}
          error={errors.base_url || (urlTestError && urlTestErrorTone === "error" ? urlTestError : undefined)}
          hint={
            draft.kind === "deepl"
              ? en
                ? "Leave blank to pick Free or Pro from the key."
                : "留空会按 Key 自动选择 Free 或 Pro 地址。"
              : en
                ? "The /v1 and endpoint suffixes are optional."
                : "末尾的 /v1 和具体端点可以省略。"
          }
          onValueInput={(v) => {
            onPatch({ base_url: v });
            onClearError("base_url");
          }}
        />
        {urlTestError && urlTestErrorTone === "warn" ? (
          <span class="ui-field-note" data-tone="warn" role="status">
            {`${targetLabel}：${urlTestError}`}
          </span>
        ) : null}
      </div>

      <div class="field">
        {showKeyInput ? (
          <label class="ui-field-label" for={ids.key}>
            <span>API Key</span>
          </label>
        ) : (
          <span class="ui-field-label">
            <span>API Key</span>
          </span>
        )}
        {!showKeyInput ? (
          <div class="ui-key-saved">
            <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
              <IconKey size={14} />
              {en ? "Saved, encrypted on this device" : "已保存，加密存在本机"}
            </span>
            <span style={{ display: "inline-flex", gap: "4px" }}>
              <Button size="sm" variant="ghost" onClick={() => onReplacingKey(true)}>
                {en ? "Replace" : "重新填写"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onClearKey(true)}>
                {en ? "Remove" : "清除"}
              </Button>
            </span>
          </div>
        ) : (
          <TextInput
            id={ids.key}
            type="password"
            autocomplete="off"
            placeholder={
              clearKey
                ? en
                  ? "Enter a new key to cancel removal"
                  : "输入新 Key 会自动取消清除"
                : draft.kind === "deepl"
                  ? "…:fx"
                  : "sk-…"
            }
            value={keyInput}
            error={errors.key}
            {...({ "aria-describedby": keyNoteVisible ? ids.keyNote : undefined } as Record<string, unknown>)}
            onValueInput={onKeyInput}
          />
        )}
        {errors.key || keyTestError ? (
          <span
            id={ids.keyNote}
            class="ui-field-note"
            data-tone={errors.key ? "error" : testErrorTone}
            role="alert"
          >
            {errors.key || `${targetLabel}：${keyTestError}`}
          </span>
        ) : clearKey ? (
          <span id={ids.keyNote} class="ui-field-note" data-tone="error">
            <span>
              {en
                ? "The saved key will be removed when you save. Typing a new key cancels removal."
                : "保存后会清除已存的 Key；直接输入新 Key 会自动取消清除。"}
            </span>{" "}
            <Button size="sm" variant="ghost" onClick={() => onClearKey(false)}>
              {en ? "Undo" : "撤销"}
            </Button>
          </span>
        ) : replacingKey ? (
          <span id={ids.keyNote} class="ui-field-note">
            <span>{en ? "Leave blank to keep the saved key." : "留空则继续使用已保存的 Key。"}</span>{" "}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                onReplacingKey(false);
                onKeyInput("");
              }}
            >
              {en ? "Cancel" : "取消"}
            </Button>
          </span>
        ) : null}
      </div>

      {draft.kind === "llm" ? (
        <>
          <Select
            id={ids.proto}
            label={en ? "Protocol" : "协议"}
            value={draft.protocol}
            options={PROTOCOLS.map((p) => ({
              value: p,
              label: p === "auto" ? (en ? "Auto-detect" : "自动探测") : protocolLabel(p),
            }))}
            hint={
              draft.protocol === "auto"
                ? detectedProtocol
                  ? en
                    ? `Detected for this model: ${protocolLabel(detectedProtocol)}`
                    : `当前模型探测结果：${protocolLabel(detectedProtocol)}`
                  : en
                    ? "Detected on the first successful request."
                    : "首次请求成功后记住探测到的协议。"
                : undefined
            }
            onValueChange={(v) => onPatch({ protocol: v as ChannelProtocol })}
          />

          <div class="field">
            <label class="ui-field-label" for={ids.model}>
              <span>{en ? "Model" : "模型"}</span>
            </label>
            <div class="ch-model-row">
              <Combobox
                id={ids.model}
                describedBy={ids.modelNote}
                lang={lang}
                value={draft.model}
                invalid={Boolean(errors.model)}
                placeholder={en ? "Search or type a model ID" : "搜索或直接输入模型 ID"}
                emptyText={
                  fetching
                    ? en
                      ? "Fetching models…"
                      : "正在拉取模型列表…"
                    : canFetch
                      ? en
                        ? "No models fetched yet. Use the refresh button or type an ID."
                        : "还没有拉取模型列表，点右侧刷新按钮或直接输入 ID。"
                      : en
                        ? "Fill in the address and key to fetch the model list."
                        : "填好地址和 Key 后可以拉取模型列表"
                }
                options={modelOptions}
                onChange={(v) => {
                  onPatch({ model: v });
                  onClearError("model");
                }}
              />
              <span class="ch-model-fetch-btn">
                <IconButton
                  label={fetchLabel}
                  icon={<IconRefresh size={14} />}
                  busy={fetching}
                  disabled={!canFetch}
                  onClick={onFetchModels}
                />
              </span>
            </div>
            <span
              id={ids.modelNote}
              class="ui-field-note"
              data-tone={errors.model ? "error" : modelTestError ? testErrorTone : modelMissingFromList ? "warn" : undefined}
              role={errors.model || modelTestError ? "alert" : undefined}
              title={!errors.model && !modelTestError ? fetchedTitle : undefined}
            >
              {errors.model ||
                (modelTestError ? `${targetLabel}：${modelTestError}` : null) ||
                (fetching
                  ? en
                    ? "Fetching the model list…"
                    : "正在拉取模型列表…"
                  : modelMissingFromList
                    ? en
                      ? `Not in fetched list (${modelCount} fetched)`
                      : `不在拉取列表中（已拉取 ${modelCount} 个）`
                    : models?.fetched_at
                      ? en
                        ? `${modelCount} models · fetched ${fetchedRel}${staleList ? " · address or key changed, refresh to update" : ""}`
                        : `共 ${modelCount} 个模型 · ${fetchedRel}拉取${staleList ? " · 地址或 Key 已改，刷新后更新" : ""}`
                      : isNew && !canFetch
                        ? en
                          ? "Type any model ID, or fill in the address and key to auto-fetch."
                          : "可以直接输入模型 ID；填好地址和 Key 后会自动拉取列表。"
                        : staleList
                          ? en
                            ? "Address or key changed, refresh to update."
                            : "地址或 Key 已改，刷新后更新。"
                          : en
                            ? "Any model ID works; fetching the list just makes picking easier."
                            : "可以直接输入任意模型 ID；拉取列表只是方便挑选。")}
            </span>
            {adaptationNote ? (
              <span class="ui-field-note" data-tone="muted">
                {adaptationNote}
              </span>
            ) : null}
          </div>

          <Disclosure summary={en ? "Advanced" : "高级"}>
            <div class="ui-form">
              <Switch
                checked={Boolean(draft.params?.temperature_set)}
                label={en ? "Custom temperature" : "温度"}
                hint={
                  draft.params?.temperature_set
                    ? en
                      ? "Sent with every request (0–2). Ignored automatically if the model rejects it."
                      : "每次请求显式发送温度（0–2）；若模型不支持会自动省略。"
                    : en
                      ? "Not set (let the model decide)."
                      : "不设置（由模型决定）"
                }
                onChange={(v) =>
                  onPatch({
                    params: {
                      ...draft.params!,
                      temperature_set: v,
                      temperature: v ? clampTemperature(draft.params?.temperature ?? 0) : 0,
                    },
                  })
                }
              />
              {draft.params?.temperature_set ? (
                <div class="field">
                  <NumberStepper
                    en={en}
                    name={en ? "Temperature" : "温度"}
                    min={0}
                    max={2}
                    step={0.1}
                    value={draft.params?.temperature ?? 0}
                    onValueInput={(v) =>
                      onPatch({
                        params: {
                          ...draft.params!,
                          temperature_set: true,
                          temperature: clampTemperature(v),
                        },
                      })
                    }
                  />
                </div>
              ) : null}
              <Switch
                checked={draft.params?.disable_thinking ?? true}
                label={en ? "Turn off thinking" : "关闭思考"}
                hint={
                  en
                    ? "Faster and cheaper for translation. Retries without it if the service refuses."
                    : "翻译更快更省；服务端不支持时会自动去掉再试一次。"
                }
                onChange={(v) => onPatch({ params: { ...draft.params!, disable_thinking: v } })}
              />
              <div class="field">
                <span class="field-label-text">{en ? "Max output tokens" : "最大输出 Token"}</span>
                <NumberStepper
                  en={en}
                  name={en ? "Max output tokens" : "最大输出 Token"}
                  min={0}
                  max={65536}
                  step={256}
                  value={draft.params?.max_tokens ?? 0}
                  onValueInput={(v) => onPatch({ params: { ...draft.params!, max_tokens: clampMaxTokens(v) } })}
                />
                <span class="field-hint">
                  {en ? "0 sizes it from the paragraph length (0–65536)." : "0 表示按段落长度自动计算（0–65536）。"}
                </span>
              </div>
            </div>
          </Disclosure>
        </>
      ) : null}

      <Switch
        checked={draft.enabled}
        label={en ? "Use this channel" : "启用这个渠道"}
        hint={
          en
            ? "Disabled channels keep their place in the route and are skipped."
            : "停用后保留它在顺序里的位置，翻译时跳过。"
        }
        onChange={(v) => onPatch({ enabled: v })}
      />
    </div>
  );
}
