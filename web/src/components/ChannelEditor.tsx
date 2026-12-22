// 渠道编辑抽屉：地址、Key（永不回显）、协议、模型组合框、就地测试。
import { useEffect, useId, useMemo, useState } from "preact/hooks";
import {
  Button,
  Disclosure,
  IconRefresh,
  NumberStepper,
  SegmentedControl,
  Select,
  Switch,
  TextInput,
  resolveError,
} from "@shared/design-system";
import { ApiError } from "../api";
import { effectiveProtocol, llmApi, protocolLabel, relativeTime } from "../llm-api";
import type {
  ChannelDraft,
  ChannelKind,
  ChannelProtocol,
  ChannelTestResult,
  ChannelView,
} from "../llm-types";
import { Drawer, Combobox, type ComboOption } from "../ui/overlays";
import { IconKey } from "../ui/icons";

const PROTOCOLS: ChannelProtocol[] = ["auto", "openai_chat", "openai_responses", "anthropic", "gemini"];

export interface TestOutcome extends ChannelTestResult {
  at: number;
  model?: string;
}

function draftFrom(ch?: ChannelView): ChannelDraft {
  return {
    id: ch?.id,
    label: ch?.label || "",
    kind: ch?.kind || "llm",
    protocol: ch?.protocol || "auto",
    base_url: ch?.base_url || "",
    model: ch?.model || "",
    enabled: ch?.enabled ?? true,
    params: ch?.params || { temperature: 0, max_tokens: 0, disable_thinking: true },
  };
}

function validBaseUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (u.protocol === "https:") return Boolean(u.host);
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

