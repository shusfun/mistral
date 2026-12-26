import { useState } from "preact/hooks";
import {
  Button,
  CopyButton,
  CopyField,
  Dialog,
  Disclosure,
  IconEye,
  IconEyeOff,
  IconRefresh,
  Select,
  runTracked,
  toast,
  useFeedbackStore,
} from "@shared/design-system";
import { api } from "../../api";
import type { StatusResponse } from "../../types";
import { Menu } from "../../ui/overlays";
import { Section } from "../../ui/primitives";
import { localTokenHint, tokenMaskHint } from "./model";

export function LocalApiTab({
  data,
  en,
  onRefresh,
}: {
  data: StatusResponse;
  en: boolean;
  onRefresh: () => Promise<void>;
}) {
  const lang = en ? "en" : "zh-CN";
  const store = useFeedbackStore();
  const [tokenValue, setTokenValue] = useState("");
  const [tokenHint, setTokenHint] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [selectedExampleModel, setSelectedExampleModel] = useState(
    data.settings.model || "default",
  );

  const ensureToken = async (): Promise<string> => {
    if (tokenValue) return tokenValue;
    const res = await api<{ token: string }>("/api/v1/token");
    setTokenValue(res.token);
    if (res.token.trim().length >= 4) {
      setTokenHint(localTokenHint(res.token, en));
    }
    return res.token;
  };

  const handleToggleReveal = () =>
    runTracked({ key: "conn:reveal", scope: "connection", lang }, async () => {
      if (!revealed) {
        await ensureToken();
      }
      setRevealed((r) => !r);
    });

  const handleRotateConfirm = () =>
    runTracked({ key: "conn:rotate", scope: "connection", lang }, async () => {
      const res = await api<{ token: string }>("/api/v1/token/rotate", {});
      setTokenValue(res.token);
      setTokenHint(res.token.trim().length >= 4 ? localTokenHint(res.token, en) : "");
      setRevealed(true);
      setRotateOpen(false);
      await onRefresh();
      toast(
        en ? "Local access token rotated." : "已轮换本机访问 Token。",
        "success",
      );
    });

  const targetModelParam = selectedExampleModel || data.settings.model;
  // 代码示例中的 Token 占位始终保持 <YOUR_LOCAL_TOKEN>
  const placeholderTok = "<YOUR_LOCAL_TOKEN>";

  const bashExample = `curl -sS ${data.endpoint}/v1/chat/completions \\
  -H "Authorization: Bearer ${placeholderTok}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${targetModelParam}","messages":[{"role":"user","content":"Translate into Chinese: Hello world."}]}'`;

  const pwshExample = `$body = @{
  model = "${targetModelParam}"
  messages = @(@{ role = "user"; content = "Translate into Chinese: Hello world." })
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Post -Uri "${data.endpoint}/v1/chat/completions" \`
  -Headers @{ Authorization = "Bearer ${placeholderTok}" } \`
  -ContentType "application/json" -Body $body`;

  const statusHint = (data.manager_token_hint || "").trim();
  const effectiveHint = tokenHint || statusHint;
  const hasLoadedHint = tokenValue.trim().length >= 4 || Boolean(effectiveHint);
  const displayToken =
    revealed && tokenValue ? tokenValue : tokenMaskHint(tokenValue, effectiveHint, en);

  return (
    <div class="conn-tab-body">
      <Section
        title={en ? "OpenAI-compatible endpoint & token" : "OpenAI 兼容接口与访问凭证"}
        description={
          en
            ? "For local scripts and CLI tools. Paired clients use their own tokens."
            : "供本机脚本与命令行调用；已配对的客户端使用各自独立的凭证。"
        }
        actions={
          <Menu
            label={en ? "More API actions" : "更多 API 操作"}
            items={[
              {
                key: "rotate",
                label: en ? "Rotate token" : "轮换 Token",
                icon: <IconRefresh size={14} />,
                danger: true,
                onSelect: () => setRotateOpen(true),
              },
            ]}
          />
        }
      >
        <div class="grid-2">
          <CopyField
            label={en ? "Manager loopback root" : "本地管理器根地址"}
            value={data.endpoint}
            lang={lang}
          />
          <CopyField
            label={en ? "OpenAI-compatible URL" : "OpenAI 兼容推理地址"}
            value={`${data.endpoint}/v1/chat/completions`}
            lang={lang}
          />
        </div>

        <div class="conn-token-block">
          <div class="copy-box">
            <div class="copy-box-body">
              <span class="copy-box-label">{en ? "Access token" : "访问 Token"}</span>
              <code class={hasLoadedHint ? undefined : "conn-token-unset"}>{displayToken}</code>
            </div>
            <div class="conn-token-actions">
              <Button
                size="sm"
                icon={revealed ? <IconEyeOff size={13} /> : <IconEye size={13} />}
                busy={store.isBusy("conn:reveal")}
                onClick={() => void handleToggleReveal()}
              >
                {revealed ? (en ? "Hide" : "隐藏") : en ? "Reveal" : "显示"}
              </Button>
              <CopyButton
                text={revealed && tokenValue ? tokenValue : ""}
                getText={revealed && tokenValue ? undefined : ensureToken}
                label={en ? "Copy" : "复制"}
                size="sm"
                lang={lang}
              />
            </div>
          </div>
        </div>

        <Disclosure
          summary={en ? "CLI examples (curl / PowerShell)" : "命令行调用示例（curl / PowerShell）"}
        >
          <Select
            label={en ? "Target deployment or model" : "目标部署或模型"}
            value={selectedExampleModel}
            options={data.deployments.map((d) => ({
              value: d.default ? d.model : d.id,
              label: d.default
                ? `${d.model} (${en ? "Default" : "默认"})`
                : `${d.id} → ${d.model}`,
            }))}
            onValueChange={(v) => setSelectedExampleModel(v)}
          />
          <div class="grid-2 conn-examples-grid">
            <div>
              <div class="split-head conn-example-head">
                <strong class="conn-example-title">Bash / curl</strong>
                <CopyButton text={bashExample} size="sm" variant="ghost" lang={lang} />
              </div>
              <pre class="conn-example-pre">{bashExample}</pre>
            </div>
            <div>
              <div class="split-head conn-example-head">
                <strong class="conn-example-title">PowerShell</strong>
                <CopyButton text={pwshExample} size="sm" variant="ghost" lang={lang} />
              </div>
              <pre class="conn-example-pre">{pwshExample}</pre>
            </div>
          </div>
        </Disclosure>
      </Section>

      <Dialog
        open={rotateOpen}
        title={en ? "Rotate Token" : "轮换 Token"}
        lang={lang}
        onClose={store.isBusy("conn:rotate") ? undefined : () => setRotateOpen(false)}
      >
        {(requestCancel) => (
          <div class="conn-rotate-dialog">
            <p class="conn-rotate-text">
              {en ? (
                <>
                  This disconnects your browser session to the manager and does{" "}
                  <strong>not</strong> affect paired clients.
                </>
              ) : (
                <>
                  会断开管理台的浏览器会话，<strong>不影响</strong>已配对的客户端。
                </>
              )}
            </p>
            <div class="conn-rotate-actions">
              <Button
                variant="secondary"
                disabled={store.isBusy("conn:rotate")}
                onClick={requestCancel}
              >
                {en ? "Cancel" : "取消"}
              </Button>
              <Button
                variant="danger"
                busy={store.isBusy("conn:rotate")}
                onClick={() => void handleRotateConfirm()}
              >
                {en ? "Rotate Token" : "轮换 Token"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
