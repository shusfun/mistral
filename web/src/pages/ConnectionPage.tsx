import { useEffect, useRef, useState } from "preact/hooks";
import {
  Badge,
  Button,
  CopyButton,
  CopyField,
  DataList,
  Disclosure,
  FeedbackBanner,
  IconDownload,
  IconExternalLink,
  IconEye,
  IconEyeOff,
  IconPlus,
  IconRefresh,
  IconTrash,
  IconUpload,
  Select,
  SettingGroup,
  SettingRow,
  Switch,
  TextInput,
  confirmAction,
  formatBytes,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api, isDesktopMode, nativeCommand } from "../api";
import { t, toUiLang, type ManagerLocale } from "../i18n";
import type { StatusResponse } from "../types";
import { EmptyState, IconButton, PageHeader, Section, StatusDot } from "../ui/primitives";
import { IconPlug } from "../ui/icons";
import { ClientIcon, clientTypeLabel } from "../components/PairingDialog";
import { pairingPendingStatus } from "../pairing-copy";
import { getT3PowerToolsGuide } from "../connection-hints";
import { relativeTime } from "../llm-api";
import type { ClientType } from "../llm-types";

const CLIENT_GROUPS: ClientType[] = ["t3_powertools", "browser_extension"];

interface RevisionItem {
  key: string;
  source: string;
  translation: string;
  source_lang: string;
  target_lang: string;
  domain: string;
  revision: number;
  created_at: number;
}

