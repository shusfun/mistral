import test from "node:test";
import assert from "node:assert/strict";
import {
  canFetchChannelModels,
  channelProbeSignature,
  validChannelBaseUrl,
} from "@shared/channel-probe";

// 新增渠道还没保存时，填好地址和 Key 就能拉取模型；不再要求先保存。
test("新增状态填好地址和 Key 后出现拉取入口", () => {
  const draft = {
    isNew: true,
    kind: "llm" as const,
    baseUrl: "https://api.example.com/v1/",
    key: "sk-1",
    hasSavedKey: false,
  };
  assert.equal(canFetchChannelModels(draft), true);
  assert.equal(
    canFetchChannelModels({ ...draft, baseUrl: "http://127.0.0.1:8080" }),
    true,
  );
});

test("新增状态缺地址、缺 Key、地址不合法或是 DeepL 时不出现拉取入口", () => {
  const draft = {
    isNew: true,
    kind: "llm" as const,
    baseUrl: "https://api.example.com",
    key: "sk-1",
    hasSavedKey: false,
  };
  assert.equal(canFetchChannelModels({ ...draft, key: "  " }), false);
  assert.equal(canFetchChannelModels({ ...draft, baseUrl: "" }), false);
  assert.equal(
    canFetchChannelModels({ ...draft, baseUrl: "http://example.com" }),
    false,
  );
  assert.equal(canFetchChannelModels({ ...draft, kind: "deepl" }), false);
});

test("已保存的渠道沿用已存 Key 拉取", () => {
  assert.equal(
    canFetchChannelModels({
      isNew: false,
      kind: "llm",
      baseUrl: "https://api.example.com",
      key: "",
      hasSavedKey: true,
    }),
    true,
  );
});

test("编辑状态下地址不合法或既无已存 Key 也无新 Key 时不可拉取", () => {
  assert.equal(
    canFetchChannelModels({
      isNew: false,
      kind: "llm",
      baseUrl: "http://example.com",
      key: "",
      hasSavedKey: true,
    }),
    false,
  );
  assert.equal(
    canFetchChannelModels({
      isNew: false,
      kind: "llm",
      baseUrl: "",
      key: "",
      hasSavedKey: true,
    }),
    false,
  );
  assert.equal(
    canFetchChannelModels({
      isNew: false,
      kind: "llm",
      baseUrl: "https://api.example.com",
      key: "",
      hasSavedKey: false,
    }),
    false,
  );
  assert.equal(
    canFetchChannelModels({
      isNew: false,
      kind: "llm",
      baseUrl: "https://api.example.com",
      key: "sk-new",
      hasSavedKey: false,
    }),
    true,
  );
});

test("地址只允许 https 或回环 http", () => {
  assert.equal(validChannelBaseUrl("https://api.example.com"), true);
  assert.equal(validChannelBaseUrl("http://localhost:1234"), true);
  assert.equal(validChannelBaseUrl("http://[::1]:1234"), true);
  assert.equal(validChannelBaseUrl("http://example.com"), false);
  assert.equal(validChannelBaseUrl("ftp://example.com"), false);
  assert.equal(validChannelBaseUrl("不是地址"), false);
});

test("自动拉取按地址、协议、Key 去重：同一组配置只拉一次", () => {
  const a = channelProbeSignature({
    baseUrl: "https://api.example.com/",
    protocol: "auto",
    key: "sk-1",
  });
  const b = channelProbeSignature({
    baseUrl: " https://api.example.com/ ",
    protocol: "auto",
    key: "sk-1 ",
  });
  const c = channelProbeSignature({
    baseUrl: "https://api.example.com/",
    protocol: "auto",
    key: "sk-2",
  });
  assert.equal(a, b);
  assert.notEqual(a, c);
});
