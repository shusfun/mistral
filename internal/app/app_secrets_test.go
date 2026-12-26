package app

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/auth"
)

func fileSHA256Hex(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	sum := sha256.Sum256(b)
	return string(bytes.ToUpper([]byte(hexEncode(sum[:]))))
}

func hexEncode(b []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, len(b)*2)
	for i, v := range b {
		out[i*2] = digits[v>>4]
		out[i*2+1] = digits[v&0x0f]
	}
	return string(out)
}

func assertNoLegacySecretKeys(t *testing.T, path string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var root struct {
		Config map[string]json.RawMessage `json:"config"`
	}
	if err := json.Unmarshal(raw, &root); err != nil {
		t.Fatalf("unmarshal %s: %v", path, err)
	}
	for _, key := range []string{"token", "cloud_api_key", "deepl_key", "extension_tokens"} {
		if _, exists := root.Config[key]; exists {
			t.Errorf("%s still contains legacy secret key config.%s", path, key)
		}
	}
}

func backdateDirFiles(t *testing.T, dir string, ts time.Time) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("readdir %s: %v", dir, err)
	}
	for _, ent := range entries {
		if !ent.IsDir() {
			p := filepath.Join(dir, ent.Name())
			if err := os.Chtimes(p, ts, ts); err != nil {
				t.Fatalf("chtimes %s: %v", p, err)
			}
		}
	}
}

func assertDirUnchanged(t *testing.T, label string, before, after map[string]fileStatSnapshot) {
	t.Helper()
	for name, aStat := range after {
		bStat, existed := before[name]
		if !existed {
			t.Errorf("%s created unexpected file %q (size=%d)", label, name, aStat.size)
			continue
		}
		if aStat.size != bStat.size || !aStat.modTime.Equal(bStat.modTime) {
			t.Errorf("%s modified file %q: size %d -> %d, mtime %v -> %v",
				label, name, bStat.size, aStat.size, bStat.modTime, aStat.modTime)
		}
	}
	for name := range before {
		if _, exists := after[name]; !exists {
			t.Errorf("%s removed file %q", label, name)
		}
	}
}

