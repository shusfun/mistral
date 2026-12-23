import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  Button,
  IconPlus,
  IconRefresh,
  IconTrash,
  StateBlock,
  Switch,
  confirmAction,
  resolveError,
  toast,
} from "@shared/design-system";
import { ChannelEditor, type TestOutcome } from "../components/ChannelEditor";
import { formatRuntimeState, type ManagerLocale } from "../i18n";
import { countdown, effectiveProtocol, llmApi, protocolLabel, relativeTime } from "../llm-api";
import { LOCAL_ROUTE_ID, type ChannelView, type ChannelsResponse, type RouteHealth } from "../llm-types";
import type { RouteId, StatusResponse } from "../types";
import { IconArrowDown, IconArrowUp, IconEdit, IconFlask, IconGrip, IconRoute } from "../ui/icons";
import { Menu } from "../ui/overlays";
import { EmptyState, IconButton, PageHeader, Section, Skeleton, StatusDot, Tag, type Tone } from "../ui/primitives";

interface RouteRow {
  id: string;
  inRoute: boolean;
  channel?: ChannelView;
}

interface LastTest {
  ok: boolean;
  /** 毫秒时间戳；后端没记测试时间时为 NaN。 */
  at: number;
  latency?: number;
  error?: string;
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function ChannelsPage({
  data,
  locale,
  onNavigate,
}: {
  data: StatusResponse;
  locale: ManagerLocale;
  onNavigate: (route: RouteId) => void;
}) {
  const en = locale === "en-US";
  const lang = en ? "en" : "zh-CN";
  const [state, setState] = useState<ChannelsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ channel?: ChannelView } | null>(null);
  const [tests, setTests] = useState<Record<string, TestOutcome>>({});
  const [testingId, setTestingId] = useState<string | null>(null);
  const [fetchingId, setFetchingId] = useState<string | null>(null);
  const [rowNotes, setRowNotes] = useState<Record<string, { tone: "ok" | "error"; text: string }>>({});
  const [dragId, setDragId] = useState<string | null>(null);
  const [armedId, setArmedId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const listRef = useRef<HTMLOListElement>(null);

  const load = async () => {
    try {
      setState(await llmApi.listChannels());
      setLoadError(null);
    } catch (err) {
      setLoadError(resolveError(err, lang).message);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  // 服务端推送渠道或路由变化时重新拉取（状态流里只带签名用到的字段）。
  const pushSignature = JSON.stringify([data.route_order, data.channels?.map((c) => [c.id, c.enabled, c.model, c.has_key, c.label])]);
  const firstPush = useRef(true);
  useEffect(() => {
    if (firstPush.current) {
      firstPush.current = false;
      return;
    }
    void load();
  }, [pushSignature]);

  const health: Record<string, RouteHealth> = { ...(state?.health || {}), ...(data.route_health || {}) };
  const anyCooldown = Object.values(health).some((h) => h.state === "cooldown");
  const now = useNow(anyCooldown);

  const rows = useMemo<RouteRow[]>(() => {
    if (!state) return [];
    const byId = new Map(state.channels.map((c) => [c.id, c]));
    const out: RouteRow[] = state.route_order
      .filter((id) => id === LOCAL_ROUTE_ID || byId.has(id))
      .map((id) => ({ id, inRoute: true, channel: byId.get(id) }));
    const seen = new Set(out.map((r) => r.id));
    for (const c of state.channels) if (!seen.has(c.id)) out.push({ id: c.id, inRoute: false, channel: c });
    if (!seen.has(LOCAL_ROUTE_ID)) out.push({ id: LOCAL_ROUTE_ID, inRoute: false });
    return out;
  }, [state]);

  const commitOrder = async (next: string[], fastlane?: boolean) => {
    if (!state) return;
    const previous = state;
    setState({ ...state, route_order: next, cold_start_fastlane: fastlane ?? state.cold_start_fastlane });
    try {
      await llmApi.setOrder(next, fastlane);
    } catch (err) {
      setState(previous);
      toast(`${en ? "Could not save the order" : "顺序没有保存"}：${resolveError(err, lang).message}`, "error");
    }
  };

  const orderIds = () => rows.filter((r) => r.inRoute).map((r) => r.id);

  const move = (id: string, delta: number) => {
    const ids = orderIds();
    const i = ids.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    void commitOrder(ids).then(() => {
      // 保持焦点在同一行的同一个按钮上，方便连续调整。
      requestAnimationFrame(() =>
        listRef.current
          ?.querySelector<HTMLButtonElement>(`[data-row="${id}"] [data-move="${delta < 0 ? "up" : "down"}"]:not(:disabled)`)
          ?.focus(),
      );
    });
  };

  const dropOn = (targetId: string, pos: "before" | "after") => {
    if (!dragId || dragId === targetId) return;
    const ids = orderIds().filter((x) => x !== dragId);
    let at = ids.indexOf(targetId);
    if (at < 0) return;
    if (pos === "after") at += 1;
    ids.splice(at, 0, dragId);
    void commitOrder(ids);
  };

  const toggleRoute = async (row: RouteRow, on: boolean) => {
    if (row.id === LOCAL_ROUTE_ID) {
      const ids = orderIds();
      await commitOrder(on ? [LOCAL_ROUTE_ID, ...ids.filter((x) => x !== LOCAL_ROUTE_ID)] : ids.filter((x) => x !== LOCAL_ROUTE_ID));
      return;
    }
    const ch = row.channel!;
    setState((s) => s && { ...s, channels: s.channels.map((c) => (c.id === ch.id ? { ...c, enabled: on } : c)) });
    try {
      await llmApi.saveChannel({
        id: ch.id,
        label: ch.label,
        kind: ch.kind,
        protocol: ch.protocol || "auto",
        base_url: ch.base_url,
        model: ch.model || "",
        enabled: on,
        params: ch.params,
      });
      if (!row.inRoute && on) await commitOrder([...orderIds(), ch.id]);
      await load();
    } catch (err) {
      await load();
      toast(`${ch.label}：${resolveError(err, lang).message}`, "error");
    }
  };

  const runTest = async (ch: ChannelView) => {
    setTestingId(ch.id);
    const started = Date.now();
    try {
      const res = await llmApi.testChannel(ch.id, ch.model || undefined);
      setTests((t) => ({ ...t, [ch.id]: { ...res, at: Date.now(), model: ch.model } }));
      setRowNotes((n) => ({
        ...n,
        [ch.id]: res.ok
          ? { tone: "ok", text: `${en ? "Works" : "可用"}${res.sample ? ` ·「${res.sample}」` : ""}` }
          : { tone: "error", text: resolveError(res.error || "operation_failed", lang).message },
      }));
      await load();
    } catch (err) {
      setTests((t) => ({ ...t, [ch.id]: { ok: false, latency_ms: Date.now() - started, at: Date.now(), error: String(err) } }));
      setRowNotes((n) => ({ ...n, [ch.id]: { tone: "error", text: resolveError(err, lang).message } }));
    } finally {
      setTestingId(null);
    }
  };

  const fetchModels = async (ch: ChannelView) => {
    setFetchingId(ch.id);
    try {
      const res = await llmApi.fetchModels(ch.id);
      const n = res.channel.models?.items.length || 0;
      setRowNotes((x) => ({ ...x, [ch.id]: { tone: "ok", text: en ? `${n} models fetched` : `拉取到 ${n} 个模型` } }));
      await load();
    } catch (err) {
      setRowNotes((x) => ({ ...x, [ch.id]: { tone: "error", text: resolveError(err, lang).message } }));
    } finally {
      setFetchingId(null);
    }
  };

  const remove = async (ch: ChannelView) => {
    const ok = await confirmAction({
      title: en ? `Delete ${ch.label}?` : `删除「${ch.label}」？`,
      message: en
        ? "The channel and its saved key are removed. Cached translations from it stay until the cache is cleared."
        : "渠道和保存的 Key 会一起删除。它留下的缓存译文会保留，直到你清理缓存。",
      danger: true,
      confirmLabel: en ? "Delete" : "删除",
      lang,
    });
    if (!ok) return;
    try {
      await llmApi.deleteChannel(ch.id);
      await load();
      toast(en ? `${ch.label} deleted.` : `已删除「${ch.label}」。`, "success");
    } catch (err) {
      toast(resolveError(err, lang).message, "error");
    }
  };

  const localStatus = (): { tone: Tone; text: string; sub: string } => {
    const st = data.status;
    const hasModel = Boolean(data.settings.model);
    if (!hasModel || !data.settings.engine) {
      return { tone: "off", text: en ? "Not deployed" : "未部署", sub: en ? "Skipped until a model is installed" : "装好模型前会跳过" };
    }
    const label = formatRuntimeState(locale, st.state);
    switch (st.state) {
      case "running":
        return { tone: "ok", text: label, sub: data.settings.model };
      case "starting":
      case "loading":
        return { tone: "busy", text: label, sub: data.settings.model };
      case "failed":
      case "cooldown":
        return { tone: "error", text: label, sub: st.error || data.settings.model };
      default:
        return {
          tone: data.settings.auto_start ? "ok" : "off",
          text: data.settings.auto_start ? (en ? "Starts on demand" : "按需启动") : label,
          sub: data.settings.model,
        };
    }
  };

  const channelStatus = (row: RouteRow): { tone: Tone; text: string } => {
    const ch = row.channel!;
    if (!ch.enabled || !row.inRoute) return { tone: "off", text: en ? "Disabled" : "已停用" };
    if (!ch.has_key) return { tone: "warn", text: en ? "No key" : "缺少 Key" };
    const h = health[ch.id];
    if (h?.state === "cooldown") return { tone: "warn", text: `${en ? "Cooling down" : "冷却中"} ${countdown(h.until, now)}` };
    if (h?.state === "failed") return { tone: "error", text: en ? "Failed" : "失败" };
    return { tone: "ok", text: en ? "Ready" : "正常" };
  };

  const channelCount = state?.channels.length || 0;
  const localFirst = rows[0]?.id === LOCAL_ROUTE_ID && rows[0]?.inRoute;

  // 右侧「最近测试」：取当前模型最近一次测试。来源有两个，取较新的那个：
  // 后端 models.items 里该模型的记录（可能没有延迟），以及本次打开页面后跑过的测试。
  const lastTestOf = (ch: ChannelView, session?: TestOutcome): LastTest | null => {
    const item = ch.model ? ch.models?.items.find((m) => m.id === ch.model) : undefined;
    const fromItem: LastTest | null =
      item && item.status !== "untested"
        ? {
            ok: item.status === "ok",
            at: item.tested_at ? Date.parse(item.tested_at) : NaN,
            latency: item.latency_ms,
            error: item.error,
          }
        : null;
    const fromSession: LastTest | null =
      session && (session.model ?? "") === (ch.model ?? "")
        ? { ok: session.ok, at: session.at, latency: session.latency_ms, error: session.error }
        : null;
    if (!fromItem) return fromSession;
    if (!fromSession) return fromItem;
    return !(fromItem.at > fromSession.at) ? fromSession : fromItem;
  };

  const renderLastTest = (t: LastTest | null) => {
    if (!t) return <span class="rt-latency">{en ? "Not tested" : "未测试"}</span>;
    const when = Number.isFinite(t.at) ? relativeTime(new Date(t.at).toISOString(), en) : "";
    const latency = t.ok && typeof t.latency === "number" && t.latency > 0 ? `${Math.round(t.latency)} ms` : "";
    const title = [
      t.ok ? (en ? "Last test passed" : "最近一次测试通过") : en ? "Last test failed" : "最近一次测试失败",
      Number.isFinite(t.at) ? new Date(t.at).toLocaleString(en ? "en-US" : "zh-CN") : "",
      !t.ok && t.error ? resolveError(t.error, lang).message : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <span class="rt-latency" title={title}>
        {t.ok ? (
          latency ? (
            <>
              <strong>{latency}</strong>
              {when ? ` · ${when}` : ""}
            </>
          ) : (
            when || (en ? "Passed" : "通过")
          )
        ) : (
          <span class="rt-latency-fail">
            {en ? "Failed" : "失败"}
            {when ? ` · ${when}` : ""}
          </span>
        )}
      </span>
    );
  };

  const renderRow = (row: RouteRow, index: number, routeLen: number) => {
    const isLocal = row.id === LOCAL_ROUTE_ID;
    const ch = row.channel;
    const local = isLocal ? localStatus() : undefined;
    const status = local ?? channelStatus(row);
    const proto = ch ? effectiveProtocol(ch) : undefined;
    const test = tests[row.id];
    const note = rowNotes[row.id];
    const h = health[row.id];
    const name = isLocal ? (en ? "Local model" : "本地模型") : ch!.label || hostOf(ch!.base_url);
    const enabled = isLocal ? row.inRoute : Boolean(ch!.enabled && row.inRoute);
    const sub = local
      ? local.sub
      : note
        ? note.text
        : h?.state === "failed" && h.last_error
          ? h.last_error
          : h?.state === "cooldown" && h.last_error
            ? h.last_error
            : hostOf(ch!.base_url);
    const subTone = !isLocal && (note?.tone === "error" || (!note && h?.state === "failed")) ? "error" : note?.tone === "ok" ? "ok" : undefined;

    return (
      <li
        key={row.id}
        data-row={row.id}
        class="rt-row"
        data-disabled={enabled ? undefined : ""}
        data-dragging={dragId === row.id ? "" : undefined}
        data-drop={drop?.id === row.id ? drop.pos : undefined}
        draggable={row.inRoute && armedId === row.id}
        onDragStart={(e) => {
          setDragId(row.id);
          e.dataTransfer?.setData("text/plain", row.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        }}
        onDragEnd={() => {
          setDragId(null);
          setArmedId(null);
          setDrop(null);
        }}
        onDragOver={(e) => {
          if (!dragId || !row.inRoute || dragId === row.id) return;
          e.preventDefault();
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          const pos = e.clientY < r.top + r.height / 2 ? "before" : "after";
          if (drop?.id !== row.id || drop.pos !== pos) setDrop({ id: row.id, pos });
        }}
        onDragLeave={(e) => {
          if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDrop((d) => (d?.id === row.id ? null : d));
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (drop) dropOn(drop.id, drop.pos);
          setDrop(null);
        }}
      >
        <span
          class="rt-grip"
          aria-hidden="true"
          style={row.inRoute ? undefined : { visibility: "hidden" }}
          onPointerDown={() => setArmedId(row.id)}
          onPointerUp={() => setArmedId(null)}
          title={en ? "Drag to reorder" : "拖动调整顺序"}
        >
          <IconGrip size={16} />
        </span>
        <span class="rt-order" aria-label={row.inRoute ? (en ? `Position ${index + 1}` : `第 ${index + 1} 位`) : undefined}>
          {row.inRoute ? index + 1 : "–"}
        </span>
        <div class="rt-main">
          <div class="rt-title">
            <span class="rt-name">{name}</span>
            <span class="rt-tags">
              <Tag>{isLocal ? "local" : ch!.kind === "deepl" ? "DeepL" : "LLM"}</Tag>
              {proto?.protocol && proto.protocol !== "deepl" ? (
                <Tag tone={proto.detected ? "accent" : undefined} title={proto.detected ? (en ? "Auto-detected" : "自动探测") : undefined}>
                  {protocolLabel(proto.protocol)}
                </Tag>
              ) : ch?.kind === "llm" && ch.protocol === "auto" ? (
                <Tag>auto</Tag>
              ) : null}
            </span>
          </div>
          <StatusDot tone={status.tone}>{status.text}</StatusDot>
        </div>
        <div class="rt-model">
          <span class="rt-model-name" title={isLocal ? data.settings.model : ch!.model}>
            {isLocal ? data.settings.model || (en ? "No model" : "未选模型") : ch!.kind === "deepl" ? "DeepL API" : ch!.model}
          </span>
          <span
            class="rt-sub"
            title={sub}
            style={subTone === "error" ? { color: "var(--color-danger)" } : subTone === "ok" ? { color: "var(--color-success)" } : undefined}
          >
            {sub}
          </span>
        </div>
        {isLocal ? (
          <span class="rt-latency" />
        ) : testingId === row.id ? (
          <span class="rt-latency">{en ? "Testing…" : "测试中…"}</span>
        ) : (
          renderLastTest(lastTestOf(ch!, test))
        )}
        <span class="rt-switch">
          {row.inRoute ? (
            <span class="rt-move">
              <IconButton
                label={en ? `Move ${name} up` : `上移${name}`}
                icon={<IconArrowUp size={14} />}
                data-move="up"
                disabled={index === 0}
                onClick={() => move(row.id, -1)}
              />
              <IconButton
                label={en ? `Move ${name} down` : `下移${name}`}
                icon={<IconArrowDown size={14} />}
                data-move="down"
                disabled={index >= routeLen - 1}
                onClick={() => move(row.id, 1)}
              />
            </span>
          ) : null}
          <label class="ui-sr-only" for={`rt-switch-${row.id}`}>
            {en ? `Use ${name}` : `启用${name}`}
          </label>
          <Switch id={`rt-switch-${row.id}`} checked={enabled} onChange={(v) => void toggleRoute(row, v)} />
        </span>
        {isLocal ? (
          <IconButton
            label={en ? "Open deployments" : "打开部署"}
            icon={<IconEdit size={15} />}
            onClick={() => onNavigate("instances")}
          />
        ) : (
          <Menu
            label={en ? `More actions for ${name}` : `${name}的更多操作`}
            items={[
              { key: "edit", label: en ? "Edit" : "编辑", icon: <IconEdit size={14} />, onSelect: () => setEditing({ channel: ch }) },
              {
                key: "test",
                label: en ? "Test" : "测试",
                icon: <IconFlask size={14} />,
                disabled: testingId === row.id,
                onSelect: () => void runTest(ch!),
              },
              ...(ch!.kind === "llm"
                ? [
                    {
                      key: "models",
                      label: en ? "Fetch models" : "拉取模型",
                      icon: <IconRefresh size={14} />,
                      disabled: fetchingId === row.id,
                      onSelect: () => void fetchModels(ch!),
                    },
                  ]
                : []),
              { key: "delete", label: en ? "Delete" : "删除", icon: <IconTrash size={14} />, danger: true, onSelect: () => void remove(ch!) },
            ]}
          />
        )}
      </li>
    );
  };

  const routeLen = rows.filter((r) => r.inRoute).length;

  return (
    <section class="panel mg-section">
      <PageHeader
        title={en ? "Channels" : "渠道"}
        meta={state ? <span>{en ? `${routeLen} in route · ${channelCount} cloud` : `路由中 ${routeLen} 个 · 云端 ${channelCount} 个`}</span> : null}
        description={
          en
            ? "Each paragraph tries these in order. When one is unavailable, the next one takes over."
            : "每段译文按下面的顺序依次尝试，前一个不可用时自动换下一个。"
        }
        actions={
          <Button
            size="sm"
            variant={channelCount ? "primary" : "secondary"}
            icon={<IconPlus size={14} />}
            disabled={!state}
            onClick={() => setEditing({})}
          >
            {en ? "Add channel" : "添加渠道"}
          </Button>
        }
      />

      {loadError && !state ? (
        <StateBlock kind="failed" title={en ? "Could not load channels" : "渠道列表加载失败"} message={loadError} onRetry={() => void load()} lang={lang} />
      ) : (
        <Section
          title={en ? "Route order" : "路由顺序"}
          description={en ? "Drag rows or use the arrow buttons to reorder." : "拖动行，或用上移、下移按钮调整顺序。"}
          flush
        >
          {!state ? (
            <Skeleton rows={3} height={60} label={en ? "Loading channels" : "正在加载渠道"} />
          ) : (
            <>
              <ol class="rt-list" ref={listRef} aria-label={en ? "Route order" : "路由顺序"}>
                {rows.map((row, i) => renderRow(row, i, routeLen))}
              </ol>
              {!channelCount ? (
                <div style={{ borderTop: "1px solid var(--color-border)" }}>
                  <EmptyState
                    compact
                    icon={<IconRoute size={20} />}
                    title={en ? "No cloud channels yet" : "还没有云端渠道"}
                    action={
                      <Button size="sm" variant="primary" icon={<IconPlus size={14} />} onClick={() => setEditing({})}>
                        {en ? "Add channel" : "添加渠道"}
                      </Button>
                    }
                  >
                    {en
                      ? "Add a cloud model or DeepL as a fallback, so pages still translate while the local model is starting or busy."
                      : "加一个云端模型或 DeepL 作为后备，本地模型启动中或忙不过来时页面照样能翻译。"}
                  </EmptyState>
                </div>
              ) : null}
              <div class="rt-foot">
                <div class="rt-foot-text">
                  <label class="rt-foot-title" for="rt-fastlane">
                    {en ? "Cold-start fast lane" : "冷启动快通道"}
                  </label>
                  <div class="rt-foot-desc">
                    {localFirst
                      ? en
                        ? "While the local model is starting, paragraphs on screen go to the next available channel first, so you are not left waiting."
                        : "本地模型还在启动时，屏幕上看得到的段落先交给下一个可用渠道，不用干等。"
                      : en
                        ? "Only applies when the local model is first in the route."
                        : "只在本地模型排第一时生效。"}
                  </div>
                </div>
                <Switch
                  id="rt-fastlane"
                  checked={Boolean(state.cold_start_fastlane)}
                  disabled={!localFirst}
                  onChange={(v) => void commitOrder(orderIds(), v)}
                />
              </div>
            </>
          )}
        </Section>
      )}

      {state ? (
        <div class="rt-legend" aria-hidden="true">
          <StatusDot tone="ok">{en ? "Ready" : "正常"}</StatusDot>
          <StatusDot tone="warn">{en ? "Cooling down after errors, retried automatically" : "出错后冷却，到时自动重试"}</StatusDot>
          <StatusDot tone="error">{en ? "Key or setup problem, fix and test again" : "Key 或配置有问题，改好后重新测试"}</StatusDot>
          <StatusDot tone="off">{en ? "Skipped" : "跳过"}</StatusDot>
        </div>
      ) : null}

      <ChannelEditor
        open={Boolean(editing)}
        channel={editing?.channel}
        en={en}
        lastTest={editing?.channel ? tests[editing.channel.id] : undefined}
        onClose={() => setEditing(null)}
        onSaved={() => void load()}
        onTested={(id, outcome) => setTests((t) => ({ ...t, [id]: outcome }))}
      />
    </section>
  );
}
