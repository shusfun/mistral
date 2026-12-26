// 渠道编辑抽屉状态与异步控制器：草稿 store 同步、自动/手动拉取模型、草稿/覆盖测试、校验与保存。
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { createRequestGate, resolveError } from "@shared/design-system";
import { canFetchChannelModels, channelProbeSignature, validChannelBaseUrl } from "@shared/channel-probe";
import { ApiError } from "../../api";
import { llmApi } from "../../llm-api";
import { createModelFetchScheduler } from "../../model-fetch-scheduler";
import type { ChannelDraft, ChannelKind, ChannelView } from "../../llm-types";
import {
  buildTestSnapshot,
  channelEditorDraftStore,
  clampMaxTokens,
  clampTemperature,
  createEmptyEditorState,
  draftFrom,
  getConnectionOverrides,
  isChannelDraftDirty,
  isTestSnapshotEqual,
  markModelResult,
  type ChannelEditorDraftState,
  type EditorFieldErrors,
} from "./channel-draft";
import {
  probeErrorMessage,
  type SessionTestOutcome,
} from "./channel-errors";

const AUTO_TEST_DELAY_MS = 500;

export function useChannelEditorController({
  open,
  hidden,
  channel,
  en,
  lang,
  lastTest,
  onSaved,
  onTested,
}: {
  open: boolean;
  hidden: boolean;
  channel?: ChannelView;
  en: boolean;
  lang: "en" | "zh-CN";
  lastTest?: SessionTestOutcome;
  onSaved: (ch: ChannelView, savedTest?: SessionTestOutcome) => void;
  onTested: (id: string, result: SessionTestOutcome) => void;
}) {
  const sessionKey = channel?.id ? `edit:${channel.id}` : "new";
  const [editorState, setEditorState] = useState<ChannelEditorDraftState>(() =>
    open ? channelEditorDraftStore.ensure(sessionKey, channel, lastTest) : createEmptyEditorState(channel, lastTest),
  );
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [testingCancelled, setTestingCancelled] = useState(false);
  const fetchScheduler = useRef(createModelFetchScheduler());
  const testGate = useRef(createRequestGate());
  const autoTestTimer = useRef<number | undefined>(undefined);
  const autoTestLastSig = useRef<string>("");

  const commitState = (updater: (prev: ChannelEditorDraftState) => ChannelEditorDraftState) => {
    setEditorState((prev) => {
      const next = updater(prev);
      if (open) channelEditorDraftStore.setState(next);
      return next;
    });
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
      channelEditorDraftStore.clear();
      setEditorState(createEmptyEditorState(undefined, undefined));
      return;
    }

    const ensured = channelEditorDraftStore.ensure(sessionKey, channel, lastTest);
    const baseDraft = ensured.draft;
    const initialSig = channelProbeSignature({
      baseUrl: baseDraft.base_url,
      protocol: baseDraft.protocol,
      key: ensured.keyInput,
    });
    fetchScheduler.current.reset({ initialSig: channel?.id && ensured.keyInput === "" ? initialSig : undefined });
    autoTestLastSig.current = channel?.id
      ? `${baseDraft.base_url.trim()}|${baseDraft.protocol}|${ensured.keyInput.trim()}|${baseDraft.model.trim()}`
      : "";
    setEditorState(ensured);
  }, [open, sessionKey]);

  useEffect(
    () => () => {
      clearAutoTestTimer();
      fetchScheduler.current.dispose();
      testGate.current.abort();
    },
    [],
  );

  const {
    draft,
    current,
    keyInput,
    replacingKey,
    clearKey,
    errors,
    draftModels,
    overrideModels,
    draftDetected,
    test,
    testSnap,
  } = editorState;

  const isNew = !current?.id;
  const hasSavedKey = Boolean(current?.has_key) && !clearKey;
  const showKeyInput = !hasSavedKey || replacingKey;

  const patchDraft = (p: Partial<ChannelDraft>) =>
    commitState((s) => ({ ...s, draft: { ...s.draft, ...p } }));

  const clearError = (field: keyof EditorFieldErrors) =>
    commitState((s) => (s.errors[field] ? { ...s, errors: { ...s.errors, [field]: undefined } } : s));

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
      if (isNew) commitState((s) => ({ ...s, draftDetected: {} }));
    }
  }, [open, probeSig]);

  // 填好地址和 Key 后自动拉一次模型列表（新增态与编辑态修改连接字段后均触发）。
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

  const validate = (forTest = false) => {
    const next: EditorFieldErrors = {};
    if (!draft.base_url.trim()) {
      if (draft.kind === "llm") next.base_url = en ? "Enter the service address." : "请填写服务地址。";
    } else if (!validChannelBaseUrl(draft.base_url)) {
      next.base_url = en
        ? "Use https://, or http:// only for 127.0.0.1 / localhost."
        : "只能用 https://；本机地址（127.0.0.1、localhost）才可以用 http://。";
    }
    if (draft.kind === "llm" && !draft.model.trim()) next.model = en ? "Choose or type a model." : "请选择或输入模型。";
    if (forTest && isNew && !keyInput.trim()) next.key = en ? "Enter the API key to test." : "填好 API Key 才能测试。";
    commitState((s) => ({ ...s, errors: next }));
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
    commitState((s) => ({
      ...s,
      draft: { ...s.draft, kind, model: kind === "llm" ? s.draft.model : "" },
      errors: {},
      draftModels: undefined,
      overrideModels: undefined,
      draftDetected: {},
      test: undefined,
      testSnap: undefined,
    }));
  };

  const fetchModels = async (opts?: { manual?: boolean }) => {
    if (!canFetch) return;
    void opts?.manual;
    const sig = probeSig;
    const started = fetchScheduler.current.beginFetch(sig);
    if (!started) return;
    const { ticket, keepTested } = started;
    setFetching(true);
    commitState((s) => ({ ...s, errors: { ...s.errors, model: undefined, key: undefined, base_url: undefined } }));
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
        commitState((s) => {
          if (!keepTested) return { ...s, draftModels: res.models };
          const tested = new Map((s.draftModels?.items || []).filter((x) => x.tested_at).map((x) => [x.id, x]));
          return { ...s, draftModels: { ...res.models, items: res.models.items.map((m) => tested.get(m.id) || m) } };
        });
        fetchScheduler.current.markFetched(sig, { updateModelsConn: true });
      } else if (current?.id) {
        const res = await llmApi.fetchModels(current.id, overrides, { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        if (overrides) {
          if (res.models) {
            commitState((s) => {
              const tested = keepTested
                ? new Map(((s.overrideModels ?? s.current?.models)?.items || []).filter((m) => m.tested_at).map((m) => [m.id, m]))
                : new Map();
              return { ...s, overrideModels: { ...res.models!, items: res.models!.items.map((m) => tested.get(m.id) || m) } };
            });
          }
        } else if (res.channel) {
          commitState((s) => ({ ...s, overrideModels: undefined, current: res.channel }));
          onSaved(res.channel);
        } else if (res.models) {
          commitState((s) => (s.current && s.current.id === current.id ? { ...s, current: { ...s.current, models: res.models } } : s));
        }
        fetchScheduler.current.markFetched(sig, { updateModelsConn: true });
      }
    } catch (err) {
      if (!ticket.isCurrent()) return;
      const code = err instanceof ApiError ? err.message : "";
      const detail = err instanceof ApiError ? err.raw : undefined;
      const msg = code ? probeErrorMessage(code, lang, detail) : resolveError(err, lang).message;
      commitState((s) => ({
        ...s,
        errors: { ...s.errors, model: `${en ? "Could not fetch models" : "拉取失败"}：${msg}` },
      }));
      fetchScheduler.current.markFetched(sig, { updateModelsConn: false });
    } finally {
      fetchScheduler.current.finishFetch(ticket);
      if (ticket.isCurrent()) setFetching(false);
    }
  };

  const runTest = async (opts?: { auto?: boolean }) => {
    clearAutoTestTimer();
    if (!opts?.auto && !validate(isNew)) return;
    const model = draft.kind === "llm" ? draft.model.trim() : "";
    const sig = probeSig;
    const hadFetchedList = Boolean(draftModels?.fetched_at);
    const snap = buildTestSnapshot(draft, keyInput, model);
    autoTestLastSig.current = `${draft.base_url.trim()}|${draft.protocol}|${keyInput.trim()}|${model}`;
    const ticket = testGate.current.next();
    setTestingCancelled(false);
    setTesting(true);
    const started = Date.now();
    try {
      if (isNew) {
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
        const outcome: SessionTestOutcome = { ...res, at: Date.now(), model };
        commitState((s) => ({
          ...s,
          test: outcome,
          testSnap: snap,
          draftModels:
            draft.kind === "llm" && model
              ? markModelResult(s.draftModels, model, outcome.ok, outcome.error, outcome.latency_ms, outcome.adaptations)
              : s.draftModels,
          draftDetected:
            draft.kind === "llm" && model && outcome.ok && outcome.protocol
              ? { ...s.draftDetected, [model]: outcome.protocol }
              : s.draftDetected,
        }));
        if (draft.kind === "llm" && model && outcome.ok) {
          const { shouldAutoFetch } = fetchScheduler.current.markTestedSuccess(sig, hadFetchedList);
          if (shouldAutoFetch && canFetch) void fetchModels({ manual: false });
        }
      } else if (current?.id) {
        const res = await llmApi.testChannel(current.id, model || undefined, overrides, { signal: ticket.signal });
        if (!ticket.isCurrent()) return;
        const outcome: SessionTestOutcome = { ...res, at: Date.now(), model };
        commitState((s) => {
          if (!overrides) {
            if (res.channel) return { ...s, test: outcome, testSnap: snap, current: res.channel };
            if (s.current && s.current.id === current.id) {
              const nextModels =
                draft.kind === "llm" && model
                  ? markModelResult(s.current.models, model, outcome.ok, outcome.error, outcome.latency_ms, outcome.adaptations)
                  : s.current.models;
              const nextDetected =
                outcome.ok && outcome.protocol && model
                  ? { ...(s.current.detected || {}), [model]: outcome.protocol }
                  : s.current.detected;
              return { ...s, test: outcome, testSnap: snap, current: { ...s.current, models: nextModels, detected: nextDetected } };
            }
          } else if (draft.kind === "llm" && model) {
            return {
              ...s,
              test: outcome,
              testSnap: snap,
              overrideModels: markModelResult(s.overrideModels ?? s.current?.models, model, outcome.ok, outcome.error, outcome.latency_ms, outcome.adaptations),
            };
          }
          return { ...s, test: outcome, testSnap: snap };
        });
        if (!overrides) {
          if (res.channel) onSaved(res.channel);
          onTested(current.id, outcome);
        }
      }
    } catch (err) {
      if (!ticket.isCurrent()) return;
      const code = err instanceof ApiError ? err.message : "";
      const detail = err instanceof ApiError ? err.raw : undefined;
      const outcome: SessionTestOutcome = {
        ok: false,
        latency_ms: Date.now() - started,
        error: code || "operation_failed",
        detail,
        at: Date.now(),
        model,
      };
      commitState((s) => ({
        ...s,
        test: outcome,
        testSnap: snap,
        draftModels:
          isNew && draft.kind === "llm" && model
            ? markModelResult(s.draftModels, model, false, outcome.error, outcome.latency_ms)
            : s.draftModels,
      }));
      if (!isNew && current?.id && !overrides) onTested(current.id, outcome);
    } finally {
      if (ticket.isCurrent()) setTesting(false);
    }
  };

  const trimmedModel = draft.model.trim();
  const autoTestSig = `${draft.base_url.trim()}|${draft.protocol}|${keyInput.trim()}|${trimmedModel}`;
  const canAutoTest =
    open &&
    !hidden &&
    draft.kind === "llm" &&
    trimmedModel.length > 0 &&
    validChannelBaseUrl(draft.base_url) &&
    (isNew ? keyInput.trim().length > 0 : hasSavedKey || keyInput.trim().length > 0);

  useEffect(() => {
    clearAutoTestTimer();
    if (!canAutoTest || fetching || autoTestLastSig.current === autoTestSig) return;
    autoTestTimer.current = window.setTimeout(() => {
      autoTestTimer.current = undefined;
      if (autoTestLastSig.current === autoTestSig) return;
      void runTest({ auto: true });
    }, AUTO_TEST_DELAY_MS);
    return () => clearAutoTestTimer();
  }, [canAutoTest, autoTestSig, fetching]);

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
        test && isTestSnapshotEqual(testSnap, buildTestSnapshot(draft, keyInput)) ? test : undefined;
      channelEditorDraftStore.clear();
      onSaved(res.channel, matchingTest);
      return res.channel;
    } catch (err) {
      const code = err instanceof ApiError ? err.message : "";
      const detail = err instanceof ApiError ? err.raw : undefined;
      const msg = probeErrorMessage(code || undefined, lang, detail);
      commitState((s) => ({
        ...s,
        errors:
          code === "invalid_endpoint"
            ? { base_url: msg }
            : code === "model_required"
              ? { model: msg }
              : code === "invalid_api_key"
                ? { key: msg }
                : { form: msg },
      }));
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

  const staleList = fetchScheduler.current.isStaleList({
    hasFetchedAt: Boolean(models?.fetched_at),
    isNew,
    hasOverrides: Boolean(overrides),
    sig: probeSig,
  });

  return {
    draft,
    current,
    keyInput,
    replacingKey,
    clearKey,
    errors,
    draftDetected,
    test,
    testSnap,
    models,
    isNew,
    showKeyInput,
    dirty,
    canFetch,
    staleList,
    saving,
    testing,
    fetching,
    testingCancelled,
    commitState,
    patchDraft,
    clearError,
    handleKindChange,
    fetchModels,
    runTest,
    cancelTest,
    save,
  };
}
