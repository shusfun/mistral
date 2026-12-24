// 渠道编辑抽屉：地址、Key（永不回显）、协议、模型组合框、就地测试。
// 新增与编辑都支持不保存直接拉取模型和测试（C2 覆盖字段不落盘）。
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
  createRequestGate,
  resolveError,
} from "@shared/design-system";
import { canFetchChannelModels, channelProbeSignature, validChannelBaseUrl } from "@shared/channel-probe";
import { ApiError } from "../api";
import {
  buildTestSnapshot,
  clampMaxTokens,
  clampTemperature,
  classifyChannelErrorTone,
  formatAdaptationNote,
  formatChannelModelLabel,
  formatDrawerTestResult,
  getConnectionOverrides,
  isChannelDraftDirty,
  isTestSnapshotEqual,
  mergeAdaptations,
  probeErrorMessage,
  type SessionTestOutcome,
  type TestSnapshot,
} from "../channel-status";
import { effectiveProtocol, llmApi, protocolLabel, relativeTime } from "../llm-api";
import { createModelFetchScheduler } from "../model-fetch-scheduler";
import type {
  ChannelDraft,
  ChannelKind,
  ChannelModels,
  ChannelProtocol,
  ChannelView,
} from "../llm-types";
import { Drawer, Combobox, type ComboOption } from "../ui/overlays";
import { IconKey } from "../ui/icons";

const PROTOCOLS: ChannelProtocol[] = ["auto", "openai_chat", "openai_responses", "anthropic", "gemini"];

export type TestOutcome = SessionTestOutcome;

function draftFrom(ch?: ChannelView): ChannelDraft {
  return {
    id: ch?.id,
    label: ch?.label || "",
    kind: ch?.kind || "llm",
    protocol: ch?.protocol || "auto",
    base_url: ch?.base_url || "",
    model: ch?.model || "",
    enabled: ch?.enabled ?? true,
    params: ch?.params
      ? {
          temperature: ch.params.temperature ?? 0,
          temperature_set: Boolean(ch.params.temperature_set),
          max_tokens: ch.params.max_tokens ?? 0,
          disable_thinking: ch.params.disable_thinking ?? true,
        }
      : { temperature: 0, temperature_set: false, max_tokens: 0, disable_thinking: true },
  };
}

function hostLabelOf(url: string): string {
  try {
    return new URL(url.trim()).host;
  } catch {
    return url.trim();
  }
}

const AUTO_TEST_DELAY_MS = 500;

type FieldErrors = { base_url?: string; model?: string; key?: string; form?: string };

/** 拉取失败按原因报在最相关的字段下：Key 不对报在 Key，地址不对报在地址，其余报在模型。 */
function fetchErrorField(code: string): keyof FieldErrors {
  if (
    code === "cloud_key_required" ||
    code === "deepl_key_required" ||
    code === "cloud_auth_rejected" ||
    code === "deepl_auth_rejected" ||
    code === "invalid_api_key"
  ) {
    return "key";
  }
  if (code === "invalid_endpoint" || code === "cloud_connection_failed" || code === "http_404") return "base_url";
  return "model";
}

/** 测试结果写回本地模型列表，保留已测状态与自动适配策略。 */
function markModelResult(
  models: ChannelModels | undefined,
  id: string,
  ok: boolean,
  error: string | undefined,
  latency: number,
  adaptations?: string[],
): ChannelModels {
  const items = [...(models?.items || [])];
  const at = new Date().toISOString();
  const i = items.findIndex((m) => m.id === id);
  const existingAdapt = i >= 0 ? items[i].adaptations : undefined;
  const mergedAdapt = ok ? mergeAdaptations(existingAdapt, adaptations) : existingAdapt;
  const next = {
    id,
    status: ok ? ("ok" as const) : ("failed" as const),
    error: ok ? undefined : error,
    tested_at: at,
    latency_ms: ok ? latency : undefined,
    ...(mergedAdapt?.length ? { adaptations: mergedAdapt } : {}),
  };
  if (i >= 0) items[i] = { ...items[i], ...next };
  else items.push(next);
  return { fetched_at: models?.fetched_at, items };
}