func TestSecretsMigrationSanitizesLegacyStateAndBakThenZeroWrites(t *testing.T) {
	dir := t.TempDir()
	tokPlain := "tok-legacy-migration-001122334455"
	cloudPlain := "sk-legacy-cloud-key-667788"
	deeplPlain := "deepl-legacy-key-9900:fx"
	extPlain := "ext-legacy-token-aabbccdd"

	protTok, err := protectSecretForMode(tokPlain, true)
	if err != nil {
		t.Fatal(err)
	}
	protCloud, err := protectSecretForMode(cloudPlain, true)
	if err != nil {
		t.Fatal(err)
	}
	protDeepL, err := protectSecretForMode(deeplPlain, true)
	if err != nil {
		t.Fatal(err)
	}
	protExt, err := protectSecretForMode(extPlain, true)
	if err != nil {
		t.Fatal(err)
	}

	legacyState := map[string]any{
		"config": map[string]any{
			"theme":               "dark",
			"language":            "en-US",
			"backend":             "cpu",
			"model":               "fixture.gguf",
			"auto_start":          true,
			"idle_minutes":        10,
			"translate_routing":   "local-first",
			"cloud_service_type":  "chat",
			"default_target_lang": "zh-CN",
			"cache_budget_bytes":  64 << 20,
			"token":               protTok,
			"cloud_api_key":       protCloud,
			"deepl_key":           protDeepL,
			"extension_tokens": []map[string]any{
				{
					"id":           "g-legacy",
					"extension_id": "epficbaecbjclndbkkkdoliihpnbdejm",
					"token":        protExt,
					"label":        "Legacy Extension",
				},
			},
		},
		"installed":  []any{},
		"operations": []any{},
	}
	rawState, err := json.MarshalIndent(legacyState, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	// Make .bak hold an even older legacy token to verify .bak is sanitized too.
	legacyBak := map[string]any{
		"config": map[string]any{
			"theme":            "light",
			"token":            "old-bak-plaintext-token",
			"cloud_api_key":    "",
			"deepl_key":        "",
			"extension_tokens": []any{},
		},
	}
	rawBak, err := json.MarshalIndent(legacyBak, "", "  ")
	if err != nil {
		t.Fatal(err)
	}

	statePath := filepath.Join(dir, "state.json")
	bakPath := statePath + ".bak"
	secretsPath := filepath.Join(dir, "secrets.json")
	if err := os.WriteFile(statePath, rawState, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bakPath, rawBak, 0600); err != nil {
		t.Fatal(err)
	}

	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("NewPlugin migration failed: %v", err)
	}
	if a.token() != tokPlain {
		a.Close()
		t.Fatalf("token = %q, want %q", a.token(), tokPlain)
	}
	gotCloud, gotDeepL := "", ""
	for _, ch := range a.config.Channels {
		if ch.Kind == "deepl" || ch.Protocol == "deepl" {
			gotDeepL = ch.APIKey
		} else if ch.Kind == "llm" || ch.Kind == "cloud" {
			gotCloud = ch.APIKey
		}
	}
	if gotCloud != cloudPlain {
		a.Close()
		t.Fatalf("cloud key = %q, want %q (channels=%+v)", gotCloud, cloudPlain, a.config.Channels)
	}
	if gotDeepL != deeplPlain {
		a.Close()
		t.Fatalf("deepl key = %q, want %q (channels=%+v)", gotDeepL, deeplPlain, a.config.Channels)
	}
	if grants := a.authStore.List("active"); len(grants) != 1 || grants[0].TokenHint == "" {
		a.Close()
		t.Fatalf("auth store grants = %+v, want 1 migrated grant", grants)
	}
	if _, err := a.authStore.Authenticate(extPlain, ""); err != nil {
		a.Close()
		t.Fatalf("migrated ext token authenticate failed: %v", err)
	}
	a.Close()

	// Verify secrets.json exists, has schema 2 and plaintext token/channel_keys (client_tokens migrated to auth.db).
	secRaw, err := os.ReadFile(secretsPath)
	if err != nil {
		t.Fatalf("expected secrets.json after migration: %v", err)
	}
	var secMap map[string]json.RawMessage
	if err := json.Unmarshal(secRaw, &secMap); err != nil {
		t.Fatalf("unmarshal secrets.json: %v", err)
	}
	for _, k := range []string{"schema", "token", "channel_keys"} {
		if _, ok := secMap[k]; !ok {
			t.Errorf("secrets.json missing key %q", k)
		}
	}
	if _, hasClientTokens := secMap["client_tokens"]; hasClientTokens {
		t.Errorf("secrets.json must not retain client_tokens after migration: %s", secRaw)
	}
	var secObj persistedSecrets
	if err := json.Unmarshal(secRaw, &secObj); err != nil {
		t.Fatalf("unmarshal secrets.json struct: %v", err)
	}
	if secObj.Schema != secretsSchemaVersionPlugin {
		t.Errorf("plugin mode secrets.json schema = %d, want %d", secObj.Schema, secretsSchemaVersionPlugin)
	}
	for _, plain := range []string{tokPlain, cloudPlain, deeplPlain} {
		if !strings.Contains(string(secRaw), plain) {
			t.Errorf("plugin mode secrets.json missing plaintext secret %q", plain)
		}
	}
	if strings.Contains(string(secRaw), extPlain) {
		t.Errorf("plugin mode secrets.json must not contain migrated client token %q", extPlain)
	}
	for _, prefix := range []string{"keychain:", "dpapi:"} {
		if strings.Contains(string(secRaw), prefix) {
			t.Errorf("plugin mode secrets.json unexpectedly kept OS-protected prefix %q", prefix)
		}
	}

	// Verify both state.json and state.json.bak are completely free of legacy secret keys.
	assertNoLegacySecretKeys(t, statePath)
	assertNoLegacySecretKeys(t, bakPath)
	if strings.Contains(string(mustRead(t, bakPath)), "old-bak-plaintext-token") {
		t.Fatalf("state.json.bak still contains old secret value")
	}

	// Second boot without changes must perform ZERO disk writes.
	past := time.Now().Add(-5 * time.Second).Truncate(time.Second)
	backdateDirFiles(t, dir, past)
	before := snapshotDirFiles(t, dir)

	b, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatalf("second NewPlugin failed: %v", err)
	}
	b.Close()
	if b.token() != tokPlain {
		t.Fatalf("second boot token = %q, want %q", b.token(), tokPlain)
	}
	after := snapshotDirFiles(t, dir)
	assertDirUnchanged(t, "second boot", before, after)
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return b
}

