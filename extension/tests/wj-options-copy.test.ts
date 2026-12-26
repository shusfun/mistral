import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MANAGER_GROUP_TITLE,
  managerStatusLine,
  pairingCopy,
} from "../src/options-app/manager-status";
import { resolvePageError } from "../src/inpage/errors-lite";

test("WJ-E3: manager group title uses neutral local service wording", () => {
  assert.equal(MANAGER_GROUP_TITLE.zh, "mistral 本地服务");
  assert.equal(MANAGER_GROUP_TITLE.en, "mistral Local Service");
});

test("WJ-E3: managerStatusLine covers offline / updating / paired / unpaired / connection-error", () => {
  // 1. Offline (not reachable)
  const offlineZh = managerStatusLine(
    { reachable: false, updating: false, paired: false },
    false,
  );
  assert.equal(offlineZh.phase, "offline");
  assert.equal(offlineZh.tone, "error");
  assert.equal(
    offlineZh.detail,
    "未检测到 mistral 服务，请确认 mistral（或托管它的 Berth）正在运行。",
  );

  const offlineEn = managerStatusLine(
    { reachable: false, updating: false, paired: false },
    true,
  );
  assert.equal(offlineEn.phase, "offline");
  assert.equal(
    offlineEn.detail,
    "mistral is unavailable. Make sure mistral (or Berth, if it hosts mistral) is running.",
  );

  // 2. Updating
  const updatingZh = managerStatusLine(
    { reachable: true, updating: true, paired: true },
    false,
  );
  assert.equal(updatingZh.phase, "updating");
  assert.equal(updatingZh.tone, "warning");
  assert.equal(updatingZh.detail, "服务正在安装更新并重启。");

  const updatingEn = managerStatusLine(
    { reachable: true, updating: true, paired: true },
    true,
  );
  assert.equal(updatingEn.phase, "updating");
  assert.equal(updatingEn.detail, "mistral is applying an update and restarting.");

  // 3. Paired (healthy)
  const pairedZh = managerStatusLine(
    {
      reachable: true,
      updating: false,
      paired: true,
      compatible: true,
      routing: "local-first",
    },
    false,
  );
  assert.equal(pairedZh.phase, "paired");
  assert.equal(pairedZh.tone, "ok");
  assert.equal(pairedZh.label, "已配对");

  const pairedEn = managerStatusLine(
    {
      reachable: true,
      updating: false,
      paired: true,
      compatible: true,
      routing: "local-first",
    },
    true,
  );
  assert.equal(pairedEn.phase, "paired");
  assert.equal(pairedEn.tone, "ok");
  assert.equal(pairedEn.label, "Paired");

  // 4. Unpaired
  const unpairedZh = managerStatusLine(
    { reachable: true, updating: false, paired: false, compatible: true },
    false,
  );
  assert.equal(unpairedZh.phase, "unpaired");
  assert.equal(unpairedZh.tone, "warning");
  assert.equal(unpairedZh.label, "待配对");
  assert.match(unpairedZh.detail, /mistral/);

  const unpairedEn = managerStatusLine(
    { reachable: true, updating: false, paired: false, compatible: true },
    true,
  );
  assert.equal(unpairedEn.phase, "unpaired");
  assert.equal(unpairedEn.tone, "warning");
  assert.equal(unpairedEn.label, "Not paired");

  // 5. Paired with connectionError
  const connErrZh = managerStatusLine(
    {
      reachable: true,
      updating: false,
      paired: true,
      compatible: true,
      connectionError: "LOCAL_HTTP_500",
    },
    false,
  );
  assert.equal(connErrZh.phase, "connection-error");
  assert.equal(connErrZh.tone, "error");
  assert.equal(connErrZh.label, "连接异常");
  assert.equal(
    connErrZh.detail,
    resolvePageError("LOCAL_HTTP_500", "zh-CN").message,
  );

  const connErrEn = managerStatusLine(
    {
      reachable: true,
      updating: false,
      paired: true,
      compatible: true,
      connectionError: "LOCAL_HTTP_500",
    },
    true,
  );
  assert.equal(connErrEn.phase, "connection-error");
  assert.equal(connErrEn.tone, "error");
  assert.equal(connErrEn.label, "Connection error");
  assert.equal(
    connErrEn.detail,
    resolvePageError("LOCAL_HTTP_500", "en").message,
  );
});

test("WJ-E3: pairing and rejected copy refer to mistral console instead of desktop window", () => {
  const zh = pairingCopy(false);
  const en = pairingCopy(true);

  assert.match(zh.title, /mistral 管理页/);
  assert.match(zh.description, /mistral 管理页/);
  assert.match(zh.openLabel, /mistral 管理页/);
  assert.match(zh.rejectedDetail, /mistral 管理页/);
  assert.doesNotMatch(zh.title + zh.description + zh.openLabel + zh.rejectedDetail, /桌面窗口|窗口/);

  assert.match(en.title, /mistral console/);
  assert.match(en.description, /mistral console/);
  assert.match(en.openLabel, /mistral console/);
  assert.match(en.rejectedDetail, /mistral console/);
  assert.doesNotMatch(en.title + en.description + en.openLabel + en.rejectedDetail, /desktop window|\bwindow\b/i);
});