export function ChannelEditor({
  open,
  hidden = false,
  channel,
  en,
  lastTest,
  onClose,
  onSaved,
  onTested,
}: {
  open: boolean;
  hidden?: boolean;
  channel?: ChannelView;
  en: boolean;
  lastTest?: TestOutcome;
  onClose: () => void;
  onSaved: (ch: ChannelView, savedTest?: TestOutcome) => void;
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
  const [testSnap, setTestSnap] = useState<TestSnapshot | undefined>(undefined);
  // 新增时草稿拉到的模型和探测到的协议；编辑态带覆盖字段探测的结果放在 overrideModels，不污染 current。
  const [draftModels, setDraftModels] = useState<ChannelModels | undefined>();
  const [overrideModels, setOverrideModels] = useState<ChannelModels | undefined>();
  const [draftDetected, setDraftDetected] = useState<Record<string, string>>({});
  const fetchScheduler = useRef(createModelFetchScheduler());
  const testGate = useRef(createRequestGate());
  const autoTestTimer = useRef<number | undefined>(undefined);
  const autoTestLastSig = useRef<string>("");
  const [testingCancelled, setTestingCancelled] = useState(false);
  const ids = {
    url: useId(),
    key: useId(),
    keyNote: useId(),
    model: useId(),
    modelNote: useId(),
    proto: useId(),
  };

  const clearAutoTestTimer = () => {
    if (autoTestTimer.current !== undefined) {
      window.clearTimeout(autoTestTimer.current);
      autoTestTimer.current = undefined;
    }
  };

  useEffect(() => {
    clearAutoTestTimer();
    testGate.current.abort();
    setSaving(false);
    setTesting(false);
    setTestingCancelled(false);
    setFetching(false);

    if (!open) {
      fetchScheduler.current.reset();
      autoTestLastSig.current = "";
      setErrors({});
      setDraftModels(undefined);
      setOverrideModels(undefined);
      setDraftDetected({});
      setTest(undefined);
      setTestSnap(undefined);
      return;
    }

    const nextDraft = draftFrom(channel);
    const initialSig = channelProbeSignature({
      baseUrl: nextDraft.base_url,
      protocol: nextDraft.protocol,
      key: "",
    });
    // 已有渠道打开时不主动请求上游；改了地址、协议或 Key 后再自动拉取。
    fetchScheduler.current.reset({ initialSig: channel?.id ? initialSig : undefined });
    // 打开已有渠道时不自动测当前模型；仅在用户切换或选好新模型后自动测一次。
    autoTestLastSig.current = channel?.id
      ? `${nextDraft.base_url.trim()}|${nextDraft.protocol}||${nextDraft.model.trim()}`
      : "";
    setDraft(nextDraft);
    setCurrent(channel);
    setKeyInput("");
    setReplacingKey(false);
    setClearKey(false);
    setErrors({});
    setTest(lastTest);
    setTestSnap(lastTest && channel ? buildTestSnapshot(nextDraft, "", lastTest.model ?? nextDraft.model) : undefined);
    setDraftModels(undefined);
    setOverrideModels(undefined);
    setDraftDetected({});
  }, [open, channel?.id]);

  useEffect(
    () => () => {
      clearAutoTestTimer();
      fetchScheduler.current.dispose();
      testGate.current.abort();
    },
    [],
  );

  const isNew = !current?.id;
  const hasSavedKey = Boolean(current?.has_key) && !clearKey;
  const showKeyInput = !hasSavedKey || replacingKey;
  const patch = (p: Partial<ChannelDraft>) => setDraft((d) => ({ ...d, ...p }));
  const clearError = (field: keyof FieldErrors) => {
    if (errors[field]) setErrors((e) => ({ ...e, [field]: undefined }));
  };

  const dirty = useMemo(
    () => isChannelDraftDirty(draftFrom(current), draft, keyInput, clearKey),
    [draft, current, keyInput, clearKey],
  );

  const overrides = useMemo(
    () => getConnectionOverrides(current, draft, keyInput),
    [current, draft, keyInput],
  );

  const models = isNew ? draftModels : overrideModels ?? current?.models;
  const canFetch = canFetchChannelModels({
    isNew,
    kind: draft.kind,
    baseUrl: draft.base_url,
    key: keyInput,
    hasSavedKey,
  });
  const probeSig = channelProbeSignature({ baseUrl: draft.base_url, protocol: draft.protocol, key: keyInput });

  // 改动连接字段时作废在途的拉取请求，防止旧结果回写。
  const prevProbeSig = useRef(probeSig);
  useEffect(() => {
    if (!open) {
      prevProbeSig.current = probeSig;
      return;
    }
    if (prevProbeSig.current !== probeSig) {
      prevProbeSig.current = probeSig;
      fetchScheduler.current.onSignatureChanged();
      setFetching(false);
      if (isNew) setDraftDetected({});
    }
  }, [open, probeSig]);

  // 粘贴/输入地址、Key 或切换协议后防抖 300ms 自动拉取模型列表。
  useEffect(() => {
    const scheduled = fetchScheduler.current.scheduleAuto(
      { open, canFetch, fetching, sig: probeSig },
      () => {
        void fetchModels({ manual: false });
      },
    );
    if (!scheduled) return;
    return () => {
      fetchScheduler.current.cancelTimer();
    };
  }, [open, canFetch, probeSig, draft.kind]);

  const modelOptions = useMemo<ComboOption[]>(() => {
    const items = models?.items || [];
    const g = {
      current: en ? "Current selection" : "当前选择",
      ok: en ? "Tested · works" : "测试通过",
      untested: en ? "Not tested" : "未测试",
      failed: en ? "Test failed" : "测试失败",
    };
    const order = { ok: 0, untested: 1, failed: 2 } as const;
    const list: ComboOption[] = [...items]
      .sort((a, b) => order[a.status] - order[b.status])
      .map((m) => ({
        value: m.id,
        label: m.label && m.label !== m.id ? m.label : undefined,
        group: g[m.status],
        hint:
          m.status === "failed"
            ? probeErrorMessage(m.error, lang)
            : m.tested_at
              ? relativeTime(m.tested_at, en)
              : undefined,
        hintTone: m.status === "failed" ? ("warn" as const) : undefined,
      }));
    const trimmed = draft.model.trim();
    if (draft.kind === "llm" && trimmed && items.length > 0 && !items.some((m) => m.id === trimmed)) {
      list.unshift({
        value: trimmed,
        group: g.current,
        hint: en ? "Not in fetched list" : "不在拉取列表中",
        hintTone: "warn",
      });
    }
    return list;
  }, [models, en, lang, draft.model, draft.kind]);

  const validate = (forTest = false) => {
    const next: FieldErrors = {};
    if (!draft.base_url.trim()) {
      if (draft.kind === "llm") next.base_url = en ? "Enter the service address." : "请填写服务地址。";
    } else if (!validChannelBaseUrl(draft.base_url)) {
      next.base_url = en
        ? "Use https://, or http:// only for 127.0.0.1 / localhost."
        : "只能用 https://；本机地址（127.0.0.1、localhost）才可以用 http://。";
    }
    if (draft.kind === "llm" && !draft.model.trim()) next.model = en ? "Choose or type a model." : "请选择或输入模型。";
    if (forTest && isNew && !keyInput.trim()) next.key = en ? "Enter the API key to test." : "填好 API Key 才能测试。";
    setErrors(next);
    return !Object.keys(next).length;
  };

  const handleKindChange = (kind: ChannelKind) => {
    if (kind === draft.kind) return;
    clearAutoTestTimer();
    fetchScheduler.current.reset();
    testGate.current.abort();
    autoTestLastSig.current = "";
    setFetching(false);
    setTesting(false);
    setTestingCancelled(false);
    setDraft((d) => ({ ...d, kind, model: kind === "llm" ? d.model : "" }));
    setErrors({});
    setDraftModels(undefined);
    setOverrideModels(undefined);
    setDraftDetected({});
    setTest(undefined);
    setTestSnap(undefined);
  };

  const save = async (): Promise<ChannelView | null> => {
    if (fetching || !validate()) return null;
    clearAutoTestTimer();
    setSaving(true);
    try {
      const tempSet = Boolean(draft.params?.temperature_set);
      const nextParams = {
        temperature: tempSet ? clampTemperature(draft.params?.temperature ?? 0) : 0,
        temperature_set: tempSet,
        max_tokens: clampMaxTokens(draft.params?.max_tokens ?? 0),
        disable_thinking: draft.params?.disable_thinking ?? true,
      };
      const res = await llmApi.saveChannel({
        ...draft,
        model: draft.kind === "llm" ? draft.model.trim() : "",
        base_url: draft.base_url.trim(),
        params: nextParams,
        api_key: clearKey ? null : keyInput.trim() || undefined,
        ...(isNew && draft.kind === "llm" && draftModels ? { models: draftModels } : {}),
        ...(isNew && draft.kind === "llm" && Object.keys(draftDetected).length ? { detected: draftDetected } : {}),
      });
      const matchingTest =
        test && isTestSnapshotEqual(testSnap, buildTestSnapshot(draft, keyInput))
          ? test
          : undefined;
      setCurrent(res.channel);
      setDraft(draftFrom(res.channel));
      setKeyInput("");
      setReplacingKey(false);
      setClearKey(false);
      setOverrideModels(undefined);
      onSaved(res.channel, matchingTest);
      return res.channel;
    } catch (err) {
      const code = err instanceof ApiError ? err.message : "";
      const detail = err instanceof ApiError ? err.raw : undefined;
      const msg = probeErrorMessage(code || undefined, lang, detail);
      if (code === "invalid_endpoint") setErrors({ base_url: msg });
      else if (code === "model_required") setErrors({ model: msg });
      else if (code === "invalid_api_key") setErrors({ key: msg });
      else setErrors({ form: msg });
      return null;
    } finally {
      setSaving(false);
    }
  };

  const cancelTest = () => {
    clearAutoTestTimer();
    testGate.current.abort();
    setTesting(false);
    setTestingCancelled(true);
  };

  const runDraftTest = async (opts?: { auto?: boolean }) => {
    if (!opts?.auto && !validate(true)) return;
    const model = draft.kind === "llm" ? draft.model.trim() : "";
    const sig = probeSig;
    const hadFetchedList = Boolean(draftModels?.fetched_at);
    const snap = buildTestSnapshot(draft, keyInput, model);
    autoTestLastSig.current = `${draft.base_url.trim()}|${draft.protocol}|${keyInput.trim()}|${model}`;
    const ticket = testGate.current.next();
    setTestingCancelled(false);
    setTesting(true);
    const started = Date.now();
    let outcome: TestOutcome;
    try {
      const res = await llmApi.testDraft(
        {
          kind: draft.kind,
          protocol: draft.protocol,
          base_url: draft.base_url.trim(),
          api_key: keyInput.trim(),
          model: model || undefined,
          params: draft.params,
        },
        { signal: ticket.signal },
      );
      if (!ticket.isCurrent()) return;
      outcome = { ...res, at: Date.now(), model };
    } catch (err) {
      if (!ticket.isCurrent()) return;
      const code = err instanceof ApiError ? err.message : "";
      const detail = err instanceof ApiError ? err.raw : undefined;
      const field = code ? fetchErrorField(code) : "form";
      if (!opts?.auto && field !== "model" && field !== "form" && classifyChannelErrorTone(code) === "error") {
        setErrors((e) => ({ ...e, [field]: probeErrorMessage(code, lang, detail) }));
      }
      outcome = {
        ok: false,
        latency_ms: Date.now() - started,
        error: code || "operation_failed",
        detail,
        at: Date.now(),
        model,
      };
    } finally {
      if (ticket.isCurrent()) setTesting(false);
    }
    if (!ticket.isCurrent()) return;
    setTest(outcome);
    setTestSnap(snap);
    if (draft.kind === "llm" && model) {
      setDraftModels((m) => markModelResult(m, model, outcome.ok, outcome.error, outcome.latency_ms, outcome.adaptations));
      if (outcome.ok && outcome.protocol) {
        setDraftDetected((d) => ({ ...d, [model]: outcome.protocol! }));
      }
      if (outcome.ok) {
        const { shouldAutoFetch } = fetchScheduler.current.markTestedSuccess(sig, hadFetchedList);
        if (shouldAutoFetch && canFetch) {
          void fetchModels({ manual: false });
        }
      }
    }
  };

  const runTest = async (opts?: { auto?: boolean }) => {
    clearAutoTestTimer();
    if (isNew) return runDraftTest(opts);
    if (!current?.id) return;
    if (!opts?.auto && !validate()) return;
    const model = draft.kind === "llm" ? draft.model.trim() : "";
    const snap = buildTestSnapshot(draft, keyInput, model);
    autoTestLastSig.current = `${draft.base_url.trim()}|${draft.protocol}|${keyInput.trim()}|${model}`;
    const ticket = testGate.current.next();
    setTestingCancelled(false);
    setTesting(true);
    const started = Date.now();
    try {
      const res = await llmApi.testChannel(current.id, model || undefined, overrides, {
        signal: ticket.signal,
      });
      if (!ticket.isCurrent()) return;
      const outcome: TestOutcome = { ...res, at: Date.now(), model };
      setTest(outcome);
      setTestSnap(snap);
      if (!overrides) {
        if (res.channel) {
          setCurrent(res.channel);
          onSaved(res.channel);
        } else {
          // 兼容旧版后端未在 test 响应里回传 channel 的情况，本地同步抽屉视图。
          setCurrent((prev) => {
            if (!prev || prev.id !== current.id) return prev;
            const nextModels =
              draft.kind === "llm" && model
                ? markModelResult(prev.models, model, outcome.ok, outcome.error, outcome.latency_ms, outcome.adaptations)
                : prev.models;
            const nextDetected =
              outcome.ok && outcome.protocol && model
                ? { ...(prev.detected || {}), [model]: outcome.protocol }
                : prev.detected;
            return { ...prev, models: nextModels, detected: nextDetected };
          });
        }
        onTested(current.id, outcome);
      } else if (draft.kind === "llm" && model) {
        setOverrideModels((prev) =>
          markModelResult(prev ?? current.models, model, outcome.ok, outcome.error, outcome.latency_ms, outcome.adaptations),
        );
      }
    } catch (err) {
      if (!ticket.isCurrent()) return;
      const code = err instanceof ApiError ? err.message : "";
      const detail = err instanceof ApiError ? err.raw : undefined;
      const field = code ? fetchErrorField(code) : "form";
      if (!opts?.auto && field !== "model" && field !== "form" && classifyChannelErrorTone(code) === "error") {
        setErrors((e) => ({ ...e, [field]: probeErrorMessage(code, lang, detail) }));
      }
      const outcome: TestOutcome = {
        ok: false,
        latency_ms: Date.now() - started,
        error: code || "operation_failed",
        detail,
        at: Date.now(),
        model,
      };
      setTest(outcome);
      setTestSnap(snap);
      if (!overrides) onTested(current.id, outcome);
    } finally {
      if (ticket.isCurrent()) setTesting(false);
    }
  };

  // 选好模型后防抖自动测一次（短样例、可取消、不保存）。
  const trimmedModel = draft.model.trim();
  const autoTestSig = `${draft.base_url.trim()}|${draft.protocol}|${keyInput.trim()}|${trimmedModel}`;
  const canAutoTest =
    open &&
    draft.kind === "llm" &&
    trimmedModel.length > 0 &&
    validChannelBaseUrl(draft.base_url) &&
    (isNew ? keyInput.trim().length > 0 : hasSavedKey || keyInput.trim().length > 0);

  useEffect(() => {
    clearAutoTestTimer();
    if (!canAutoTest || fetching || autoTestLastSig.current === autoTestSig) {
      return;
    }
    autoTestTimer.current = window.setTimeout(() => {
      autoTestTimer.current = undefined;
      if (autoTestLastSig.current === autoTestSig) return;
      void runTest({ auto: true });
    }, AUTO_TEST_DELAY_MS);
    return () => {
      clearAutoTestTimer();
    };
  }, [canAutoTest, autoTestSig, fetching]);

  const fetchModels = async (opts?: { manual?: boolean }) => {
    if (!canFetch) return;
    void opts?.manual;
    const sig = probeSig;
    const started = fetchScheduler.current.beginFetch(sig);
    if (!started) return;
    const { ticket, keepTested } = started;
    setFetching(true);
    setErrors((e) => ({ ...e, model: undefined, key: undefined, base_url: undefined }));
    try {
      if (isNew) {
        const res = await llmApi.fetchDraftModels(
          {
            kind: draft.kind,
            protocol: draft.protocol,
            base_url: draft.base_url.trim(),
            api_key: keyInput.trim(),
          },
          { signal: ticket.signal },
        );
        if (!ticket.isCurrent()) return;
        setDraftModels((prev) => {
          if (!keepTested) return res.models;
          const tested = new Map((prev?.items || []).filter((m) => m.tested_at).map((m) => [m.id, m]));
          return { ...res.models, items: res.models.items.map((m) => tested.get(m.id) || m) };
        });
        fetchScheduler.current.markFetched(sig, { updateModelsConn: true });
      } else if (current?.id) {
        const res = await llmApi.fetchModels(current.id, overrides, { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        if (overrides) {
          if (res.models) {
            setOverrideModels((prev) => {
              if (!keepTested) return res.models;
              const tested = new Map(
                ((prev ?? current.models)?.items || []).filter((m) => m.tested_at).map((m) => [m.id, m]),
              );
              return { ...res.models!, items: res.models!.items.map((m) => tested.get(m.id) || m) };
            });
          }
        } else if (res.channel) {
          setOverrideModels(undefined);
          setCurrent(res.channel);
          onSaved(res.channel);
        } else if (res.models) {
          setCurrent((prev) => (prev && prev.id === current.id ? { ...prev, models: res.models } : prev));
        }
        fetchScheduler.current.markFetched(sig, { updateModelsConn: true });
      }
    } catch (err) {
      if (!ticket.isCurrent()) return;
      const code = err instanceof ApiError ? err.message : "";
      const detail = err instanceof ApiError ? err.raw : undefined;
      const msg = code ? probeErrorMessage(code, lang, detail) : resolveError(err, lang).message;
      const field = fetchErrorField(code);
      setErrors((e) => ({
        ...e,
        [field]: field === "model" ? `${en ? "Could not fetch models" : "拉取失败"}：${msg}` : msg,
      }));
      // 失败也记下这组配置，避免自动反复重试同一个错误；改了地址、协议或 Key 会重新拉取。
      fetchScheduler.current.markFetched(sig, { updateModelsConn: false });
    } finally {
      fetchScheduler.current.finishFetch(ticket);
      if (ticket.isCurrent()) {
        setFetching(false);
      }
    }
  };

  const detected = isNew
    ? draft.protocol === "auto" && draftDetected[draft.model]
      ? { protocol: draftDetected[draft.model], detected: true }
      : undefined
    : current
      ? effectiveProtocol({ ...current, model: draft.model, protocol: draft.protocol })
      : undefined;
  const modelCount = models?.items.length || 0;
  const staleList = fetchScheduler.current.isStaleList({
    hasFetchedAt: Boolean(models?.fetched_at),
    isNew,
    hasOverrides: Boolean(overrides),
    sig: probeSig,
  });

  const currentSnap = buildTestSnapshot(draft, keyInput);
  const testMatchesConfig = Boolean(test) && isTestSnapshotEqual(testSnap, currentSnap);
  const visibleTest = testMatchesConfig ? test : undefined;

  const testError =
    visibleTest && !visibleTest.ok
      ? probeErrorMessage(visibleTest.error, lang, visibleTest.detail)
      : "";
  const testErrorField = visibleTest && !visibleTest.ok && visibleTest.error ? fetchErrorField(visibleTest.error) : "model";
  // 同一条错误不要在 Key/地址字段下面和模型字段下面各报一次。
  const urlTestErrorTone = testError && testErrorField === "base_url" ? classifyChannelErrorTone(visibleTest?.error) : "error";
  const urlTestError =
    draft.kind === "llm" && testError && testErrorField === "base_url" && !errors.base_url
      ? testError
      : "";
  const keyTestError =
    testError &&
    !errors.key &&
    (draft.kind === "deepl" ? testErrorField !== "base_url" : testErrorField === "key")
      ? testError
      : "";
  const errorShownElsewhere = Boolean(errors.key || errors.base_url || keyTestError || urlTestError);
  const modelTestError =
    draft.kind === "llm" && testError && !errorShownElsewhere
      ? testError
      : "";
  const testErrorTone =
    visibleTest && !visibleTest.ok ? classifyChannelErrorTone(visibleTest.error) : "error";
  const channelDisplayName =
    draft.label.trim() || hostLabelOf(draft.base_url) || (en ? "New channel" : "新渠道");
  const targetLabel = formatChannelModelLabel(channelDisplayName, draft.model.trim(), en, draft.kind);
  const currentModelItem = draft.model.trim()
    ? models?.items.find((m) => m.id === draft.model.trim())
    : undefined;
  const currentAdaptations = mergeAdaptations(
    currentModelItem?.adaptations,
    visibleTest?.ok ? visibleTest.adaptations : undefined,
  );
  const adaptationNote = formatAdaptationNote(currentAdaptations, en);
  const drawerTestText = formatDrawerTestResult({
    testing,
    cancelled: testingCancelled,
    result: visibleTest,
    targetLabel,
    protocolName: visibleTest?.protocol ? protocolLabel(visibleTest.protocol) : undefined,
    lang,
  });
  const testLine = testing ? (
    <span class="ui-inline-result" data-tone="info" role="status" title={drawerTestText?.title}>
      <span class="ui-truncate">{drawerTestText?.text}</span>
      <Button size="sm" variant="ghost" onClick={cancelTest}>
        {en ? "Cancel" : "取消"}
      </Button>
    </span>
  ) : testingCancelled ? (
    <span class="ui-inline-result" role="status" title={drawerTestText?.title}>
      {drawerTestText?.text}
    </span>
  ) : visibleTest && drawerTestText ? (
    <span
      class="ui-inline-result"
      data-tone={visibleTest.ok ? "ok" : testErrorTone}
      role="status"
      title={drawerTestText.title}
    >
      <span class="ui-truncate">{drawerTestText.text}</span>
    </span>
  ) : null;

  const keyNoteVisible = Boolean(errors.key || keyTestError || clearKey || replacingKey);

  return (
    <Drawer
      open={open}
      hidden={hidden}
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
      lang={lang}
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
            disabled={!dirty || fetching}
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
              onChange={handleKindChange}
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
              patch({ base_url: v });
              clearError("base_url");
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
              onValueInput={(v) => {
                setKeyInput(v);
                if (clearKey && v.trim() !== "") {
                  setClearKey(false);
                  setReplacingKey(true);
                }
                clearError("key");
              }}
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
              <Button size="sm" variant="ghost" onClick={() => setClearKey(false)}>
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
                  setReplacingKey(false);
                  setKeyInput("");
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
                    onClick={() => void fetchModels({ manual: true })}
                  >
                    {modelCount && !staleList ? (en ? "Refresh list" : "刷新列表") : en ? "Fetch models" : "拉取模型"}
                  </Button>
                ) : null}
              </div>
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
                data-tone={errors.model ? "error" : modelTestError ? testErrorTone : undefined}
                role={errors.model || modelTestError ? "alert" : undefined}
              >
                {errors.model ||
                  (modelTestError ? `${targetLabel}：${modelTestError}` : null) ||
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
                    patch({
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
                        patch({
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
                    onValueInput={(v) => patch({ params: { ...draft.params!, max_tokens: clampMaxTokens(v) } })}
                  />
                  <span class="field-hint">
                    {en ? "0 sizes it from the paragraph length (0–65536)." : "0 表示按段落长度自动计算（0–65536）。"}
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