export function ConnectionPage({
  data,
  locale,
  active = true,
  onRefresh,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  active?: boolean;
  onRefresh: () => Promise<void>;
}) {
  const store = useFeedbackStore();
  const uiLang = toUiLang(locale);
  const en = uiLang === "en";

  const packInputRef = useRef<HTMLInputElement>(null);
  const [tokenValue, setTokenValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [selectedExampleModel, setSelectedExampleModel] = useState(
    data.settings.model || "default",
  );
  const [logsContent, setLogsContent] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);

  const [revisions, setRevisions] = useState<RevisionItem[]>([]);
  const [revSource, setRevSource] = useState("");
  const [revTranslation, setRevTranslation] = useState("");
  const [revDomain, setRevDomain] = useState("*");
  const [revError, setRevError] = useState<{ source?: string; translation?: string }>({});

  const loadRevisions = async (options?: { silent?: boolean }) => {
    try {
      const res = await api<{ revisions: RevisionItem[] }>(
        "/api/v1/revisions?limit=100",
        undefined,
        { silent: options?.silent },
      );
      setRevisions(res.revisions || []);
    } catch {
      // non-fatal
    }
  };

  const prevActiveRef = useRef(active);

  useEffect(() => {
    void loadRevisions({ silent: true });
  }, []);

  useEffect(() => {
    if (!prevActiveRef.current && active) {
      void loadRevisions({ silent: true });
    }
    prevActiveRef.current = active;
  }, [active]);

  const ensureToken = async (): Promise<string> => {
    if (tokenValue) return tokenValue;
    const res = await api<{ token: string }>("/api/v1/token");
    setTokenValue(res.token);
    return res.token;
  };

  const handleToggleReveal = () =>
    runTracked(
      { key: "conn:reveal", scope: "connection", lang: uiLang },
      async () => {
        if (!revealed) {
          await ensureToken();
        }
        setRevealed((r) => !r);
      },
    );

  const handleRotateToken = async () => {
    const ok = await confirmAction({
      title: en ? "Rotate Local Access Token" : "轮换本机访问 Token",
      message: en
        ? "Generate a new random token for OpenAI / CLI API clients? Paired Qingyi browser extensions use separate extension tokens and stay connected."
        : "确定重新生成 OpenAI / CLI 访问 Token 吗？已配对的轻译扩展使用独立授权凭证，不受影响。",
      danger: true,
      lang: uiLang,
    });
    if (!ok) return;
    await runTracked(
      { key: "conn:rotate", scope: "connection", lang: uiLang },
      async () => {
        const res = await api<{ token: string }>("/api/v1/token/rotate", {});
        setTokenValue(res.token);
        setRevealed(true);
        await onRefresh();
        toast(
          en ? "New API token generated." : "已生成新的本机 API Token。",
          "success",
        );
      },
    );
  };

  const handleExportDiagnostics = () =>
    runTracked(
      { key: "conn:export", scope: "connection", lang: uiLang },
      async () => {
        if (isDesktopMode) {
          await nativeCommand("export");
          toast(
            en
              ? "Diagnostics file saved (tokens & keys redacted)."
              : "已保存脱敏诊断文件（所有密钥与 Token 已自动剔除）。",
            "success",
          );
          return;
        }
        const diag = await api<Record<string, unknown>>("/api/v1/diagnostics");
        const blob = new Blob([JSON.stringify(diag, null, 2)], {
          type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `mistral-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        toast(
          en
            ? "Exported redacted diagnostics JSON."
            : "已导出脱敏诊断 JSON。",
          "success",
        );
      },
    );

  const handleImportPackDesktopOrFile = () =>
    runTracked(
      { key: "conn:import-pack", scope: "connection", lang: uiLang },
      async () => {
        if (isDesktopMode) {
          const m = await nativeCommand<{ id?: string; version?: number } | null>(
            "import-pack",
          );
          if (!m) return;
          await onRefresh();
          toast(
            en
              ? `Imported dictionary pack ${m.id} v${m.version}.`
              : `已导入词库包 ${m.id} v${m.version}。`,
            "success",
          );
          return;
        }
        packInputRef.current?.click();
      },
    );

  const handlePackFileChosen = async (e: Event) => {
    const file = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    if (packInputRef.current) packInputRef.current.value = "";
    await runTracked(
      { key: "conn:import-pack", scope: "connection", lang: uiLang },
      async () => {
        const resp = await fetch(
          `/api/v1/packs/import?source=${encodeURIComponent(file.name)}`,
          {
            method: "POST",
            headers: { "X-Mistral-UI": "1" },
            body: file,
          },
        );
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          throw new Error(json?.error?.code || "INVALID_PACK");
        }
        await onRefresh();
        toast(
          en
            ? `Imported pack ${json.manifest?.id} v${json.manifest?.version}.`
            : `已导入词库包 ${json.manifest?.id} v${json.manifest?.version}。`,
          "success",
        );
      },
    );
  };

  const handleSaveRevision = () => {
    const src = revSource.trim();
    const dst = revTranslation.trim();
    if (!src || !dst) {
      setRevError({
        source: !src ? (en ? "Source text is required." : "请填写原文。") : undefined,
        translation: !dst
          ? en
            ? "Preferred translation is required."
            : "请填写固定译文。"
          : undefined,
      });
      return;
    }
    setRevError({});
    return runTracked(
      { key: "conn:save-rev", scope: "connection", lang: uiLang },
      async () => {
        await api("/api/v1/revisions", {
          source: src,
          translation: dst,
          source_lang: "auto",
          target_lang: data.settings.default_target_lang || "zh-CN",
          domain: revDomain.trim() || "*",
        });
        setRevSource("");
        setRevTranslation("");
        await Promise.all([loadRevisions(), onRefresh()]);
        toast(en ? "Revision saved." : "已保存人工修订。", "success");
      },
    );
  };

  const handleRefreshLogs = () =>
    runTracked(
      { key: "conn:logs", scope: "connection", lang: uiLang },
      async () => {
        const res = await api<{ logs: string }>("/api/v1/logs");
        setLogsContent(res.logs?.trim() ? res.logs : "");
        setLogsOpen(true);
      },
    );

  const targetModelParam = selectedExampleModel || data.settings.model;
  const displayTok =
    revealed && tokenValue ? tokenValue : "<YOUR_LOCAL_TOKEN>";

  const bashExample = `curl -sS ${data.endpoint}/v1/chat/completions \\
  -H "Authorization: Bearer ${displayTok}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${targetModelParam}","messages":[{"role":"user","content":"Translate into Chinese: Hello world."}]}'`;

  const pwshExample = `$body = @{
  model = "${targetModelParam}"
  messages = @(@{ role = "user"; content = "Translate into Chinese: Hello world." })
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Post -Uri "${data.endpoint}/v1/chat/completions" \`
  -Headers @{ Authorization = "Bearer ${displayTok}" } \`
  -ContentType "application/json" -Body $body`;

  const packs = data.translation_store?.pack_list || [];
  const ext = data.extension;
  const grants = ext?.grants || [];
  const pending = (ext?.pending_pairings || []).filter((p) => p.status === "pending");
  const onlineCount = grants.filter((g) => g.connected_recent).length;
  const openExtensionDir = () =>
    void runTracked({ key: "conn:open-ext-dir", scope: "connection", lang: uiLang }, async () => {
      if (isDesktopMode) {
        await nativeCommand("open-extension-dir");
      } else {
        await api("/api/v1/extension/open-dir", {});
      }
    });

  return (
    <section class="panel mg-section">
      <input
        ref={packInputRef}
        type="file"
        accept=".jsonl,.gz"
        style={{ display: "none" }}
        onChange={(e) => void handlePackFileChosen(e)}
      />

      <PageHeader
        title={t(locale, "navConnection")}
        meta={
          <>
            <StatusDot tone={onlineCount ? "ok" : "off"}>
              {en ? `${onlineCount} of ${grants.length} clients online` : `${grants.length} 个客户端，${onlineCount} 个在线`}
            </StatusDot>
            <span class="ui-meta-sep" aria-hidden="true">·</span>
            <span class="ui-mono">{data.endpoint}</span>
          </>
        }
        description={
          en
            ? "Apps that translate through mistral, the local API, dictionaries and logs."
            : "通过 mistral 翻译的客户端、本机 API、词库和日志。"
        }
        actions={
          <Button
            size="sm"
            icon={<IconDownload size={14} />}
            busy={store.isBusy("conn:export")}
            onClick={handleExportDiagnostics}
          >
            {en ? "Export diagnostics" : "导出诊断包"}
          </Button>
        }
      />

      <FeedbackBanner scope="connection" lang={uiLang} />

      <div class="conn-group">
        <div class="conn-group-head">
          <h2 class="conn-group-title">{en ? "Clients & Extension" : "客户端与扩展"}</h2>
        </div>

      <Section
        title={en ? "Connected clients" : "已连接的客户端"}
        description={
          en
            ? "Each client gets its own token when you allow it. Revoking signs only that client out."
            : "每个客户端在你点「允许」后拿到自己的凭证；撤销只影响那一个客户端。"
        }
        flush
      >
        {pending.length ? (
          <div class="cl-group">
            <div class="cl-group-head">{en ? "Waiting for approval" : "等待审批"}</div>
            {pending.map((p, idx) => (
              <div key={p.request_id} class="cl-row">
                <span class="cl-name">
                  <strong>{p.client_label || clientTypeLabel(p.client_type, en)}</strong>
                  <span class="ui-muted ui-mono">
                    {en ? "Code" : "核对码"} {p.code}
                  </span>
                </span>
                <StatusDot tone="info">{pairingPendingStatus(p.reauthorize, en)}</StatusDot>
                <span class="cl-cell">{p.version ? `v${p.version}` : ""}</span>
                <Button
                  size="sm"
                  variant={idx === 0 ? "primary" : "secondary"}
                  onClick={() => window.dispatchEvent(new CustomEvent("mistral:review-pairing", { detail: p.request_id }))}
                >
                  {en ? "Review" : "审批"}
                </Button>
              </div>
            ))}
          </div>
        ) : null}
        {CLIENT_GROUPS.map((type) => {
          const items = grants.filter((g) => (g.client_type || "browser_extension") === type);
          const guideText = type === "t3_powertools" ? getT3PowerToolsGuide(grants, en) : null;
          if (!items.length && !guideText) return null;
          return (
            <div key={type} class="cl-group">
              <div class="cl-group-head">
                <ClientIcon type={type} size={14} />
                <span>{clientTypeLabel(type, en)}</span>
                {items.length ? <span class="ui-num">{items.length}</span> : null}
              </div>
              {guideText ? <div class="cl-hint ui-muted">{guideText}</div> : null}
              {items.map((g) => {
                const name = g.label || clientTypeLabel(type, en);
                const id = g.client_id || g.extension_id || "";
                const version = g.reported_version || g.version;
                const outdated = type === "browser_extension" && version && ext?.bundle_version && version !== ext.bundle_version;
                return (
                  <div key={g.id} class="cl-row">
                    <span class="cl-name">
                      <strong title={name}>{name}</strong>
                      <span class="ui-muted ui-mono ui-truncate" title={id}>
                        {id ? `${id.slice(0, 16)}${id.length > 16 ? "…" : ""}` : ""}
                      </span>
                    </span>
                    <StatusDot tone={g.connected_recent ? "ok" : "off"}>
                      {g.connected_recent ? (en ? "Online" : "在线") : en ? "Offline" : "离线"}
                    </StatusDot>
                    <span class="cl-cell" title={outdated ? (en ? `Bundled: v${ext!.bundle_version}. Open your browser's Extensions page and click Reload.` : `随附版本 v${ext!.bundle_version}，请在浏览器扩展管理页点「刷新」生效`) : undefined}>
                      {version ? `v${version}` : en ? "Unknown" : "未知"}
                      {outdated ? (
                        <span style={{ color: "var(--color-warning)" }}>
                          {en ? " · update (click Reload in Extensions)" : " · 待更新（在扩展管理页点刷新）"}
                        </span>
                      ) : null}
                      <br />
                      {g.connected_recent
                        ? en
                          ? "Active now"
                          : "正在使用"
                        : g.last_seen_at
                          ? relativeTime(g.last_seen_at, en)
                          : en
                            ? "Never seen"
                            : "从未上线"}
                    </span>
                    <IconButton
                      label={en ? `Revoke ${name}` : `撤销${name}的授权`}
                      icon={<IconTrash size={15} />}
                      tone="danger"
                      onClick={async () => {
                        const ok = await confirmAction({
                          title: en ? `Revoke ${name}?` : `撤销「${name}」的授权？`,
                          message: en
                            ? "It stops translating through mistral right away and has to pair again to come back."
                            : "它会立刻停止通过 mistral 翻译，之后要重新配对才能再用。",
                          danger: true,
                          confirmLabel: en ? "Revoke" : "撤销",
                          lang: uiLang,
                        });
                        if (!ok) return;
                        await runTracked({ key: `conn:revoke:${g.id}`, scope: "connection", lang: uiLang }, async () => {
                          await api("/api/v1/extension/pair/revoke", { id: g.id });
                          await onRefresh();
                        });
                      }}
                    />
                  </div>
                );
              })}
            </div>
          );
        })}
        {!grants.length && !pending.length ? (
          <EmptyState
            icon={<IconPlug size={20} />}
            title={en ? "No clients yet" : "还没有客户端连接"}
            action={
              <Button size="sm" variant="primary" icon={<IconExternalLink size={14} />} onClick={openExtensionDir}>
                {en ? "Open extension folder" : "打开扩展目录"}
              </Button>
            }
          >
            {en
              ? "Click Pair in the browser extension, then allow it here. T3 PowerTools asks automatically while it is running."
              : "在浏览器扩展里点「配对」，再回到这里允许；T3 PowerTools 开着时会自动发起。"}
          </EmptyState>
        ) : null}
      </Section>

      <Section
        title={en ? "Install the browser extension" : "安装浏览器扩展"}
        description={
          en
            ? "Once: in Chrome, Edge or ego, turn on Developer mode, choose Load unpacked and pick this folder. After mistral updates, click Reload on the Extensions page to apply the new extension version."
            : "只需一次：在 Chrome、Edge 或 ego 的扩展页打开开发者模式，选「加载已解压的扩展程序」并选中这个目录。mistral 更新后，在扩展管理页点「刷新」即可应用新版本。"
        }
        actions={
          grants.length || pending.length ? (
            <Button size="sm" icon={<IconExternalLink size={14} />} onClick={openExtensionDir}>
              {en ? "Open folder" : "打开目录"}
            </Button>
          ) : null
        }
      >
        <CopyField
          label={en ? `Extension folder · bundled v${ext?.bundle_version || "?"}` : `扩展目录 · 随附 v${ext?.bundle_version || "?"}`}
          value={ext?.directory || ""}
          lang={uiLang}
        />
      </Section>
      </div>

      <div class="conn-group">
        <div class="conn-group-head">
          <h2 class="conn-group-title">{en ? "Dictionaries & Revisions" : "词库与修订"}</h2>
        </div>

      {/* 2. Dictionary Packs (qingyi-pack-v1) */}
      <SettingGroup
        title={
          en
            ? `Dictionary Packs (${packs.length})`
            : `离线词库包管理（${packs.length}）`
        }
        actions={
          <Button
            size="sm"
            variant="secondary"
            icon={<IconUpload size={13} />}
            busy={store.isBusy("conn:import-pack")}
            onClick={handleImportPackDesktopOrFile}
          >
            {en ? "Import Pack (.jsonl / .gz)" : "导入词库包 (.jsonl / .gz)"}
          </Button>
        }
      >
        <DataList
          items={packs}
          getKey={(p) => p.id}
          lang={uiLang}
          emptyMessage={
            en
              ? "No qingyi-pack-v1 dictionary packs imported yet."
              : "尚未导入词库包。词库与修订命中时零延迟返回，不唤醒本地模型。"
          }
          renderItem={(p) => (
            <SettingRow
              title={`${p.id} · v${p.active}`}
              description={`${p.source_lang} → ${p.target_lang} · ${p.domain} · ${p.entries} ${en ? "entries" : "条"} (${formatBytes(p.raw_bytes, uiLang)})${p.staging ? ` · staging v${p.staging}` : ""}`}
            >
              <div class="actions" style={{ margin: 0 }}>
                <Badge tone={p.enabled ? "success" : "neutral"}>
                  {p.enabled ? (en ? "Enabled" : "已启用") : en ? "Disabled" : "已停用"}
                </Badge>
                <Switch
                  checked={p.enabled}
                  disabled={store.isBusy(`conn:pack-cfg:${p.id}`)}
                  onChange={(next) =>
                    void runTracked(
                      { key: `conn:pack-cfg:${p.id}`, scope: "connection", lang: uiLang },
                      async () => {
                        await api("/api/v1/packs/configure", {
                          id: p.id,
                          enabled: next,
                        });
                        await onRefresh();
                      },
                    )
                  }
                />
                {p.previous ? (
                  <Button
                    size="sm"
                    busy={store.isBusy(`conn:pack-rb:${p.id}`)}
                    onClick={() =>
                      void runTracked(
                        { key: `conn:pack-rb:${p.id}`, scope: "connection", lang: uiLang },
                        async () => {
                          await api("/api/v1/packs/rollback", { id: p.id });
                          await onRefresh();
                        },
                      )
                    }
                  >
                    {en ? `Rollback v${p.previous}` : `切回 v${p.previous}`}
                  </Button>
                ) : null}
                {p.staging ? (
                  <Button
                    size="sm"
                    busy={store.isBusy(`conn:pack-abort:${p.id}`)}
                    onClick={() =>
                      void runTracked(
                        { key: `conn:pack-abort:${p.id}`, scope: "connection", lang: uiLang },
                        async () => {
                          await api("/api/v1/packs/abort", { id: p.id });
                          await onRefresh();
                        },
                      )
                    }
                  >
                    {en ? "Abort Staging" : "中止暂存"}
                  </Button>
                ) : null}
                <IconButton
                  label={en ? `Delete pack ${p.id}` : `删除词库包 ${p.id}`}
                  icon={<IconTrash size={14} />}
                  tone="danger"
                  busy={store.isBusy(`conn:pack-del:${p.id}`)}
                  onClick={async () => {
                    const ok = await confirmAction({
                      message: en
                        ? `Delete dictionary pack "${p.id}"?`
                        : `确定删除词库包「${p.id}」吗？`,
                      danger: true,
                      lang: uiLang,
                    });
                    if (!ok) return;
                    await runTracked(
                      { key: `conn:pack-del:${p.id}`, scope: "connection", lang: uiLang },
                      async () => {
                        await api("/api/v1/packs/delete", { id: p.id });
                        await onRefresh();
                      },
                    );
                  }}
                />
              </div>
            </SettingRow>
          )}
        />
      </SettingGroup>

      {/* 3. User Revisions */}
      <SettingGroup
        title={
          en
            ? `User Revisions (${data.translation_store?.revisions ?? revisions.length})`
            : `用户人工修订（${data.translation_store?.revisions ?? revisions.length}）`
        }
        actions={
          revisions.length > 0 ? (
            <Button
              size="sm"
              variant="danger"
              busy={store.isBusy("conn:rev-clear")}
              onClick={async () => {
                const ok = await confirmAction({
                  message: en
                    ? "Delete all user revisions and history?"
                    : "确定清空全部人工修订记录吗？",
                  danger: true,
                  lang: uiLang,
                });
                if (!ok) return;
                await runTracked(
                  { key: "conn:rev-clear", scope: "connection", lang: uiLang },
                  async () => {
                    await api("/api/v1/revisions/delete", { clear: true });
                    await Promise.all([loadRevisions(), onRefresh()]);
                  },
                );
              }}
            >
              {en ? "Clear All" : "清空全部"}
            </Button>
          ) : null
        }
        padded
      >
        <div class="grid-2" style={{ marginBottom: "11px" }}>
          <TextInput
            label={en ? "Source text" : "原文"}
            value={revSource}
            error={revError.source}
            onValueInput={(v) => {
              setRevSource(v);
              if (revError.source && v.trim()) {
                setRevError((prev) => ({ ...prev, source: undefined }));
              }
            }}
          />
          <TextInput
            label={en ? "Preferred translation" : "固定译文"}
            value={revTranslation}
            error={revError.translation}
            onValueInput={(v) => {
              setRevTranslation(v);
              if (revError.translation && v.trim()) {
                setRevError((prev) => ({ ...prev, translation: undefined }));
              }
            }}
          />
        </div>
        <div class="conn-rev-bar">
          <div class="conn-rev-domain">
            <TextInput
              label={en ? "Site scope (* for all websites)" : "适用网站（* 表示所有网站）"}
              value={revDomain}
              onValueInput={(v) => setRevDomain(v)}
              placeholder="* / https://example.com"
            />
          </div>
          <Button
            variant="primary"
            icon={<IconPlus size={13} />}
            busy={store.isBusy("conn:save-rev")}
            onClick={() => void handleSaveRevision()}
          >
            {en ? "Save Revision" : "添加修订"}
          </Button>
        </div>

        <DataList
          items={revisions.slice(0, 50)}
          getKey={(r) => r.key}
          lang={uiLang}
          emptyMessage={
            en
              ? "No user revisions saved yet."
              : "暂无人工修订。网页右键「修正此译文」保存的修订也会同步显示在这里。"
          }
          renderItem={(r) => (
            <SettingRow
              title={`${r.source} → ${r.translation}`}
              description={`${r.domain} · v${r.revision}`}
            >
              <IconButton
                label={en ? `Delete revision for ${r.source}` : `删除修订「${r.source}」`}
                icon={<IconTrash size={14} />}
                tone="danger"
                busy={store.isBusy(`conn:rev-del:${r.key}`)}
                onClick={async () => {
                  const ok = await confirmAction({
                    title: en ? "Delete this revision?" : "删除这条人工修订？",
                    message: en
                      ? `Remove "${r.source} → ${r.translation}" (${r.domain})?`
                      : `确定删除「${r.source} → ${r.translation}」（${r.domain}）吗？`,
                    danger: true,
                    confirmLabel: en ? "Delete" : "删除",
                    lang: uiLang,
                  });
                  if (!ok) return;
                  await runTracked(
                    { key: `conn:rev-del:${r.key}`, scope: "connection", lang: uiLang },
                    async () => {
                      await api("/api/v1/revisions/delete", { key: r.key });
                      await Promise.all([loadRevisions(), onRefresh()]);
                    },
                  );
                }}
              />
            </SettingRow>
          )}
        />
      </SettingGroup>
      </div>

      <div class="conn-group">
        <div class="conn-group-head">
          <h2 class="conn-group-title">{en ? "API & Logs" : "API 与日志"}</h2>
        </div>

      {/* 4. OpenAI v1 Endpoints & CLI */}
      <SettingGroup
        title={en ? "OpenAI API & Access Token" : "OpenAI 兼容接口与访问凭证"}
        padded
      >
        <div class="grid-2">
          <CopyField
            label={en ? "Manager Loopback Root" : "本地管理器根地址"}
            value={data.endpoint}
            lang={uiLang}
          />
          <CopyField
            label={en ? "OpenAI Chat Completions URL" : "OpenAI 兼容推理地址"}
            value={`${data.endpoint}/v1/chat/completions`}
            lang={uiLang}
          />
        </div>

        <div style={{ marginTop: "11px" }}>
          <CopyField
            label={en ? "Bearer Access Token" : "本机 API Token"}
            value={revealed ? tokenValue : "••••••••••••••••••••••••••••••••"}
            masked={!revealed}
            copyValue={revealed && tokenValue ? tokenValue : undefined}
            resolveCopy={ensureToken}
            lang={uiLang}
          />
          <div class="actions" style={{ marginBottom: 0 }}>
            <Button
              size="sm"
              icon={revealed ? <IconEyeOff size={13} /> : <IconEye size={13} />}
              busy={store.isBusy("conn:reveal")}
              onClick={handleToggleReveal}
            >
              {revealed
                ? en
                  ? "Hide"
                  : "隐藏"
                : en
                  ? "Reveal"
                  : "显示"}
            </Button>
            <Button
              size="sm"
              variant="danger"
              icon={<IconRefresh size={13} />}
              busy={store.isBusy("conn:rotate")}
              onClick={() => void handleRotateToken()}
            >
              {en ? "Rotate" : "重新生成"}
            </Button>
          </div>
        </div>

        <Disclosure
          summary={en ? "CLI Examples (curl / PowerShell)" : "命令行调用示例（curl / PowerShell）"}
        >
          <Select
            label={en ? "Target Deployment / Model" : "目标部署或模型"}
            value={selectedExampleModel}
            options={data.deployments.map((d) => ({
              value: d.default ? d.model : d.id,
              label: d.default
                ? `${d.model} (${en ? "Default" : "默认"})`
                : `${d.id} → ${d.model}`,
            }))}
            onValueChange={(v) => setSelectedExampleModel(v)}
          />
          <div class="grid-2" style={{ marginTop: "11px" }}>
            <div>
              <div class="split-head" style={{ marginBottom: "5px" }}>
                <strong style={{ fontSize: "var(--font-xs)" }}>Bash / curl</strong>
                <CopyButton text={bashExample} size="sm" variant="ghost" lang={uiLang} />
              </div>
              <pre style={{ overflowX: "auto", margin: 0 }}>{bashExample}</pre>
            </div>
            <div>
              <div class="split-head" style={{ marginBottom: "5px" }}>
                <strong style={{ fontSize: "var(--font-xs)" }}>PowerShell</strong>
                <CopyButton text={pwshExample} size="sm" variant="ghost" lang={uiLang} />
              </div>
              <pre style={{ overflowX: "auto", margin: 0 }}>{pwshExample}</pre>
            </div>
          </div>
        </Disclosure>
      </SettingGroup>

      <SettingGroup
        title={en ? "Manager Logs (Redacted)" : "管理器运行日志（已脱敏）"}
        actions={
          <Button
            size="sm"
            icon={<IconRefresh size={13} />}
            busy={store.isBusy("conn:logs")}
            onClick={handleRefreshLogs}
          >
            {en ? "Load Recent Logs" : "读取最近日志"}
          </Button>
        }
        padded
      >
        <Disclosure
          open={logsOpen}
          onToggleOpen={(next) => {
            setLogsOpen(next);
            if (next && logsContent === null && !store.isBusy("conn:logs")) {
              void handleRefreshLogs();
            }
          }}
          summary={
            en ? "manager.log tail (64 KiB)" : "查看 manager.log 尾部内容（64 KiB）"
          }
        >
          {logsContent === null ? (
            <div class="muted">
              {store.isBusy("conn:logs")
                ? en
                  ? "Loading logs…"
                  : "正在加载日志…"
                : en
                  ? "Expand to load recent logs."
                  : "展开或点击「读取最近日志」加载记录。"}
            </div>
          ) : logsContent === "" ? (
            <div class="muted">
              {en ? "No log entries recorded yet." : "暂无日志记录。"}
            </div>
          ) : (
            <pre style={{ maxHeight: "281px", overflow: "auto", margin: 0 }}>
              {logsContent}
            </pre>
          )}
        </Disclosure>
      </SettingGroup>
      </div>
    </section>
  );
}
