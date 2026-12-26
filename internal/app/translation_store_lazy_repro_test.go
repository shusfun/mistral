package app

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/store"
)

func waitForHealthzOK(t *testing.T, addr string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		resp, err := http.Get("http://" + addr + "/healthz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for GET http://%s/healthz to return 200", addr)
}

func assertNoTranslationStoreFiles(t *testing.T, dir, stage string) {
	t.Helper()
	for _, name := range []string{"translation.sqlite3", "translation.sqlite3-wal", "translation.sqlite3-shm"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Errorf("%s: expected %s not to exist, got stat err=%v", stage, name, err)
		}
	}
}

func TestPluginModeFreshStartIdleCloseDoesNotCreateTranslationStore(t *testing.T) {
	prevInterval := idleLoopInterval
	idleLoopInterval = 5 * time.Millisecond
	t.Cleanup(func() { idleLoopInterval = prevInterval })

	dir := t.TempDir()
	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	enableTestFileLogging(t, a)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		a.Close()
		t.Fatalf("listen: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		done <- a.ServeListener(ln)
	}()

	waitForHealthzOK(t, ln.Addr().String())
	assertNoTranslationStoreFiles(t, dir, "afterStart")

	// Also verify curate check against fresh plugin mode does not materialize a DB.
	ok, _ := a.shouldAutoCurateNow(time.Now())
	if ok {
		t.Errorf("shouldAutoCurateNow unexpectedly returned true on fresh plugin dir")
	}
	assertNoTranslationStoreFiles(t, dir, "afterCurateCheck")

	time.Sleep(60 * time.Millisecond)
	assertNoTranslationStoreFiles(t, dir, "afterIdle")

	a.Close()
	if err := <-done; err != nil {
		t.Fatalf("ServeListener returned error: %v", err)
	}
	assertNoTranslationStoreFiles(t, dir, "afterClose")
}

func TestPluginModeExistingTranslationStoreStartIdleCloseUnchanged(t *testing.T) {
	prevInterval := idleLoopInterval
	idleLoopInterval = 5 * time.Millisecond
	t.Cleanup(func() { idleLoopInterval = prevInterval })

	dir := t.TempDir()
	dbPath := filepath.Join(dir, "translation.sqlite3")
	const (
		scope  = "local:v1:abc:qingyi-paragraph-v3-hunyuan-mt-1-tv2"
		src    = "Existing cache row stays intact without startup or close writes."
		target = "已有缓存条目在启动和关闭期间保持不变且不产生写盘。"
	)

	seed, err := store.Open(dbPath, ValidTranslatedSegment)
	if err != nil {
		t.Fatalf("seed store.Open failed: %v", err)
	}
	if err := seed.EnqueueModelCache([]store.ModelCacheEntry{
		{Source: src, Translation: target, SourceLang: "en", TargetLang: "zh-CN", Channel: "local", Scope: scope},
	}); err != nil {
		_ = seed.Close()
		t.Fatalf("seed EnqueueModelCache failed: %v", err)
	}
	if err := seed.Flush(); err != nil {
		_ = seed.Close()
		t.Fatalf("seed Flush failed: %v", err)
	}
	if _, _, err := seed.PurgeBadCloudCache(cloudBadCachePurgeVersion, func(source, translation, targetLang string) bool {
		return looksLikeNonTranslation(source, translation, targetLang)
	}); err != nil {
		_ = seed.Close()
		t.Fatalf("seed PurgeBadCloudCache failed: %v", err)
	}
	if err := seed.Close(); err != nil {
		t.Fatalf("seed Close failed: %v", err)
	}

	beforeInfo, err := os.Stat(dbPath)
	if err != nil {
		t.Fatalf("stat seeded db: %v", err)
	}
	beforeSize := beforeInfo.Size()
	beforeMod := beforeInfo.ModTime()

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin failed: %v", err)
	}
	enableTestFileLogging(t, a)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		a.Close()
		t.Fatalf("listen: %v", err)
	}
	done := make(chan error, 1)
	go func() {
		done <- a.ServeListener(ln)
	}()

	waitForHealthzOK(t, ln.Addr().String())
	checkUnchanged := func(stage string) {
		info, sErr := os.Stat(dbPath)
		if sErr != nil {
			t.Fatalf("%s: stat db failed: %v", stage, sErr)
		}
		if info.Size() != beforeSize || !info.ModTime().Equal(beforeMod) {
			t.Errorf("%s: existing translation.sqlite3 modified: size %d -> %d, mtime %v -> %v",
				stage, beforeSize, info.Size(), beforeMod, info.ModTime())
		}
	}
	checkUnchanged("afterStart")

	time.Sleep(60 * time.Millisecond)
	checkUnchanged("afterIdle")

	a.Close()
	if err := <-done; err != nil {
		t.Fatalf("ServeListener returned error: %v", err)
	}
	checkUnchanged("afterClose")

	verify, err := store.Open(dbPath, ValidTranslatedSegment)
	if err != nil {
		t.Fatalf("verify store.Open failed: %v", err)
	}
	defer func() { _ = verify.Close() }()
	lk, err := verify.LookupBatch(context.Background(), []store.LookupItem{{
		Source: src, SourceLang: "en", TargetLang: "zh-CN", Domain: "*",
	}}, store.LookupOptions{Scopes: []string{scope}})
	if err != nil {
		t.Fatalf("verify LookupBatch failed: %v", err)
	}
	if lk.Hits != 1 || lk.Translations[0] == nil || *lk.Translations[0] != target {
		t.Fatalf("existing cache entry lost or corrupted: %+v", lk)
	}
}
