package store

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func testValidator(source, translation string) bool {
	return strings.TrimSpace(source) != "" && strings.TrimSpace(translation) != ""
}

func makePackContainer(t *testing.T, id string, ver int, baseVer *int, kind, srcLang, tgtLang, domain string, entries []BlockRecord) []byte {
	t.Helper()
	raw, err := encodeBlockLines(entries)
	if err != nil {
		t.Fatal(err)
	}
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	if _, err := gw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	compressed := gzBuf.Bytes()
	manifest := PackManifest{
		Format:            "qingyi-pack-v1",
		ID:                id,
		Version:           ver,
		BaseVersion:       baseVer,
		Kind:              kind,
		SourceLang:        srcLang,
		TargetLang:        tgtLang,
		Domain:            domain,
		Entries:           len(entries),
		UncompressedBytes: int64(len(raw)),
		Blocks: []PackBlockSpec{{
			File:              "block-0.jsonl.gz",
			SHA256:            SHA256Hex(compressed),
			Bytes:             int64(len(compressed)),
			UncompressedBytes: int64(len(raw)),
			Entries:           len(entries),
		}},
	}
	var out bytes.Buffer
	hdr, _ := json.Marshal(map[string]any{"manifest": manifest})
	out.Write(hdr)
	out.WriteByte('\n')
	blk, _ := json.Marshal(map[string]string{
		"file": "block-0.jsonl.gz",
		"data": base64.StdEncoding.EncodeToString(compressed),
	})
	out.Write(blk)
	out.WriteByte('\n')
	return out.Bytes()
}

func TestNormalizeLangAndCrossSiteCrossChannelLookup(t *testing.T) {
	if got := NormalizeLang("en-US"); got != "en" {
		t.Fatalf("expected en, got %q", got)
	}
	if got := NormalizeLang("zh_Hant_HK"); got != "zh-TW" {
		t.Fatalf("expected zh-TW, got %q", got)
	}
	if got := NormalizeLang("zh-Hans"); got != "zh-CN" {
		t.Fatalf("expected zh-CN, got %q", got)
	}

	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	localScope := "local:v1:sha_weights:qingyi-paragraph-v3-hunyuan-mt-1"
	cloudScope := "cloud:chat:api.example.com:gpt-4o-mini:qingyi-paragraph-v3"

	// Write cloud result from site A with en-US
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Machine learning scales well.",
		Translation: "机器学习扩展性很好（云端）。",
		SourceLang:  "en-US",
		TargetLang:  "zh-CN",
		Channel:     "cloud",
		Scope:       cloudScope,
	}}); err != nil {
		t.Fatal(err)
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	// Lookup on site B with lang="en" and PreferredScope=localScope, FallbackScope=cloudScope -> hits cloud-cache!
	res, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source:     "Machine learning scales well.",
		SourceLang: "en",
		TargetLang: "zh-CN",
		Domain:     "https://another-site.org",
	}}, LookupOptions{
		PreferredScope: localScope,
		FallbackScope:  cloudScope,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Hits != 1 || res.Sources[0] != "cloud-cache" || *res.Translations[0] != "机器学习扩展性很好（云端）。" {
		t.Fatalf("expected cross-site cloud fallback cache hit, got %+v", res)
	}

	// Now write local result -> PreferredScope=localScope wins over cloudScope!
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Machine learning scales well.",
		Translation: "机器学习具有良好的扩展性（本地）。",
		SourceLang:  "en-GB",
		TargetLang:  "zh-CN",
		Channel:     "local",
		Scope:       localScope,
	}}); err != nil {
		t.Fatal(err)
	}
	res2, err := st.LookupBatch(context.Background(), []LookupItem{{
		Source:     "Machine learning scales well.",
		SourceLang: "auto",
		TargetLang: "zh-CN",
		Domain:     "https://third-site.dev",
	}}, LookupOptions{
		PreferredScope: localScope,
		FallbackScope:  cloudScope,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res2.Hits != 1 || res2.Sources[0] != "local-cache" || *res2.Translations[0] != "机器学习具有良好的扩展性（本地）。" {
		t.Fatalf("expected preferred local-cache hit, got %+v", res2)
	}
}

func TestRevisionPriorityHistoryCapAndPackDeltaRollback(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// Import v1 full pack
	v1 := makePackContainer(t, "tech-pack", 1, nil, "full", "en", "zh-CN", "*", []BlockRecord{
		{Source: "Kernel panic", Translation: "内核崩溃 v1"},
		{Source: "Context switch", Translation: "上下文切换 v1"},
	})
	if _, err := st.ImportPackReader(bytes.NewReader(v1), "https://example.com/tech.jsonl", "trace-v1"); err != nil {
		t.Fatal(err)
	}

	// Import v2 delta pack (updates Kernel panic, deletes Context switch)
	base := 1
	v2 := makePackContainer(t, "tech-pack", 2, &base, "delta", "en", "zh-CN", "*", []BlockRecord{
		{Source: "Kernel panic", Translation: "内核恐慌 v2"},
		{Source: "Context switch", Deleted: true},
	})
	if _, err := st.ImportPackReader(bytes.NewReader(v2), "", "trace-v2"); err != nil {
		t.Fatal(err)
	}

	res, err := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Kernel panic", SourceLang: "en", TargetLang: "zh-CN", Domain: "https://a.com"},
		{Source: "Context switch", SourceLang: "en", TargetLang: "zh-CN", Domain: "https://a.com"},
	}, LookupOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Translations[0] == nil || *res.Translations[0] != "内核恐慌 v2" || res.Sources[0] != "pack:tech-pack" {
		t.Fatalf("unexpected delta lookup[0]: %+v", res)
	}
	if res.Translations[1] != nil {
		t.Fatalf("expected deleted pack entry to miss, got %v", *res.Translations[1])
	}

	// Rollback pack to v1
	ver, err := st.RollbackPack("tech-pack")
	if err != nil || ver != 1 {
		t.Fatalf("rollback failed: ver=%d err=%v", ver, err)
	}
	resRb, _ := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Kernel panic", SourceLang: "en", TargetLang: "zh-CN", Domain: "https://a.com"},
		{Source: "Context switch", SourceLang: "en", TargetLang: "zh-CN", Domain: "https://a.com"},
	}, LookupOptions{})
	if *resRb.Translations[0] != "内核崩溃 v1" || *resRb.Translations[1] != "上下文切换 v1" {
		t.Fatalf("rollback lookup mismatch: %+v", resRb)
	}

	// User revision overrides pack and caps history at 20 versions
	for i := 1; i <= 25; i++ {
		rev, _, err := st.SaveRevision(RevisionEntry{
			Source:      "Kernel panic",
			Translation: fmt.Sprintf("用户修订 #%d", i),
			SourceLang:  "en",
			TargetLang:  "zh-CN",
			Domain:      "https://a.com",
			TraceID:     "trace-rev",
		})
		if err != nil || rev != i {
			t.Fatalf("SaveRevision #%d failed: rev=%d err=%v", i, rev, err)
		}
	}
	hist, err := st.RevisionHistory("Kernel panic", "en", "zh-CN", "https://a.com")
	if err != nil || len(hist) != 20 || hist[0].Revision != 25 || hist[19].Revision != 6 {
		t.Fatalf("expected 20 revisions [25..6], got len=%d first=%v", len(hist), hist)
	}

	// Evicting model cache must NEVER touch packs or user revisions
	st.SetBudgetBytes(32 * MiB)
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Kernel panic",
		Translation: "模型缓存译文",
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "local",
		Scope:       "local:v1",
	}}); err != nil {
		t.Fatal(err)
	}
	_ = st.Flush()
	resPrio, _ := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Kernel panic", SourceLang: "en", TargetLang: "zh-CN", Domain: "https://a.com"},
	}, LookupOptions{PreferredScope: "local:v1"})
	if resPrio.Sources[0] != "user" || *resPrio.Translations[0] != "用户修订 #25" {
		t.Fatalf("expected user revision to win over pack & model cache, got %+v", resPrio)
	}
	_ = st.ClearModelCache()
	resAfterClear, _ := st.LookupBatch(context.Background(), []LookupItem{
		{Source: "Kernel panic", SourceLang: "en", TargetLang: "zh-CN", Domain: "https://other.com"},
	}, LookupOptions{PreferredScope: "local:v1"})
	if resAfterClear.Sources[0] != "pack:tech-pack" || *resAfterClear.Translations[0] != "内核崩溃 v1" {
		t.Fatalf("expected pack to remain intact after ClearModelCache, got %+v", resAfterClear)
	}
}

