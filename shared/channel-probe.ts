// 渠道编辑抽屉的连接判断（纯函数）：地址是否合法、能不能拉取模型、自动拉取去重。
// 和后端 NormalizeLLMBaseURL 保持一致：只允许 https，http 只限回环地址。

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function validChannelBaseUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    if (u.username || u.password) return false;
    if (u.protocol === "https:") return Boolean(u.host);
    return u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export interface ChannelProbeInput {
  isNew: boolean;
  kind: "llm" | "deepl";
  baseUrl: string;
  /** 输入框里刚填的 Key。 */
  key: string;
  /** 渠道已存有 Key（编辑状态）。 */
  hasSavedKey: boolean;
}

/** 新增时地址和 Key 都填好就能拉取；已保存的渠道沿用已存 Key。 */
export function canFetchChannelModels(input: ChannelProbeInput): boolean {
  if (input.kind !== "llm") return false;
  if (!input.isNew) return true;
  return validChannelBaseUrl(input.baseUrl) && input.key.trim() !== "";
}

/** 同一组地址、协议、Key 只自动拉取一次。 */
export function channelProbeSignature(input: {
  baseUrl: string;
  protocol: string;
  key: string;
}): string {
  return [input.baseUrl.trim(), input.protocol, input.key.trim()].join(
    "\u0000",
  );
}
