import assert from "node:assert/strict";
import test from "node:test";
import { pairingApproveLabel, pairingDialogTitle, pairingPendingStatus } from "../src/pairing-copy";

test("配对弹窗：首次连接显示原文案", () => {
  assert.equal(pairingDialogTitle(false, false), "允许这个客户端连接吗？");
  assert.equal(pairingDialogTitle(undefined, false), "允许这个客户端连接吗？");
  assert.equal(pairingDialogTitle(false, true), "Allow this client to connect?");
  assert.equal(pairingApproveLabel(false, false), "允许");
  assert.equal(pairingPendingStatus(undefined, false), "待审批");
});

test("配对弹窗：已授权客户端再申请显示重新授权文案", () => {
  assert.equal(pairingDialogTitle(true, false), "重新授权已有客户端（批准后会替换旧 Token）");
  assert.equal(pairingDialogTitle(true, true), "Reauthorize an existing client (approving replaces its old token)");
  assert.equal(pairingApproveLabel(true, false), "重新授权");
  assert.equal(pairingPendingStatus(true, false), "待重新授权");
  assert.notEqual(pairingDialogTitle(true, false), pairingDialogTitle(false, false));
});