func TestSecretsCrashRecoveryPrecedenceAndBackup(t *testing.T) {
	t.Run("secrets_json_wins_over_stale_legacy_state", func(t *testing.T) {
		dir := t.TempDir()
		newTok := "new-token-after-step1"
		oldTok := "old-token-stale-state"
		protNew, err := protectSecretForMode(newTok, true)
		if err != nil {
			t.Fatal(err)
		}
		protOld, err := protectSecretForMode(oldTok, true)
		if err != nil {
			t.Fatal(err)
		}
		protOldCloud, err := protectSecretForMode("stale-cloud-key", true)
		if err != nil {
			t.Fatal(err)
		}

		// Simulate crash after Step 1: secrets.json has new token and explicitly empty cloud_api_key;
		// state.json and state.json.bak still contain legacy secrets.
		secObj := map[string]any{
			"schema":           1,
			"token":            protNew,
			"cloud_api_key":    "",
			"deepl_key":        "",
			"extension_tokens": []any{},
		}
		secRaw, _ := json.MarshalIndent(secObj, "", "  ")
		if err := os.WriteFile(filepath.Join(dir, "secrets.json"), secRaw, 0600); err != nil {
			t.Fatal(err)
		}
		staleState := map[string]any{
			"config": map[string]any{
				"theme":               "dark",
				"backend":             "cpu",
				"idle_minutes":        10,
				"token":               protOld,
				"cloud_api_key":       protOldCloud,
				"deepl_key":           "",
				"extension_tokens":    []any{},
			},
			"installed":  []any{},
			"operations": []any{},
		}
		staleRaw, _ := json.MarshalIndent(staleState, "", "  ")
		statePath := filepath.Join(dir, "state.json")
		bakPath := statePath + ".bak"
		if err := os.WriteFile(statePath, staleRaw, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(bakPath, staleRaw, 0600); err != nil {
			t.Fatal(err)
		}

		a, err := NewPlugin("127.0.0.1:0", dir)
		if err != nil {
			t.Fatalf("NewPlugin failed: %v", err)
		}
		defer a.Close()

		if a.token() != newTok {
			t.Fatalf("token regressed to %q, want %q from secrets.json", a.token(), newTok)
		}
		if len(a.config.Channels) > 0 && a.config.Channels[0].APIKey != "" {
			t.Fatalf("cleared channel api_key resurrected from stale state.json: %+v", a.config.Channels)
		}
		assertNoLegacySecretKeys(t, statePath)
		assertNoLegacySecretKeys(t, bakPath)
	})

	t.Run("corrupt_secrets_json_recovers_from_bak", func(t *testing.T) {
		dir := t.TempDir()
		wantTok := "backup-secrets-token-987654"
		protTok, err := protectSecretForMode(wantTok, true)
		if err != nil {
			t.Fatal(err)
		}
		bakObj := map[string]any{
			"schema":           1,
			"token":            protTok,
			"cloud_api_key":    "",
			"deepl_key":        "",
			"extension_tokens": []any{},
		}
		bakRaw, _ := json.MarshalIndent(bakObj, "", "  ")
		secretsPath := filepath.Join(dir, "secrets.json")
		if err := os.WriteFile(secretsPath, []byte("{corrupt"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(secretsPath+".bak", bakRaw, 0600); err != nil {
			t.Fatal(err)
		}

		a, err := NewPlugin("127.0.0.1:0", dir)
		if err != nil {
			t.Fatalf("NewPlugin failed to recover secrets.json from .bak: %v", err)
		}
		defer a.Close()

		if a.token() != wantTok {
			t.Fatalf("recovered token = %q, want %q", a.token(), wantTok)
		}
		// Recovered secrets.json must be rewritten validly on disk.
		var check map[string]any
		if err := json.Unmarshal(mustRead(t, secretsPath), &check); err != nil {
			t.Fatalf("secrets.json still corrupt after recovery: %v", err)
		}
	})
}

func TestDualDigestWriteIsolation(t *testing.T) {
	dir := t.TempDir()
	a, err := NewPlugin("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	statePath := filepath.Join(dir, "state.json")
	secretsPath := filepath.Join(dir, "secrets.json")
	if _, err := os.Stat(secretsPath); err != nil {
		t.Fatalf("expected secrets.json to exist: %v", err)
	}

	// 1. Changing theme writes ONLY state.json, never secrets.json.
	past := time.Now().Add(-10 * time.Second).Truncate(time.Second)
	backdateDirFiles(t, dir, past)
	secBeforeInfo, _ := os.Stat(secretsPath)
	secBeforeHash := fileSHA256Hex(t, secretsPath)

	if w := request(t, a, "POST", "/api/v1/settings", `{"theme":"dark"}`, true); w.Code != 200 {
		t.Fatalf("update theme failed: %d %s", w.Code, w.Body.String())
	}
	secAfterInfo, _ := os.Stat(secretsPath)
	secAfterHash := fileSHA256Hex(t, secretsPath)
	if !secAfterInfo.ModTime().Equal(secBeforeInfo.ModTime()) || secAfterHash != secBeforeHash {
		t.Fatalf("theme change modified secrets.json (mtime %v -> %v, hash changed=%v)",
			secBeforeInfo.ModTime(), secAfterInfo.ModTime(), secAfterHash != secBeforeHash)
	}

	// 2. Rotating token writes ONLY secrets.json, never state.json.
	backdateDirFiles(t, dir, past.Add(1*time.Second))
	stateBeforeInfo, _ := os.Stat(statePath)
	stateBeforeHash := fileSHA256Hex(t, statePath)

	if w := request(t, a, "POST", "/api/v1/token/rotate", `{}`, true); w.Code != 200 {
		t.Fatalf("rotate token failed: %d %s", w.Code, w.Body.String())
	}
	stateAfterInfo, _ := os.Stat(statePath)
	stateAfterHash := fileSHA256Hex(t, statePath)
	if !stateAfterInfo.ModTime().Equal(stateBeforeInfo.ModTime()) || stateAfterHash != stateBeforeHash {
		t.Fatalf("token rotate modified state.json (mtime %v -> %v, hash changed=%v)",
			stateBeforeInfo.ModTime(), stateAfterInfo.ModTime(), stateAfterHash != stateBeforeHash)
	}

	// 3. Approving an extension grant writes ONLY auth.db, never state.json or secrets.json.
	backdateDirFiles(t, dir, past.Add(2*time.Second))
	stateBeforeInfo, _ = os.Stat(statePath)
	stateBeforeHash = fileSHA256Hex(t, statePath)
	secBeforeInfo, _ = os.Stat(secretsPath)
	secBeforeHash = fileSHA256Hex(t, secretsPath)

	a.pairingMu.Lock()
	if a.pendingPairings == nil {
		a.pendingPairings = map[string]*PairingTicket{}
	}
	a.pendingPairings["req-iso-1"] = &PairingTicket{
		RequestID:   "req-iso-1",
		ExtensionID: "epficbaecbjclndbkkkdoliihpnbdejm",
		Status:      "pending",
		ExpiresAt:   time.Now().UTC().Add(5 * time.Minute),
	}
	a.pairingMu.Unlock()

	approveW := request(t, a, "POST", "/api/v1/extension/pair/approve", `{"request_id":"req-iso-1"}`, true)
	if approveW.Code != 200 {
		t.Fatalf("approve pairing failed: %d %s", approveW.Code, approveW.Body.String())
	}
	stateAfterInfo, _ = os.Stat(statePath)
	stateAfterHash = fileSHA256Hex(t, statePath)
	if !stateAfterInfo.ModTime().Equal(stateBeforeInfo.ModTime()) || stateAfterHash != stateBeforeHash {
		t.Fatalf("pair approve modified state.json (mtime %v -> %v, hash changed=%v)",
			stateBeforeInfo.ModTime(), stateAfterInfo.ModTime(), stateAfterHash != stateBeforeHash)
	}
	secAfterInfo, _ = os.Stat(secretsPath)
	secAfterHash = fileSHA256Hex(t, secretsPath)
	if !secAfterInfo.ModTime().Equal(secBeforeInfo.ModTime()) || secAfterHash != secBeforeHash {
		t.Fatalf("pair approve modified secrets.json (mtime %v -> %v, hash changed=%v)",
			secBeforeInfo.ModTime(), secAfterInfo.ModTime(), secAfterHash != secBeforeHash)
	}
}

func TestLogsRedactAllFourSecrets(t *testing.T) {
	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	extTok, _, err := a.authStore.Issue(auth.IssueRequest{
		ClientType: auth.ClientTypeBrowserExtension,
		ClientID:   "epficbaecbjclndbkkkdoliihpnbdejm",
		Label:      "Ext",
	})
	if err != nil {
		t.Fatal(err)
	}
	a.mu.Lock()
	a.config.Token = "sec-mgr-token-1234"
	a.config.Channels = []Channel{
		{ID: "ch_c", Kind: "cloud", Protocol: "openai_chat", APIKey: "sec-cloud-key-5678"},
		{ID: "ch_d", Kind: "cloud", Protocol: "deepl", APIKey: "sec-deepl-key-9012:fx"},
	}
	a.mu.Unlock()

	logContent := "mgr=sec-mgr-token-1234 cloud=sec-cloud-key-5678 deepl=sec-deepl-key-9012:fx ext=" + extTok + "\n"
	if err := os.WriteFile(filepath.Join(dir, "manager.log"), []byte(logContent), 0600); err != nil {
		t.Fatal(err)
	}

	// managerLogs must redact all 4 secrets.
	w := httptest.NewRecorder()
	a.managerLogs(w, httptest.NewRequest("GET", "/api/v1/logs", nil))
	if w.Code != 200 {
		t.Fatalf("managerLogs status = %d", w.Code)
	}
	body := w.Body.String()
	for _, s := range []string{"sec-mgr-token-1234", "sec-cloud-key-5678", "sec-deepl-key-9012:fx", extTok} {
		if strings.Contains(body, s) {
			t.Errorf("managerLogs leaked secret %q: %s", s, body)
		}
	}

	// startupOutput.Write must redact all 4 secrets in both runtimeLog and startupLog.
	p := &engineProcess{ready: make(chan struct{}), runtimeLog: newRingLogBuffer(4096)}
	sw := startupOutput{app: a, process: p}
	if _, err := sw.Write([]byte(logContent)); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"sec-mgr-token-1234", "sec-cloud-key-5678", "sec-deepl-key-9012:fx", extTok} {
		if strings.Contains(p.startupLog, s) {
			t.Errorf("startupOutput.startupLog leaked secret %q: %s", s, p.startupLog)
		}
		if strings.Contains(p.runtimeLog.String(), s) {
			t.Errorf("startupOutput.runtimeLog leaked secret %q: %s", s, p.runtimeLog.String())
		}
	}
}

func TestConnectExistingReadsSecretsJSONAndBakFallback(t *testing.T) {
	wantTok := "connect-existing-secret-token"
	gotAuth := ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/healthz":
			w.WriteHeader(200)
			_, _ = w.Write([]byte(`{"ok":true,"service":"mistral","instance":"inst-sec-1"}`))
		case "/api/v1/manager/show":
			gotAuth = r.Header.Get("Authorization")
			if gotAuth != "Bearer "+wantTok {
				w.WriteHeader(401)
				return
			}
			w.WriteHeader(200)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	addr := strings.TrimPrefix(srv.URL, "http://")

	protTok, err := protectSecretForMode(wantTok, false)
	if err != nil {
		t.Fatal(err)
	}
	secRaw, _ := json.MarshalIndent(map[string]any{
		"schema":           1,
		"token":            protTok,
		"cloud_api_key":    "",
		"deepl_key":        "",
		"extension_tokens": []any{},
	}, "", "  ")
	instRaw, _ := json.Marshal(InstanceRecord{Addr: addr, Instance: "inst-sec-1", PID: os.Getpid(), UpdatedAt: time.Now().UTC()})

	// Case 1: Only secrets.json + instance.json exist (no state.json at all).
	dir1 := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir1, "secrets.json"), secRaw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir1, "instance.json"), instRaw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := ConnectExisting(addr, dir1, false, false); err != nil {
		t.Fatalf("ConnectExisting from secrets.json failed: %v", err)
	}
	if gotAuth != "Bearer "+wantTok {
		t.Fatalf("ConnectExisting sent auth %q, want Bearer %s", gotAuth, wantTok)
	}

	// Case 2: secrets.json corrupt, falls back to secrets.json.bak.
	gotAuth = ""
	dir2 := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir2, "secrets.json"), []byte("{broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir2, "secrets.json.bak"), secRaw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir2, "instance.json"), instRaw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := ConnectExisting(addr, dir2, false, false); err != nil {
		t.Fatalf("ConnectExisting fallback to secrets.json.bak failed: %v", err)
	}
	if gotAuth != "Bearer "+wantTok {
		t.Fatalf("ConnectExisting .bak sent auth %q, want Bearer %s", gotAuth, wantTok)
	}
}
