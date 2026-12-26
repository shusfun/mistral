// 渠道编辑抽屉：地址、Key（永不回显）、协议、模型组合框、就地拉取与测试；草稿存模块级 store，切页不丢。
import { useId, useMemo } from "preact/hooks";
import { Button } from "@shared/design-system";
import { formatRelative } from "@shared/design-system/format";
import { effectiveProtocol, protocolLabel } from "../llm-api";
import type { ChannelView } from "../llm-types";
import { ChannelEditorFields } from "../pages/channels/ChannelEditorFields";
import {
  buildTestSnapshot,
  channelEditorDraftStore,
  fetchErrorField,
  hostLabelOf,
  isModelMissingFromList,
  isTestSnapshotEqual,
} from "../pages/channels/channel-draft";
import {
  classifyChannelErrorTone,
  formatAdaptationNote,
  formatChannelModelLabel,
  formatDrawerTestResult,
  mergeAdaptations,
  probeErrorMessage,
  type SessionTestOutcome,
} from "../pages/channels/channel-errors";
import { useChannelEditorController } from "../pages/channels/useChannelEditorController";
import { Drawer, type ComboOption } from "../ui/overlays";

export type TestOutcome = SessionTestOutcome;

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
  const fmtLang = en ? "en" : "zh";
  const ids = {
    url: useId(),
    key: useId(),
    keyNote: useId(),
    model: useId(),
    modelNote: useId(),
    proto: useId(),
  };

  const ctrl = useChannelEditorController({
    open,
    hidden,
    channel,
    en,
    lang,
    lastTest,
    onSaved,
    onTested,
  });

  const { draft, current, keyInput, models, isNew, test, testSnap } = ctrl;

  const modelMissingFromList = useMemo(
    () => draft.kind === "llm" && isModelMissingFromList(draft.model, models?.items),
    [draft.kind, draft.model, models?.items],
  );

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
              ? formatRelative(m.tested_at, fmtLang)
              : undefined,
        hintTone: m.status === "failed" ? ("warn" as const) : undefined,
      }));
    const trimmed = draft.model.trim();
    if (modelMissingFromList && trimmed) {
      list.unshift({
        value: trimmed,
        group: g.current,
        hint: en ? "Not in fetched list" : "不在拉取列表中",
        hintTone: "warn",
      });
    }
    return list;
  }, [models, en, lang, fmtLang, draft.model, modelMissingFromList]);

  const detected = isNew
    ? draft.protocol === "auto" && ctrl.draftDetected[draft.model]
      ? { protocol: ctrl.draftDetected[draft.model], detected: true }
      : undefined
    : current
      ? effectiveProtocol({ ...current, model: draft.model, protocol: draft.protocol })
      : undefined;
  const modelCount = models?.items.length || 0;

  const currentSnap = buildTestSnapshot(draft, keyInput);
  const visibleTest = Boolean(test) && isTestSnapshotEqual(testSnap, currentSnap) ? test : undefined;
  const testError = visibleTest && !visibleTest.ok ? probeErrorMessage(visibleTest.error, lang, visibleTest.detail) : "";
  const testErrorField = visibleTest && !visibleTest.ok && visibleTest.error ? fetchErrorField(visibleTest.error) : "model";
  const urlTestErrorTone = testError && testErrorField === "base_url" ? classifyChannelErrorTone(visibleTest?.error) : "error";
  const urlTestError = draft.kind === "llm" && testError && testErrorField === "base_url" && !ctrl.errors.base_url ? testError : "";
  const keyTestError = testError && !ctrl.errors.key && draft.kind === "deepl" ? testError : "";
  const modelTestError = draft.kind === "llm" && testError && !urlTestError ? testError : "";
  const testErrorTone = visibleTest && !visibleTest.ok ? classifyChannelErrorTone(visibleTest.error) : "error";
  const channelDisplayName = draft.label.trim() || hostLabelOf(draft.base_url) || (en ? "New channel" : "新渠道");
  const targetLabel = formatChannelModelLabel(channelDisplayName, draft.model.trim(), en, draft.kind);
  const currentModelItem = draft.model.trim() ? models?.items.find((m) => m.id === draft.model.trim()) : undefined;
  const adaptationNote = formatAdaptationNote(
    mergeAdaptations(currentModelItem?.adaptations, visibleTest?.ok ? visibleTest.adaptations : undefined),
    en,
  );
  const drawerTestText = formatDrawerTestResult({
    testing: ctrl.testing,
    cancelled: ctrl.testingCancelled,
    result: visibleTest,
    targetLabel,
    protocolName: visibleTest?.protocol ? protocolLabel(visibleTest.protocol) : undefined,
    lang,
  });

  const testLine = ctrl.testing ? (
    <span class="ui-inline-result" data-tone="info" role="status" title={drawerTestText?.title}>
      <span class="ui-truncate">{drawerTestText?.text}</span>
      <Button size="sm" variant="ghost" onClick={ctrl.cancelTest}>
        {en ? "Cancel" : "取消"}
      </Button>
    </span>
  ) : ctrl.testingCancelled ? (
    <span class="ui-inline-result" role="status" title={drawerTestText?.title}>
      {drawerTestText?.text}
    </span>
  ) : visibleTest && drawerTestText ? (
    <span class="ui-inline-result" data-tone={visibleTest.ok ? "ok" : testErrorTone} role="status" title={drawerTestText.title}>
      <span class="ui-truncate">{drawerTestText.text}</span>
    </span>
  ) : null;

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
          : [
              current?.base_url,
              draft.kind === "llm"
                ? detected?.protocol
                  ? `${protocolLabel(detected.protocol)}${detected.detected ? (en ? " (auto-detected)" : "（自动探测）") : ""}`
                  : draft.protocol === "auto"
                    ? en
                      ? "Auto-detect"
                      : "自动探测"
                    : protocolLabel(draft.protocol)
                : "DeepL",
            ]
              .filter(Boolean)
              .join(" · ")
      }
      onClose={() => {
        channelEditorDraftStore.clear();
        onClose();
      }}
      dirty={ctrl.dirty}
      lang={lang}
      footer={(requestCancel) => (
        <>
          <div class="ui-spacer rt-test-line">
            <Button size="sm" variant="secondary" busy={ctrl.testing} disabled={ctrl.saving} onClick={() => void ctrl.runTest()}>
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
            busy={ctrl.saving && !ctrl.testing}
            disabled={!ctrl.dirty}
            onClick={async () => {
              if (await ctrl.save()) onClose();
            }}
          >
            {en ? "Save" : "保存"}
          </Button>
        </>
      )}
    >
      <ChannelEditorFields
        ids={ids}
        draft={draft}
        isNew={isNew}
        en={en}
        lang={lang}
        showKeyInput={ctrl.showKeyInput}
        keyInput={keyInput}
        clearKey={ctrl.clearKey}
        replacingKey={ctrl.replacingKey}
        errors={ctrl.errors}
        canFetch={ctrl.canFetch}
        fetching={ctrl.fetching}
        staleList={ctrl.staleList}
        models={models}
        modelCount={modelCount}
        modelOptions={modelOptions}
        modelMissingFromList={modelMissingFromList}
        detectedProtocol={detected?.protocol}
        targetLabel={targetLabel}
        urlTestError={urlTestError}
        urlTestErrorTone={urlTestErrorTone}
        keyTestError={keyTestError}
        modelTestError={modelTestError}
        testErrorTone={testErrorTone}
        adaptationNote={adaptationNote}
        onPatch={ctrl.patchDraft}
        onKindChange={ctrl.handleKindChange}
        onKeyInput={(v) => {
          ctrl.commitState((s) => ({
            ...s,
            keyInput: v,
            clearKey: s.clearKey && v.trim() !== "" ? false : s.clearKey,
            replacingKey: s.clearKey && v.trim() !== "" ? true : s.replacingKey,
            errors: s.errors.key ? { ...s.errors, key: undefined } : s.errors,
          }));
        }}
        onReplacingKey={(v) => ctrl.commitState((s) => ({ ...s, replacingKey: v }))}
        onClearKey={(v) => ctrl.commitState((s) => ({ ...s, clearKey: v }))}
        onClearError={ctrl.clearError}
        onFetchModels={() => void ctrl.fetchModels({ manual: true })}
      />
    </Drawer>
  );
}
