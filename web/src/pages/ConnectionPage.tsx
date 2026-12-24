import { useEffect, useRef, useState } from "preact/hooks";
import {
  Badge,
  Button,
  CopyButton,
  CopyField,
  DataList,
  Disclosure,
  FeedbackBanner,
  IconCopy,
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
  onRefresh,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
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

  const loadRevisions = async () => {
    try {
      const res = await api<{ revisions: RevisionItem[] }>(
        "/api/v1/revisions?limit=100",
      );
      setRevisions(res.revisions || []);
    } catch {
      // non-fatal
    }
  };

  useEffect(() => {
    void loadRevisions();
  }, []);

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

  const handleSaveRevision = () =>
    runTracked(
      { key: "conn:save-rev", scope: "connection", lang: uiLang },
      async () => {
        if (!revSource.trim() || !revTranslation.trim()) return;
        await api("/api/v1/revisions", {
          source: revSource.trim(),
          translation: revTranslation.trim(),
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

  return (
    <section class="panel mg-section">
      <input
        ref={packInputRef}
        type="file"
        accept=".jsonl,.gz"
        style={{ display: "none" }}
        onChange={(e) => void handlePackFileChosen(e)}
      />

      <div class="mg-page-head">
        <div class="mg-page-title-group">
          <h1 class="mg-page-title">{t(locale, "navConnection")}</h1>
          <Badge tone={ext?.paired ? "success" : "neutral"}>
            {ext?.paired
              ? en
                ? "Qingyi Paired"
                : "轻译已配对"
              : en
                ? "OpenAI v1"
                : "本机服务"}
          </Badge>
          <span class="hint">{data.endpoint}</span>
        </div>
        <div class="actions" style={{ margin: 0 }}>
          <Button
            size="sm"
            icon={<IconDownload size={13} />}
            busy={store.isBusy("conn:export")}
            onClick={handleExportDiagnostics}
          >
            {en ? "Export Diagnostics" : "导出脱敏诊断包"}
          </Button>
        </div>
      </div>

      <FeedbackBanner scope="connection" lang={uiLang} />

      {/* 1. Bundled Qingyi Browser Extension Setup & Pairing */}
      <SettingGroup
        title={
          en
            ? "Qingyi Browser Extension Setup & Pairing"
            : "轻译浏览器扩展加载与配对"
        }
        actions={
          !data.plugin_mode ? (
            <Button
              size="sm"
              variant="primary"
              icon={<IconExternalLink size={13} />}
              onClick={() =>
                void runTracked(
                  { key: "conn:open-ext-dir", scope: "connection", lang: uiLang },
                  async () => {
                    if (isDesktopMode) {
                      await nativeCommand("open-extension-dir");
                    } else {
                      await api("/api/v1/extension/open-dir", {});
                    }
                  },
                )
              }
            >
              {en ? "Open Extension Folder" : "打开扩展目录"}
            </Button>
          ) : undefined
        }
        padded
      >
        <CopyField
          label={
            en
              ? "Step 1 · Load this unpacked directory once in Chrome / Edge / ego (Developer Mode)"
              : "第一步 · 在 Chrome / Edge / ego 扩展页开启开发者模式，「加载已解压的扩展程序」选中以下目录（仅需一次，后续自动热更新）"
          }
          value={ext?.directory || ""}
          lang={uiLang}
        />

        {(ext?.pending_pairings?.length || 0) > 0
          ? ext!.pending_pairings.map((p) => (
              <SettingRow
                key={p.request_id}
                title={
                  en
                    ? `Pending Pairing Request · Code ${p.code}`
                    : `待批准配对请求 · 核对码 ${p.code}`
                }
                description={`${p.extension_id}${p.version ? ` · v${p.version}` : ""}`}
              >
                <div class="actions" style={{ margin: 0 }}>
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() =>
                      void api("/api/v1/extension/pair/approve", {
                        request_id: p.request_id,
                      }).then(() => onRefresh())
                    }
                  >
                    {en ? "Allow" : "允许连接"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void api("/api/v1/extension/pair/reject", {
                        request_id: p.request_id,
                      }).then(() => onRefresh())
                    }
                  >
                    {en ? "Decline" : "拒绝"}
                  </Button>
                </div>
              </SettingRow>
            ))
          : null}

        {(ext?.grants?.length || 0) > 0 ? (
          <DataList
            items={ext!.grants}
            getKey={(g) => g.id}
            emptyMessage=""
            renderItem={(g) => (
              <SettingRow
                title={g.label || g.extension_id}
                description={`ID: ${g.extension_id}`}
              >
                <div class="actions" style={{ margin: 0 }}>
                  <Badge tone="success">
                    {en ? "Authorized" : "已授权专用凭证"}
                  </Badge>
                  <Button
                    size="sm"
                    variant="danger"
                    icon={<IconTrash size={12} />}
                    onClick={async () => {
                      const ok = await confirmAction({
                        message: en
                          ? "Revoke this extension pairing token?"
                          : "确定撤销该浏览器扩展的配对凭证吗？",
                        danger: true,
                        lang: uiLang,
                      });
                      if (!ok) return;
                      await api("/api/v1/extension/pair/revoke", { id: g.id });
                      await onRefresh();
                    }}
                  >
                    {en ? "Revoke" : "撤销"}
                  </Button>
                </div>
              </SettingRow>
            )}
          />
        ) : null}
      </SettingGroup>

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
            variant="primary"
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
                  onChange={(next) =>
                    void api("/api/v1/packs/configure", {
                      id: p.id,
                      enabled: next,
                    }).then(() => onRefresh())
                  }
                />
                {p.previous ? (
                  <Button
                    size="sm"
                    onClick={() =>
                      void api("/api/v1/packs/rollback", { id: p.id }).then(() =>
                        onRefresh(),
                      )
                    }
                  >
                    {en ? `Rollback v${p.previous}` : `切回 v${p.previous}`}
                  </Button>
                ) : null}
                {p.staging ? (
                  <Button
                    size="sm"
                    onClick={() =>
                      void api("/api/v1/packs/abort", { id: p.id }).then(() =>
                        onRefresh(),
                      )
                    }
                  >
                    {en ? "Abort Staging" : "中止暂存"}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="danger"
                  icon={<IconTrash size={12} />}
                  onClick={async () => {
                    const ok = await confirmAction({
                      message: en
                        ? `Delete dictionary pack "${p.id}"?`
                        : `确定删除词库包「${p.id}」吗？`,
                      danger: true,
                      lang: uiLang,
                    });
                    if (!ok) return;
                    await api("/api/v1/packs/delete", { id: p.id });
                    await onRefresh();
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
              onClick={async () => {
                const ok = await confirmAction({
                  message: en
                    ? "Delete all user revisions and history?"
                    : "确定清空全部人工修订记录吗？",
                  danger: true,
                  lang: uiLang,
                });
                if (!ok) return;
                await api("/api/v1/revisions/delete", { clear: true });
                await Promise.all([loadRevisions(), onRefresh()]);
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
            onValueInput={(v) => setRevSource(v)}
          />
          <TextInput
            label={en ? "Preferred translation" : "固定译文"}
            value={revTranslation}
            onValueInput={(v) => setRevTranslation(v)}
          />
        </div>
        <div class="actions">
          <div style={{ width: "221px" }}>
            <TextInput
              value={revDomain}
              onValueInput={(v) => setRevDomain(v)}
              placeholder="* / https://example.com"
            />
          </div>
          <Button
            size="sm"
            variant="primary"
            icon={<IconPlus size={13} />}
            busy={store.isBusy("conn:save-rev")}
            onClick={handleSaveRevision}
          >
            {en ? "Save Revision" : "添加修订"}
          </Button>
        </div>

        <DataList
          items={revisions.slice(0, 50)}
          getKey={(r) => r.key}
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
              <Button
                size="sm"
                variant="ghost"
                icon={<IconTrash size={12} />}
                onClick={async () => {
                  await api("/api/v1/revisions/delete", { key: r.key });
                  await Promise.all([loadRevisions(), onRefresh()]);
                }}
              />
            </SettingRow>
          )}
        />
      </SettingGroup>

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
            copyValue={tokenValue || undefined}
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
              icon={<IconCopy size={13} />}
              onClick={async () => {
                const tok = await ensureToken();
                await navigator.clipboard.writeText(tok);
                toast(en ? "Token copied." : "已复制访问 Token。", "success");
              }}
            >
              {en ? "Copy" : "复制"}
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
          onToggleOpen={(next) => setLogsOpen(next)}
          summary={
            en ? "manager.log tail (64 KiB)" : "查看 manager.log 尾部内容（64 KiB）"
          }
        >
          {logsContent === null ? (
            <div class="muted">
              {en
                ? "Click 'Load Recent Logs' above to view."
                : "点击右上角「读取最近日志」加载记录。"}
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
    </section>
  );
}
