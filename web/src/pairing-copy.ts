// 配对审批文案：首次连接与重新授权（同一 client_type + client_id 已有授权，批准会替换旧 Token）分开显示。

export function pairingDialogTitle(reauthorize: boolean | undefined, en: boolean): string {
  if (reauthorize) {
    return en ? "Reauthorize an existing client (approving replaces its old token)" : "重新授权已有客户端（批准后会替换旧 Token）";
  }
  return en ? "Allow this client to connect?" : "允许这个客户端连接吗？";
}

export function pairingApproveLabel(reauthorize: boolean | undefined, en: boolean): string {
  if (reauthorize) return en ? "Reauthorize" : "重新授权";
  return en ? "Allow" : "允许";
}

export function pairingPendingStatus(reauthorize: boolean | undefined, en: boolean): string {
  if (reauthorize) return en ? "Reauthorize" : "待重新授权";
  return en ? "Pending" : "待审批";
}
