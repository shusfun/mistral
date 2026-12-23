// 渠道编辑抽屉：地址、Key（永不回显）、协议、模型组合框、就地测试。
// 新增时不用先保存：地址和 Key 填好就能拉取模型、测试（草稿请求不落盘），保存时把拉到的列表一并写进渠道。
import { useEffect, useId, useMemo, useRef, useState } from "preact/hooks";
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
import { canFetchChannelModels, channelProbeSignature, validChannelBaseUrl } from "@shared/channel-probe";
import { ApiError } from "../api";
import { effectiveProtocol, llmApi, protocolLabel, relativeTime } from "../llm-api";
import type {
  ChannelDraft,
  ChannelKind,
  ChannelModels,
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

type FieldErrors = { base_url?: string; model?: string; key?: string; form?: string };

/** 拉取失败按原因报在最相关的字段下：Key 不对报在 Key，地址不对报在地址，其余报在模型。 */
function fetchErrorField(code: string): keyof FieldErrors {
  if (code === "cloud_key_required" || code === "deepl_key_required") return "key";
  if (code === "invalid_endpoint" || code === "cloud_connection_failed" || code === "http_404") return "base_url";
  return "model";
}

/** 草稿测试结果写回草稿模型列表，保存时带上测试状态。 */
function markDraftModel(models: ChannelModels | undefined, id: string, ok: boolean, error: string | undefined, latency: number): ChannelModels {
  const items = [...(models?.items || [])];
  const at = new Date().toISOString();
  const next = { id, status: ok ? ("ok" as const) : ("failed" as const), error: ok ? undefined : error, tested_at: at, latency_ms: ok ? latency : undefined };
  const i = items.findIndex((m) => m.id === id);
  if (i >= 0) items[i] = { ...items[i], ...next };
  else items.push(next);
  return { fetched_at: models?.fetched_at, items };
}

const AUTO_FETCH_DELAY = 300;

/**
 * 拉取与测试的报错翻成人话：上游 HTTP 状态码、Key 被拒这几种在这里最常见，
 * 通用文案（「可展开下方详情」）在抽屉里没有详情可展开，不能用。
 */
function probeErrorMessage(code: string | undefined, lang: "en" | "zh-CN", keyMissing: boolean): string {
  const en = lang === "en";
  const c = code || "operation_failed";
  if (c === "cloud_key_required" || c === "deepl_key_required") {
    if (keyMissing) return en ? "Enter the API key first." : "还没填 API Key。";
    return en ? "The service rejected this API key. Check that it is correct." : "服务拒绝了这个 API Key，检查是否填对。";
  }
  if (c === "cloud_connection_failed")
    return en ? "Could not reach the service. Check the address." : "连不上这个服务，检查地址是否正确。";
  if (c === "cloud_rate_limited") return en ? "Rate limited by the service. Try again later." : "服务限流了，稍后再试。";
  const http = /^http_(\d{3})$/.exec(c);
  if (http) {
    const st = Number(http[1]);
    if (st === 404) return en ? "Not found (HTTP 404). Check the address or model ID." : "找不到（HTTP 404），检查地址或模型 ID。";
    if (st >= 500)
      return en ? `The service failed (HTTP ${st}). Try another model or retry later.` : `服务端出错（HTTP ${st}），换个模型或稍后再试。`;
    return en ? `The service answered HTTP ${st}.` : `服务返回 HTTP ${st}。`;
  }
  return resolveError(c, lang).message;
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
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [test, setTest] = useState<TestOutcome | undefined>(lastTest);
  // 新增时草稿拉到的模型和探测到的协议，只在前端，保存时一并提交。
  const [draftModels, setDraftModels] = useState<ChannelModels | undefined>();
  const [draftDetected, setDraftDetected] = useState<Record<string, string>>({});
  const fetchedSig = useRef("");
  const autoTimer = useRef<number | undefined>(undefined);
  const ids = { url: useId(), urlNote: useId(), key: useId(), keyNote: useId(), model: useId(), modelNote: useId(), proto: useId() };

  useEffect(() => {
    if (!open) return;
    setDraft(draftFrom(channel));
    setCurrent(channel);
    setKeyInput("");
    setReplacingKey(false);
    setClearKey(false);
    setErrors({});
    setTest(lastTest);
    setDraftModels(undefined);
    setDraftDetected({});
    fetchedSig.current = "";
    window.clearTimeout(autoTimer.current);
  }, [open, channel?.id]);

  useEffect(() => () => window.clearTimeout(autoTimer.current), []);

  const isNew = !current?.id;
  const hasSavedKey = Boolean(current?.has_key) && !clearKey;
  const patch = (p: Partial<ChannelDraft>) => setDraft((d) => ({ ...d, ...p }));
  const clearError = (field: keyof FieldErrors) => {
    if (errors[field]) setErrors((e) => ({ ...e, [field]: undefined }));
  };
  const dirty = useMemo(() => {
    const base = draftFrom(current);
    return keyInput !== "" || clearKey || JSON.stringify(base) !== JSON.stringify(draft);
  }, [draft, current, keyInput, clearKey]);

  const models = isNew ? draftModels : current?.models;
  const canFetch = canFetchChannelModels({
    isNew,
    kind: draft.kind,
    baseUrl: draft.base_url,
    key: keyInput,
    hasSavedKey,
  });
  const probeSig = channelProbeSignature({ baseUrl: draft.base_url, protocol: draft.protocol, key: keyInput });

  const modelOptions = useMemo<ComboOption[]>(() => {
    const items = models?.items || [];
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
        hint:
          m.status === "failed"
            ? probeErrorMessage(m.error, lang, false)
            : m.tested_at
              ? relativeTime(m.tested_at, en)
              : undefined,
      }));
  }, [models, en]);

  const validate = (forTest = false) => {
    const next: FieldErrors = {};
    if (!draft.base_url.trim()) {
      if (draft.kind === "llm") next.base_url = en ? "Enter the service address." : "请填写服务地址。";
    } else if (!validChannelBaseUrl(draft.base_url))
      next.base_url = en
        ? "Use https://, or http:// only for 127.0.0.1 / localhost."
        : "只能用 https://；本机地址（127.0.0.1、localhost）才可以用 http://。";
    if (draft.kind === "llm" && !draft.model.trim()) next.model = en ? "Choose or type a model." : "请选择或输入模型。";
    if (forTest && isNew && !keyInput.trim()) next.key = en ? "Enter the API key to test." : "填好 API Key 才能测试。";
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
        ...(isNew && draft.kind === "llm" && draftModels ? { models: draftModels } : {}),
        ...(isNew && draft.kind === "llm" && Object.keys(draftDetected).length ? { detected: draftDetected } : {}),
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

  const runDraftTest = async () => {
    if (!validate(true)) return;
    const model = draft.kind === "llm" ? draft.model.trim() : "";
    setTesting(true);
    const started = Date.now();
    let outcome: TestOutcome;
    try {
      const res = await llmApi.testDraft({
        kind: draft.kind,
        protocol: draft.protocol,
        base_url: draft.base_url.trim(),
        api_key: keyInput.trim(),
        model: model || undefined,
        params: draft.params,
      });
      outcome = { ...res, at: Date.now(), model };
    } catch (err) {
      const code = err instanceof ApiError ? err.message : "";
      const field = code ? fetchErrorField(code) : "form";
      if (field !== "model" && field !== "form") {
        setErrors((e) => ({ ...e, [field]: probeErrorMessage(code, lang, !keyInput.trim()) }));
      }
      outcome = { ok: false, latency_ms: Date.now() - started, error: code || "operation_failed", at: Date.now(), model };
    } finally {
      setTesting(false);
    }
    setTest(outcome);
    if (draft.kind === "llm" && model) {
      setDraftModels((m) => markDraftModel(m, model, outcome.ok, outcome.error, outcome.latency_ms));
      if (outcome.ok && outcome.protocol) {
        setDraftDetected((d) => ({ ...d, [model]: outcome.protocol! }));
      }
    }
  };

  const runTest = async () => {
    if (isNew) return runDraftTest();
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
        error: err instanceof ApiError ? err.message : resolveError(err, lang).message,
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
    if (!canFetch || fetching) return;
    window.clearTimeout(autoTimer.current);
    setFetching(true);
    setErrors((e) => ({ ...e, model: undefined, ...(isNew ? { key: undefined, base_url: undefined } : {}) }));
    const sig = probeSig;
    try {
      if (isNew) {
        const res = await llmApi.fetchDraftModels({
          kind: draft.kind,
          protocol: draft.protocol,
          base_url: draft.base_url.trim(),
          api_key: keyInput.trim(),
        });
        // 保留已经测过的模型状态：重新拉取不该抹掉刚才的测试结果。
        setDraftModels((prev) => {
          const tested = new Map((prev?.items || []).filter((m) => m.tested_at).map((m) => [m.id, m]));
          return { ...res.models, items: res.models.items.map((m) => tested.get(m.id) || m) };
        });
        fetchedSig.current = sig;
      } else if (current?.id) {
        const res = await llmApi.fetchModels(current.id);
        setCurrent(res.channel);
        onSaved(res.channel);
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.message : "";
      const msg = code ? probeErrorMessage(code, lang, isNew ? !keyInput.trim() : !hasSavedKey) : resolveError(err, lang).message;
      const field = isNew ? fetchErrorField(code) : "model";
      setErrors((e) => ({
        ...e,
        [field]: field === "model" ? `${en ? "Could not fetch models" : "拉取失败"}：${msg}` : msg,
      }));
      // 失败也记下这组配置，避免失焦反复自动重试同一个错误；改了地址或 Key 会重新自动拉取。
      if (isNew) fetchedSig.current = sig;
    } finally {
      setFetching(false);
    }
  };

  /** Key（或地址）失焦时，地址和 Key 都有值就自动拉取一次；同一组配置不重复拉。 */
  const scheduleAutoFetch = () => {
    if (!isNew || !canFetch || fetching || fetchedSig.current === probeSig) return;
    window.clearTimeout(autoTimer.current);
    autoTimer.current = window.setTimeout(() => void fetchModels(), AUTO_FETCH_DELAY);
  };

  const detected = isNew
    ? draft.protocol === "auto" && draftDetected[draft.model]
      ? { protocol: draftDetected[draft.model], detected: true }
      : undefined
    : current
      ? effectiveProtocol({ ...current, model: draft.model, protocol: draft.protocol })
      : undefined;
  const modelCount = models?.items.length || 0;
  const staleList = isNew && Boolean(draftModels) && fetchedSig.current !== probeSig;

  // 测试失败的原因就近写在模型下面（DeepL 没有模型字段，写在 Key 下面）；底栏只留一个短结论，不折行。
  const testError =
    test && !test.ok
      ? probeErrorMessage(test.error, lang, isNew ? !keyInput.trim() : !hasSavedKey && !keyInput.trim())
      : "";
  const testForCurrentModel = !test?.model || draft.kind !== "llm" || test.model === draft.model.trim();
  const modelTestError = draft.kind === "llm" && testForCurrentModel ? testError : "";
  const testLine = test ? (
    <span class="ui-inline-result" data-tone={test.ok ? "ok" : "error"} role="status" title={testError || undefined}>
      {test.ok
        ? `${en ? "Works" : "可用"} · ${test.latency_ms} ms${test.protocol ? ` · ${protocolLabel(test.protocol)}` : ""}`
        : en
          ? "Test failed"
          : "测试未通过"}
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
      dirty={dirty}
      lang={lang === "en" ? "en" : "zh-CN"}
      footer={(requestCancel) => (
        <>
          <div class="ui-spacer rt-test-line">
            <Button size="sm" busy={testing} disabled={saving || fetching} onClick={() => void runTest()}>
              {en ? "Test" : "测试"}
            </Button>
            {testLine}
          </div>
          <Button size="sm" variant="ghost" onClick={requestCancel}>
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
      )}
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
            patch({ base_url: v });
            clearError("base_url");
          }}
          onBlur={scheduleAutoFetch}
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
              error={errors.key}
              onValueInput={(v) => {
                setKeyInput(v);
                clearError("key");
              }}
              onBlur={scheduleAutoFetch}
            />
          )}
          {errors.key || (draft.kind === "deepl" && testError) ? (
            <span id={ids.keyNote} class="ui-field-note" data-tone="error" role="alert">
              {errors.key || `${en ? "Test failed" : "测试未通过"}：${testError}`}
            </span>
          ) : clearKey ? (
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
                {canFetch ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    class="ui-field-action"
                    icon={<IconRefresh size={13} />}
                    busy={fetching}
                    onClick={() => void fetchModels()}
                  >
                    {modelCount && !staleList ? (en ? "Refresh list" : "刷新列表") : en ? "Fetch models" : "拉取模型"}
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
                  fetching
                    ? en
                      ? "Fetching models…"
                      : "正在拉取模型列表…"
                    : canFetch
                      ? en
                        ? "No models fetched yet. Use “Fetch models”, or type an ID."
                        : "还没有拉取模型列表，点「拉取模型」或直接输入 ID。"
                      : en
                        ? "Fill in the address and key to fetch the model list."
                        : "填好地址和 Key 后可以拉取模型列表"
                }
                options={modelOptions}
                onChange={(v) => {
                  patch({ model: v });
                  clearError("model");
                }}
              />
              <span
                id={ids.modelNote}
                class="ui-field-note"
                data-tone={errors.model || modelTestError ? "error" : undefined}
                role={errors.model || modelTestError ? "alert" : undefined}
              >
                {errors.model ||
                  (modelTestError ? `${en ? "Test failed" : "测试未通过"}：${modelTestError}` : null) ||
                  (fetching
                    ? en
                      ? "Fetching the model list…"
                      : "正在拉取模型列表…"
                    : models?.fetched_at
                      ? en
                        ? `${modelCount} models · fetched ${relativeTime(models.fetched_at, en)}${staleList ? " · address or key changed, refresh to update" : ""}`
                        : `共 ${modelCount} 个模型 · ${relativeTime(models.fetched_at, en)}拉取${staleList ? " · 地址或 Key 已改，刷新后更新" : ""}`
                      : isNew && !canFetch
                        ? en
                          ? "Type any model ID, or fill in the address and key to fetch the list."
                          : "可以直接输入模型 ID；填好地址和 Key 后会自动拉取列表。"
                        : en
                          ? "Any model ID works; fetching the list just makes picking easier."
                          : "可以直接输入任意模型 ID；拉取列表只是方便挑选。")}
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