export function ChannelEditor({
  open,
  channel,
  en,
  lastTest,
  onClose,
  onSaved,
  onTested,
}: {
  open: boolean;
  channel?: ChannelView;
  en: boolean;
  lastTest?: TestOutcome;
  onClose: () => void;
  onSaved: (ch: ChannelView) => void;
  onTested: (id: string, result: TestOutcome) => void;
}) {
  const lang = en ? "en" : "zh-CN";
  const [draft, setDraft] = useState<ChannelDraft>(() => draftFrom(channel));
  const [current, setCurrent] = useState<ChannelView | undefined>(channel);
  const [keyInput, setKeyInput] = useState("");
  const [replacingKey, setReplacingKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [errors, setErrors] = useState<{ base_url?: string; model?: string; key?: string; form?: string }>({});
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState("");
  const [test, setTest] = useState<TestOutcome | undefined>(lastTest);
  const ids = { url: useId(), key: useId(), model: useId(), modelNote: useId(), proto: useId() };

  useEffect(() => {
    if (!open) return;
    setDraft(draftFrom(channel));
    setCurrent(channel);
    setKeyInput("");
    setReplacingKey(false);
    setClearKey(false);
    setErrors({});
    setFetchError("");
    setTest(lastTest);
  }, [open, channel?.id]);

  const isNew = !current?.id;
  const hasSavedKey = Boolean(current?.has_key) && !clearKey;
  const patch = (p: Partial<ChannelDraft>) => setDraft((d) => ({ ...d, ...p }));
  const dirty = useMemo(() => {
    const base = draftFrom(current);
    return isNew || keyInput !== "" || clearKey || JSON.stringify(base) !== JSON.stringify(draft);
  }, [draft, current, keyInput, clearKey, isNew]);

  const modelOptions = useMemo<ComboOption[]>(() => {
    const items = current?.models?.items || [];
    const g = {
      ok: en ? "Tested · works" : "测试通过",
      untested: en ? "Not tested" : "未测试",
      failed: en ? "Test failed" : "测试失败",
    };
    const order = { ok: 0, untested: 1, failed: 2 } as const;
    return [...items]
      .sort((a, b) => order[a.status] - order[b.status])
      .map((m) => ({
        value: m.id,
        label: m.label && m.label !== m.id ? m.label : undefined,
        group: g[m.status],
        hint: m.status === "failed" ? m.error : m.tested_at ? relativeTime(m.tested_at, en) : undefined,
      }));
  }, [current?.models, en]);

  const validate = () => {
    const next: typeof errors = {};
    if (!draft.base_url.trim()) next.base_url = en ? "Enter the service address." : "请填写服务地址。";
    else if (!validBaseUrl(draft.base_url))
      next.base_url = en
        ? "Use https://, or http:// only for 127.0.0.1 / localhost."
        : "只能用 https://；本机地址（127.0.0.1、localhost）才可以用 http://。";
    if (draft.kind === "llm" && !draft.model.trim()) next.model = en ? "Choose or type a model." : "请选择或输入模型。";
    setErrors(next);
    return !Object.keys(next).length;
  };

  const save = async (): Promise<ChannelView | null> => {
    if (!validate()) return null;
    setSaving(true);
    try {
      const res = await llmApi.saveChannel({
        ...draft,
        model: draft.kind === "llm" ? draft.model.trim() : "",
        base_url: draft.base_url.trim(),
        api_key: clearKey ? null : keyInput.trim() || undefined,
      });
      setCurrent(res.channel);
      setDraft(draftFrom(res.channel));
      setKeyInput("");
      setReplacingKey(false);
      setClearKey(false);
      onSaved(res.channel);
      return res.channel;
    } catch (err) {
      const code = err instanceof ApiError ? err.message : "";
      const msg = resolveError(err, lang).message;
      if (code === "invalid_endpoint") setErrors({ base_url: msg });
      else if (code === "model_required") setErrors({ model: msg });
      else setErrors({ form: msg });
      return null;
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    const saved = dirty ? await save() : current;
    if (!saved?.id) return;
    setTesting(true);
    const started = Date.now();
    try {
      const res = await llmApi.testChannel(saved.id, saved.model || undefined);
      const outcome = { ...res, at: Date.now(), model: saved.model };
      setTest(outcome);
      onTested(saved.id, outcome);
    } catch (err) {
      const outcome: TestOutcome = {
        ok: false,
        latency_ms: Date.now() - started,
        error: resolveError(err, lang).message,
        at: Date.now(),
        model: saved.model,
      };
      setTest(outcome);
      onTested(saved.id, outcome);
    } finally {
      setTesting(false);
    }
  };

  const fetchModels = async () => {
    if (!current?.id) return;
    setFetching(true);
    setFetchError("");
    try {
      const res = await llmApi.fetchModels(current.id);
      setCurrent(res.channel);
      onSaved(res.channel);
    } catch (err) {
      setFetchError(resolveError(err, lang).message);
    } finally {
      setFetching(false);
    }
  };

  const detected = current ? effectiveProtocol({ ...current, model: draft.model, protocol: draft.protocol }) : undefined;
  const modelCount = current?.models?.items.length || 0;

  const testLine = test ? (
    <span class="ui-inline-result" data-tone={test.ok ? "ok" : "error"} role="status">
      {test.ok
        ? `${en ? "Works" : "可用"} · ${test.latency_ms} ms${test.protocol ? ` · ${protocolLabel(test.protocol)}` : ""}`
        : `${en ? "Failed" : "失败"}：${resolveError(test.error || "operation_failed", lang).message}`}
    </span>
  ) : null;

  return (
    <Drawer
      open={open}
      title={isNew ? (en ? "Add channel" : "添加渠道") : current?.label || (en ? "Edit channel" : "编辑渠道")}
      description={
        isNew
          ? en
            ? "Any OpenAI, Anthropic or Gemini compatible service, or DeepL."
            : "任何兼容 OpenAI、Anthropic、Gemini 协议的服务，或 DeepL。"
          : current?.base_url
      }
      onClose={onClose}
      footer={
        <>
          <div class="ui-spacer rt-test-line">
            <Button size="sm" busy={testing} disabled={saving} onClick={() => void runTest()}>
              {en ? "Test" : "测试"}
            </Button>
            {testLine}
          </div>
          <Button size="sm" variant="ghost" onClick={onClose}>
            {en ? "Cancel" : "取消"}
          </Button>
          <Button
            size="sm"
            variant="primary"
            busy={saving && !testing}
            disabled={!dirty || testing}
            onClick={async () => {
              if (await save()) onClose();
            }}
          >
            {en ? "Save" : "保存"}
          </Button>
        </>
      }
    >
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
            onValueInput={(v) => patch({ label: v })}
          />
          <div class="field">
            <span class="field-label-text">{en ? "Type" : "类型"}</span>
            <SegmentedControl<ChannelKind>
              value={draft.kind}
              ariaLabel={en ? "Channel type" : "渠道类型"}
              onChange={(kind) => patch({ kind })}
              options={[
                { value: "llm", label: en ? "LLM" : "大模型", disabled: !isNew && draft.kind !== "llm" },
                { value: "deepl", label: "DeepL", disabled: !isNew && draft.kind !== "deepl" },
              ]}
            />
          </div>
        </div>

        <TextInput
          id={ids.url}
          label={en ? "Service address" : "服务地址"}
          type="url"
          placeholder={draft.kind === "deepl" ? "https://api-free.deepl.com" : "https://api.example.com"}
          value={draft.base_url}
          error={errors.base_url}
          hint={en ? "The /v1 and endpoint suffixes are optional." : "末尾的 /v1 和具体端点可以省略。"}
          onValueInput={(v) => {
            patch({ base_url: v });
            if (errors.base_url) setErrors((e) => ({ ...e, base_url: undefined }));
          }}
        />

        <div class="field">
          <label class="ui-field-label" for={ids.key}>
            <span>API Key</span>
          </label>
          {hasSavedKey && !replacingKey ? (
            <div class="ui-key-saved">
              <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                <IconKey size={14} />
                {en ? "Saved, encrypted on this device" : "已保存，加密存在本机"}
              </span>
              <span style={{ display: "inline-flex", gap: "4px" }}>
                <Button size="sm" variant="ghost" onClick={() => setReplacingKey(true)}>
                  {en ? "Replace" : "重新填写"}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setClearKey(true)}>
                  {en ? "Remove" : "清除"}
                </Button>
              </span>
            </div>
          ) : (
            <TextInput
              id={ids.key}
              type="password"
              autocomplete="off"
              placeholder={draft.kind === "deepl" ? "…:fx" : "sk-…"}
              value={keyInput}
              onValueInput={setKeyInput}
            />
          )}
          {clearKey ? (
            <span class="ui-field-note" data-tone="error">
              {en ? "The saved key will be removed when you save." : "保存后会清除已存的 Key。"}{" "}
              <a href="#" onClick={(e) => (e.preventDefault(), setClearKey(false))}>
                {en ? "Undo" : "撤销"}
              </a>
            </span>
          ) : replacingKey ? (
            <span class="ui-field-note">
              {en ? "Leave blank to keep the saved key." : "留空则继续使用已保存的 Key。"}{" "}
              <a href="#" onClick={(e) => (e.preventDefault(), setReplacingKey(false), setKeyInput(""))}>
                {en ? "Cancel" : "取消"}
              </a>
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
                  ? detected?.protocol
                    ? en
                      ? `Detected for this model: ${protocolLabel(detected.protocol)}`
                      : `当前模型探测结果：${protocolLabel(detected.protocol)}`
                    : en
                      ? "Detected on the first successful request."
                      : "首次请求成功后记住探测到的协议。"
                  : undefined
              }
              onValueChange={(v) => patch({ protocol: v as ChannelProtocol })}
            />

            <div class="field">
              <div class="ui-field-label">
                <label for={ids.model}>{en ? "Model" : "模型"}</label>
                {current?.id ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<IconRefresh size={13} />}
                    busy={fetching}
                    onClick={() => void fetchModels()}
                  >
                    {modelCount ? (en ? "Refresh list" : "刷新列表") : en ? "Fetch models" : "拉取模型"}
                  </Button>
                ) : null}
              </div>
              <Combobox
                id={ids.model}
                describedBy={ids.modelNote}
                value={draft.model}
                invalid={Boolean(errors.model)}
                placeholder={en ? "Search or type a model ID" : "搜索或直接输入模型 ID"}
                emptyText={
                  current?.id
                    ? en
                      ? "No models fetched yet."
                      : "还没有拉取模型列表。"
                    : en
                      ? "Save first to fetch the model list."
                      : "保存后可以拉取模型列表。"
                }
                options={modelOptions}
                onChange={(v) => {
                  patch({ model: v });
                  if (errors.model) setErrors((e) => ({ ...e, model: undefined }));
                }}
              />
              <span id={ids.modelNote} class="ui-field-note" data-tone={errors.model || fetchError ? "error" : undefined}>
                {errors.model ||
                  (fetchError
                    ? `${en ? "Could not fetch models" : "拉取失败"}：${fetchError}`
                    : current?.models?.fetched_at
                      ? en
                        ? `${modelCount} models · fetched ${relativeTime(current.models.fetched_at, en)}`
                        : `共 ${modelCount} 个模型 · ${relativeTime(current.models.fetched_at, en)}拉取`
                      : current?.id
                        ? en
                          ? "Any model ID works; fetching the list just makes picking easier."
                          : "可以直接输入任意模型 ID；拉取列表只是方便挑选。"
                        : en
                          ? "Type a model ID, or save first and fetch the list."
                          : "先直接输入模型 ID，或保存后拉取列表。")}
              </span>
            </div>

            <Disclosure summary={en ? "Advanced" : "高级"}>
              <div class="ui-form">
                <Switch
                  checked={draft.params?.disable_thinking ?? true}
                  label={en ? "Turn off thinking" : "关闭思考"}
                  hint={
                    en
                      ? "Faster and cheaper for translation. Retries without it if the service refuses."
                      : "翻译更快更省；服务端不支持时会自动去掉再试一次。"
                  }
                  onChange={(v) => patch({ params: { ...draft.params!, disable_thinking: v } })}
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
                    onValueInput={(v) => patch({ params: { ...draft.params!, max_tokens: Number(v) || 0 } })}
                  />
                  <span class="field-hint">
                    {en ? "0 sizes it from the paragraph length." : "0 表示按段落长度自动计算。"}
                  </span>
                </div>
              </div>
            </Disclosure>
          </>
        ) : null}

        {!isNew ? (
          <Switch
            checked={draft.enabled}
            label={en ? "Use this channel" : "启用这个渠道"}
            hint={
              en
                ? "Disabled channels keep their place in the route and are skipped."
                : "停用后保留在路由里的位置，翻译时跳过。"
            }
            onChange={(v) => patch({ enabled: v })}
          />
        ) : null}
      </div>
    </Drawer>
  );
}
