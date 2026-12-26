import {
  Button,
  IconExternalLink,
  SettingGroup,
  type UiLang,
} from "@shared/design-system";
import type { ManagerRoute } from "../manager-client";
import { StatusDot } from "../ui/status";
import { formatRouteReason } from "./format-labels";
import { kindText, routeStateText } from "./manager-status";

export function ManagerRoutesGroup({
  routes,
  lang,
  nowMs,
  onOpenChannels,
}: {
  routes: ManagerRoute[];
  lang: UiLang;
  nowMs: number;
  onOpenChannels: () => void;
}) {
  const en = lang === "en";

  return (
    <SettingGroup
      title={en ? "Translation routes" : "翻译路由"}
      description={
        en
          ? "mistral tries these in order and moves on when one is unavailable."
          : "mistral 按顺序尝试，前一个不可用时自动轮到下一个。"
      }
      actions={
        routes.length ? (
          <Button
            size="sm"
            variant="ghost"
            icon={<IconExternalLink size={13} />}
            onClick={onOpenChannels}
          >
            {en ? "Adjust in mistral" : "在 mistral 中调整"}
          </Button>
        ) : null
      }
    >
      {routes.length ? (
        <ol class="qy-routes">
          {routes.map((r, i) => {
            const [rt, rtext] = routeStateText(String(r.state), en);
            const reason = formatRouteReason(r, lang, nowMs);
            return (
              <li key={r.id} class="qy-route" data-state={r.state}>
                <span class="qy-route-index">{i + 1}</span>
                <div class="qy-route-main">
                  <span class="qy-route-name">
                    <span>{r.label}</span>
                    <span class="qy-kind">{kindText(r.kind, en)}</span>
                  </span>
                  {reason.text ? (
                    <span
                      class="qy-route-reason"
                      data-tone={
                        r.state === "failed"
                          ? "error"
                          : r.state === "cooldown" || r.state === "half_open"
                            ? "warning"
                            : "muted"
                      }
                      title={reason.tooltip}
                    >
                      {reason.text}
                    </span>
                  ) : null}
                </div>
                <span class="qy-mono" title={reason.tooltip || r.model || ""}>
                  {r.model || "—"}
                </span>
                <StatusDot tone={rt}>{rtext}</StatusDot>
              </li>
            );
          })}
        </ol>
      ) : (
        <div class="qy-empty">
          <p>
            {en
              ? "No translation route yet. Add the local model or a cloud channel in mistral."
              : "还没有可用的翻译路由，先在 mistral 里部署本地模型或添加云端渠道。"}
          </p>
          <Button
            size="sm"
            variant="primary"
            icon={<IconExternalLink size={14} />}
            onClick={onOpenChannels}
          >
            {en ? "Set up in mistral" : "去 mistral 配置"}
          </Button>
        </div>
      )}
    </SettingGroup>
  );
}
