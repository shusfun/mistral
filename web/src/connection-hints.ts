import type { ClientGrantItem, ClientType } from "./llm-types";

export const T3_POWERTOOLS_GUIDE_ZH =
  "在 T3 PowerTools 开着时会自动发起接入，届时在这里核对 6 位码并点『允许』。";
export const T3_POWERTOOLS_GUIDE_EN =
  'When T3 PowerTools is open, it automatically sends a connection request. Check the 6-digit code here and click "Allow".';

export function hasAuthorizedClientType(
  grants: readonly Pick<ClientGrantItem, "client_type">[],
  type: ClientType,
): boolean {
  return grants.some((g) => (g.client_type || "browser_extension") === type);
}

export function getT3PowerToolsGuide(
  grants: readonly Pick<ClientGrantItem, "client_type">[],
  en: boolean,
): string | null {
  if (hasAuthorizedClientType(grants, "t3_powertools")) {
    return null;
  }
  return en ? T3_POWERTOOLS_GUIDE_EN : T3_POWERTOOLS_GUIDE_ZH;
}