func TestQuotaGateEnforcesDailyCloudLimits(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	rel1, err := st.ReserveCloudQuota(2, 1000)
	if err != nil {
		t.Fatal(err)
	}
	rel2, err := st.ReserveCloudQuota(2, 1000)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.ReserveCloudQuota(2, 1000); err == nil || err.Error() != "DAILY_QUOTA_REACHED" {
		t.Fatalf("expected 3rd concurrent cloud reservation to hit DAILY_QUOTA_REACHED, got %v", err)
	}
	rel1()
	rel2()

	_ = st.RecordUsage(UsageAttempt{
		Channel:          "cloud",
		ModelKey:         "gpt-4o-mini",
		PromptTokens:     600,
		CompletionTokens: 500,
		Chars:            1200,
	})
	if _, err := st.ReserveCloudQuota(10, 1000); err == nil || err.Error() != "DAILY_QUOTA_REACHED" {
		t.Fatalf("expected token limit to reject, got %v", err)
	}
}

func TestEnqueueModelCacheBoundedPendingAndWriteError(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "translation.sqlite3"), testValidator)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// 1. When writeError is non-empty, EnqueueModelCache stops accumulating pending entries and counts drops.
	st.mu.Lock()
	st.writeError = "disk_full"
	st.mu.Unlock()
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "Hello",
		Translation: "你好",
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "local",
		Scope:       "local:m1",
	}}); err != nil {
		t.Fatalf("unexpected error with writeError set: %v", err)
	}
	stat := st.Status()
	if stat.PendingEntries != 0 || stat.DroppedPending != 1 {
		t.Fatalf("expected pending=0 dropped=1 under writeError, got pending=%d dropped=%d", stat.PendingEntries, stat.DroppedPending)
	}

	// 2. When pending bytes exceed MaxPendingBytes (8 MiB), new entries are dropped and counted.
	st.mu.Lock()
	st.writeError = ""
	st.pendingBytes = MaxPendingBytes
	st.mu.Unlock()
	if err := st.EnqueueModelCache([]ModelCacheEntry{{
		Source:      "World",
		Translation: "世界",
		SourceLang:  "en",
		TargetLang:  "zh-CN",
		Channel:     "local",
		Scope:       "local:m1",
	}}); err != nil {
		t.Fatalf("unexpected error at cap: %v", err)
	}
	stat = st.Status()
	if stat.DroppedPending != 2 {
		t.Fatalf("expected dropped=2 at MaxPendingBytes cap, got %d", stat.DroppedPending)
	}
}
