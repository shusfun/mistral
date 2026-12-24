import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filterGlossaryEntries,
  selectGlossaryPrimaryAction,
  validateGlossaryCurateConfig,
  type GlossaryEntryView,
} from "../src/glossary-view";

const sampleEntries: GlossaryEntryView[] = [
  {
    id: 1,
    en: "contract",
    en_norm: "contract",
    target_lang: "zh-CN",
    translation: "契约",
    keep_original: false,
    source: "manual",
    status: "active",
    confidence: 1,
    examples: [],
    created_at: 1000,
    updated_at: 1000,
  },
  {
    id: 2,
    en: "pipeline",
    en_norm: "pipeline",
    target_lang: "zh-CN",
    translation: "流水线",
    keep_original: false,
    source: "auto",
    status: "active",
    confidence: 0.92,
    examples: ["The pipeline runs nightly."],
    created_at: 2000,
    updated_at: 2000,
  },
  {
    id: 3,
    en: "scheduler",
    en_norm: "scheduler",
    target_lang: "zh-CN",
    translation: "调度器",
    keep_original: false,
    source: "seed",
    status: "pending",
    confidence: 0.72,
    examples: ["The scheduler triggers curation."],
    created_at: 3000,
    updated_at: 3000,
  },
];

test("glossary list filters by source, pending, and search query", () => {
  assert.equal(filterGlossaryEntries(sampleEntries, { source: "all", query: "" }).length, 3);
  assert.deepEqual(
    filterGlossaryEntries(sampleEntries, { source: "manual", query: "" }).map((e) => e.en),
    ["contract"],
  );
  assert.deepEqual(
    filterGlossaryEntries(sampleEntries, { source: "pending", query: "" }).map((e) => e.en),
    ["scheduler"],
  );
  assert.deepEqual(
    filterGlossaryEntries(sampleEntries, { source: "all", query: "流水" }).map((e) => e.en),
    ["pipeline"],
  );
  assert.deepEqual(
    filterGlossaryEntries(sampleEntries, { source: "seed", query: "sched" }).map((e) => e.en),
    ["scheduler"],
  );
});

test("glossary primary button rule: adopt_all only when pending > 0", () => {
  assert.equal(selectGlossaryPrimaryAction(0), "none");
  assert.equal(selectGlossaryPrimaryAction(3), "adopt_all");
});

test("glossary curate config validation catches out-of-range limits and bad window times", () => {
  assert.equal(
    validateGlossaryCurateConfig({
      enabled: true,
      frequency: "daily",
      interval_hours: 24,
      schedule_mode: "idle",
      window_start: "02:00",
      window_end: "06:00",
      daily_call_limit: 20,
      auto_adopt_mode: "high_confidence",
    }),
    null,
  );
  assert.ok(
    validateGlossaryCurateConfig({
      enabled: true,
      frequency: "daily",
      interval_hours: 24,
      schedule_mode: "idle",
      window_start: "02:00",
      window_end: "06:00",
      daily_call_limit: 501,
      auto_adopt_mode: "high_confidence",
    }),
  );
  assert.ok(
    validateGlossaryCurateConfig({
      enabled: true,
      frequency: "interval",
      interval_hours: 0,
      schedule_mode: "idle",
      window_start: "02:00",
      window_end: "06:00",
      daily_call_limit: 20,
      auto_adopt_mode: "high_confidence",
    }),
  );
  assert.ok(
    validateGlossaryCurateConfig({
      enabled: true,
      frequency: "daily",
      interval_hours: 24,
      schedule_mode: "window",
      window_start: "25:99",
      window_end: "06:00",
      daily_call_limit: 20,
      auto_adopt_mode: "all_pending",
    }),
  );
});
