package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/app"
	"github.com/shusfun/mistral/internal/auth"
)

type captureIO struct {
	stdout bytes.Buffer
	stderr bytes.Buffer
}

func testDeps(dir string, addrFn func(string) (string, error), tokenFn func(string, bool) (string, error), tty bool, stdin string) (deps, *captureIO) {
	cio := &captureIO{}
	d := deps{
		resolveDataDir: func(s string) (string, error) {
			if s == "" {
				return dir, nil
			}
			return filepath.Abs(s)
		},
		instanceAddr: addrFn,
		adminToken:   tokenFn,
		acquireLock:  app.AcquireDataDirLock,
		isTTY:        func() bool { return tty },
		stdin:        strings.NewReader(stdin),
		stdout:       &cio.stdout,
		stderr:       &cio.stderr,
	}
	return d, cio
}

func offlineAddrMissing(string) (string, error) { return "", os.ErrNotExist }

func noToken(string, bool) (string, error) { return "", nil }

func seedAuthDB(t *testing.T, dir string) []auth.Grant {
	t.Helper()
	store, err := auth.Open(dir, auth.Options{})
	if err != nil {
		t.Fatalf("auth.Open: %v", err)
	}
	defer func() { _ = store.Close() }()

	reqs := []auth.IssueRequest{
		{
			ClientType:    auth.ClientTypeBrowserExtension,
			ClientID:      "ext-one",
			Label:         "Chrome Ext 1",
			ClientVersion: "1.0.0",
		},
		{
			ClientType:    auth.ClientTypeBrowserExtension,
			ClientID:      "ext-two",
			Label:         "Edge Ext 2",
			ClientVersion: "1.1.0",
		},
		{
			ClientType:    auth.ClientTypeT3PowerTools,
			ClientID:      "t3-main",
			Label:         "T3 PowerTools",
			ClientVersion: "2.0.0",
		},
	}
	grants := make([]auth.Grant, 0, len(reqs))
	for _, r := range reqs {
		_, g, err := store.Issue(r)
		if err != nil {
			t.Fatalf("store.Issue(%s): %v", r.ClientID, err)
		}
		grants = append(grants, g)
	}
	return grants
}

func readGrantFromDB(t *testing.T, dir, id string) auth.Grant {
	t.Helper()
	store, err := auth.Open(dir, auth.Options{})
	if err != nil {
		t.Fatalf("auth.Open: %v", err)
	}
	defer func() { _ = store.Close() }()
	g, ok := store.Get(id)
	if !ok {
		t.Fatalf("grant %s not found", id)
	}
	return g
}

func TestOfflineListEmptyWithoutDB(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "fresh-data-dir")
	d, cio := testDeps(dir, offlineAddrMissing, noToken, false, "")
	code := run([]string{"--data-dir", dir, "clients", "list", "--json"}, d)
	if code != exitOK {
		t.Fatalf("exit=%d stderr=%q", code, cio.stderr.String())
	}
	if strings.TrimSpace(cio.stdout.String()) != "[]" {
		t.Fatalf("stdout=%q, want []", cio.stdout.String())
	}
	if _, err := os.Stat(filepath.Join(dir, "auth.db")); !os.IsNotExist(err) {
		t.Fatalf("auth.db should not be created, stat err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "instance.lock")); !os.IsNotExist(err) {
		t.Fatalf("instance.lock should not be created, stat err=%v", err)
	}
}

func TestOfflineListThreeGrantsJSON(t *testing.T) {
	dir := t.TempDir()
	seedAuthDB(t, dir)

	d, cio := testDeps(dir, offlineAddrMissing, noToken, false, "")
	code := run([]string{"--data-dir", dir, "clients", "list", "--json"}, d)
	if code != exitOK {
		t.Fatalf("exit=%d stderr=%q", code, cio.stderr.String())
	}
	var views []ClientView
	if err := json.Unmarshal(cio.stdout.Bytes(), &views); err != nil {
		t.Fatalf("unmarshal list: %v\nraw=%s", err, cio.stdout.String())
	}
	if len(views) != 3 {
		t.Fatalf("got %d views, want 3", len(views))
	}
	for _, v := range views {
		if v.Online {
			t.Fatalf("offline grant %s unexpectedly online", v.ID)
		}
	}
}

func TestOfflineRenameAndShow(t *testing.T) {
	dir := t.TempDir()
	grants := seedAuthDB(t, dir)
	targetID := grants[0].ID

	d, cio := testDeps(dir, offlineAddrMissing, noToken, false, "")
	if code := run([]string{"--data-dir", dir, "clients", "rename", targetID, "主力浏览器"}, d); code != exitOK {
		t.Fatalf("rename exit=%d stderr=%q", code, cio.stderr.String())
	}

	dShow, cioShow := testDeps(dir, offlineAddrMissing, noToken, false, "")
	if code := run([]string{"--data-dir", dir, "clients", "show", targetID, "--json"}, dShow); code != exitOK {
		t.Fatalf("show exit=%d stderr=%q", code, cioShow.stderr.String())
	}
	var view ClientView
	if err := json.Unmarshal(cioShow.stdout.Bytes(), &view); err != nil {
		t.Fatalf("unmarshal show: %v", err)
	}
	if view.DisplayName != "主力浏览器" {
		t.Fatalf("display_name = %q, want 主力浏览器", view.DisplayName)
	}
}

func TestOfflineRevokeSingleAndMissing(t *testing.T) {
	dir := t.TempDir()
	grants := seedAuthDB(t, dir)
	targetID := grants[0].ID

	d, cio := testDeps(dir, offlineAddrMissing, noToken, false, "")
	if code := run([]string{"--data-dir", dir, "clients", "revoke", targetID}, d); code != exitOK {
		t.Fatalf("revoke exit=%d stderr=%q", code, cio.stderr.String())
	}
	got := readGrantFromDB(t, dir, targetID)
	if got.Status != auth.StatusRevoked || got.EndReason != auth.EndCLI {
		t.Fatalf("got status=%q reason=%q, want revoked/%s", got.Status, got.EndReason, auth.EndCLI)
	}

	dMiss, cioMiss := testDeps(dir, offlineAddrMissing, noToken, false, "")
	if code := run([]string{"--data-dir", dir, "clients", "revoke", "g_doesnotexist"}, dMiss); code != exitNotFound {
		t.Fatalf("missing revoke exit=%d, want 3 (stderr=%q)", code, cioMiss.stderr.String())
	}
}

func TestOfflineRevokeAllRequiresConfirm(t *testing.T) {
	dir := t.TempDir()
	seedAuthDB(t, dir)

	// Non-TTY without --yes -> exit 2, DB untouched.
	d, cio := testDeps(dir, offlineAddrMissing, noToken, false, "")
	if code := run([]string{"--data-dir", dir, "clients", "revoke", "--all"}, d); code != exitUsage {
		t.Fatalf("revoke --all without --yes exit=%d, want 2 (stderr=%q)", code, cio.stderr.String())
	}
	if !strings.Contains(cio.stderr.String(), "--yes") {
		t.Fatalf("stderr=%q should hint --yes", cio.stderr.String())
	}
	store, err := auth.Open(dir, auth.Options{})
	if err != nil {
		t.Fatalf("auth.Open: %v", err)
	}
	activeCount := len(store.List("active"))
	_ = store.Close()
	if activeCount != 3 {
		t.Fatalf("activeCount=%d, want 3 (DB must stay unchanged)", activeCount)
	}

	// With --yes -> all revoked with revoke_all.
	dYes, cioYes := testDeps(dir, offlineAddrMissing, noToken, false, "")
	if code := run([]string{"--data-dir", dir, "clients", "revoke", "--all", "--yes"}, dYes); code != exitOK {
		t.Fatalf("revoke --all --yes exit=%d stderr=%q", code, cioYes.stderr.String())
	}
	store, err = auth.Open(dir, auth.Options{})
	if err != nil {
		t.Fatalf("auth.Open: %v", err)
	}
	defer func() { _ = store.Close() }()
	if got := len(store.List("active")); got != 0 {
		t.Fatalf("active after revoke --all = %d, want 0", got)
	}
	all := store.List("all")
	if len(all) != 3 {
		t.Fatalf("total grants = %d, want 3", len(all))
	}
	for _, g := range all {
		if g.Status != auth.StatusRevoked || g.EndReason != auth.EndRevokeAll {
			t.Fatalf("grant %s status=%q reason=%q, want revoked/%s", g.ID, g.Status, g.EndReason, auth.EndRevokeAll)
		}
	}
}

func TestOfflinePolicyValidAndInvalid(t *testing.T) {
	dir := t.TempDir()
	seedAuthDB(t, dir)

	d, cio := testDeps(dir, offlineAddrMissing, noToken, false, "")
	if code := run([]string{"--data-dir", dir, "clients", "policy", "--idle", "30d"}, d); code != exitOK {
		t.Fatalf("policy 30d exit=%d stderr=%q", code, cio.stderr.String())
	}
	store, err := auth.Open(dir, auth.Options{})
	if err != nil {
		t.Fatalf("auth.Open: %v", err)
	}
	days := store.IdleDays()
	_ = store.Close()
	if days != 30 {
		t.Fatalf("IdleDays()=%d, want 30", days)
	}

	dBad, cioBad := testDeps(dir, offlineAddrMissing, noToken, false, "")
	if code := run([]string{"--data-dir", dir, "clients", "policy", "--idle", "7d"}, dBad); code != exitUsage {
		t.Fatalf("policy 7d exit=%d, want 2 (stderr=%q)", code, cioBad.stderr.String())
	}
}

func TestOfflineLockHeldDoesNotOpenDB(t *testing.T) {
	dir := t.TempDir()
	seedAuthDB(t, dir)
	dbPath := filepath.Join(dir, "auth.db")
	beforeInfo, err := os.Stat(dbPath)
	if err != nil {
		t.Fatalf("stat auth.db before: %v", err)
	}

	lock, err := app.AcquireDataDirLock(dir)
	if err != nil {
		t.Fatalf("AcquireDataDirLock: %v", err)
	}
	defer lock.Release()

	// Ensure mtime granularity wouldn't hide a write.
	time.Sleep(20 * time.Millisecond)

	d, cio := testDeps(dir, offlineAddrMissing, noToken, false, "")
	code := run([]string{"--data-dir", dir, "clients", "list"}, d)
	if code != exitRuntime {
		t.Fatalf("exit=%d, want 1 (stderr=%q)", code, cio.stderr.String())
	}
	if !strings.Contains(cio.stderr.String(), "实例正在运行但无法连接") {
		t.Fatalf("stderr=%q missing expected running-but-unreachable hint", cio.stderr.String())
	}
	afterInfo, err := os.Stat(dbPath)
	if err != nil {
		t.Fatalf("stat auth.db after: %v", err)
	}
	if !afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
		t.Fatalf("auth.db mtime changed: before=%v after=%v", beforeInfo.ModTime(), afterInfo.ModTime())
	}
}

type recordedReq struct {
	method           string
	path             string
	query            string
	auth             string
	clientType       string
	clientVersion    string
	clientAPIVersion string
	body             string
}

func TestOnlineAllCommandsAndRequestSequence(t *testing.T) {
	const fakeToken = "super-secret-admin-token-9f8e7d6c5b4a"
	wantClientType := "mistralctl"
	wantClientVer := normalizeVersionTag(app.Version)
	wantClientAPI := strconv.Itoa(app.ClientAPIVersion)
	serverVer := "0.0.0-test"
	if normalizeVersionTag(serverVer) == wantClientVer {
		serverVer = "0.0.0-test-alt"
	}
	serverVerTag := normalizeVersionTag(serverVer)
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	sample := ClientView{
		ID:                "g_abc1234567",
		ClientType:        auth.ClientTypeBrowserExtension,
		ClientID:          "ext-1",
		DisplayName:       "My Chrome",
		Label:             "Chrome",
		ClientVersion:     "1.2.3",
		TokenHint:         "mst_…1234",
		Scopes:            []string{"status", "translate"},
		FirstAuthorizedAt: now,
		ExpiresPolicy:     "idle:90d",
		Status:            auth.StatusActive,
		Online:            true,
	}

	var mu sync.Mutex
	var reqs []recordedReq
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			if r.Header.Get(app.HeaderClientType) != wantClientType ||
				r.Header.Get(app.HeaderClientVersion) != wantClientVer ||
				r.Header.Get(app.HeaderClientAPIVersion) != wantClientAPI {
				t.Errorf("/healthz missing handshake headers: type=%q ver=%q api=%q",
					r.Header.Get(app.HeaderClientType),
					r.Header.Get(app.HeaderClientVersion),
					r.Header.Get(app.HeaderClientAPIVersion))
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"service":"mistral","instance":"inst-1"}`))
			return
		}
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		reqs = append(reqs, recordedReq{
			method:           r.Method,
			path:             r.URL.Path,
			query:            r.URL.RawQuery,
			auth:             r.Header.Get("Authorization"),
			clientType:       r.Header.Get(app.HeaderClientType),
			clientVersion:    r.Header.Get(app.HeaderClientVersion),
			clientAPIVersion: r.Header.Get(app.HeaderClientAPIVersion),
			body:             strings.TrimSpace(string(b)),
		})
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set(app.HeaderServerVersion, serverVerTag)
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/clients":
			_ = json.NewEncoder(w).Encode([]ClientView{sample})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/clients/g_abc1234567":
			_ = json.NewEncoder(w).Encode(sample)
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/clients/g_abc1234567":
			_ = json.NewEncoder(w).Encode(sample)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/clients/g_abc1234567":
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/clients/revoke":
			_, _ = w.Write([]byte(`{"revoked":2}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/clients/prune":
			_, _ = w.Write([]byte(`{"pruned":1}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/clients/policy":
			_, _ = w.Write([]byte(`{"idle_days":90}`))
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/clients/policy":
			_, _ = w.Write([]byte(`{"idle_days":30}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/status":
			_, _ = w.Write([]byte(`{"version":"` + serverVer + `","endpoint":"http://` + r.Host + `","active_clients":1,"online_clients":1}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	dir := t.TempDir()
	addrFn := func(string) (string, error) { return addr, nil }
	tokenFn := func(string, bool) (string, error) { return fakeToken, nil }

	var allOutput strings.Builder
	runCmd := func(args ...string) string {
		t.Helper()
		d, cio := testDeps(dir, addrFn, tokenFn, false, "")
		code := run(args, d)
		allOutput.WriteString(cio.stdout.String())
		allOutput.WriteString(cio.stderr.String())
		if code != exitOK {
			t.Fatalf("cmd %v exit=%d stderr=%q stdout=%q", args, code, cio.stderr.String(), cio.stdout.String())
		}
		return cio.stdout.String()
	}

	outList := runCmd("--data-dir", dir, "clients", "list")
	if !strings.Contains(outList, "My Chrome") || !strings.Contains(outList, "扩展") || !strings.Contains(outList, "使用中") || !strings.Contains(outList, "是") {
		t.Fatalf("unexpected list table output: %q", outList)
	}
	_ = runCmd("--data-dir", dir, "clients", "list", "--all", "--json")
	outShow := runCmd("--data-dir", dir, "clients", "show", "g_abc1234567", "--json")
	if !strings.Contains(outShow, `"id": "g_abc1234567"`) {
		t.Fatalf("unexpected show output: %q", outShow)
	}
	_ = runCmd("--data-dir", dir, "clients", "rename", "g_abc1234567", "Renamed")
	_ = runCmd("--data-dir", dir, "clients", "revoke", "g_abc1234567")
	outBatchType := runCmd("--data-dir", dir, "clients", "revoke", "--type", "browser_extension", "--yes")
	if !strings.Contains(outBatchType, "2") {
		t.Fatalf("unexpected batch type output: %q", outBatchType)
	}
	_ = runCmd("--data-dir", dir, "clients", "revoke", "--all", "--except-online", "--yes")
	outPrune := runCmd("--data-dir", dir, "clients", "prune")
	if !strings.Contains(outPrune, "1") {
		t.Fatalf("unexpected prune output: %q", outPrune)
	}
	outPolicyGet := runCmd("--data-dir", dir, "clients", "policy")
	if strings.TrimSpace(outPolicyGet) != "90d" {
		t.Fatalf("policy get = %q, want 90d", outPolicyGet)
	}
	_ = runCmd("--data-dir", dir, "clients", "policy", "--idle", "30d")
	outStatus := runCmd("--data-dir", dir, "status")
	if !strings.Contains(outStatus, serverVerTag) || !strings.Contains(outStatus, "CLI 版本: "+wantClientVer) || !strings.Contains(outStatus, "不一致") || !strings.Contains(outStatus, "Active 客户端: 1") || !strings.Contains(outStatus, "在线客户端: 1") {
		t.Fatalf("unexpected status output: %q", outStatus)
	}
	outStatusJSON := runCmd("--data-dir", dir, "status", "--json")
	if !strings.Contains(outStatusJSON, `"version":"`+serverVer+`"`) {
		t.Fatalf("unexpected status --json output: %q", outStatusJSON)
	}

	want := []recordedReq{
		{http.MethodGet, "/api/v1/clients", "status=active", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, ""},
		{http.MethodGet, "/api/v1/clients", "status=all", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, ""},
		{http.MethodGet, "/api/v1/clients/g_abc1234567", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, ""},
		{http.MethodPatch, "/api/v1/clients/g_abc1234567", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, `{"display_name":"Renamed"}`},
		{http.MethodDelete, "/api/v1/clients/g_abc1234567", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, ""},
		{http.MethodPost, "/api/v1/clients/revoke", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, `{"client_type":"browser_extension"}`},
		{http.MethodPost, "/api/v1/clients/revoke", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, `{"all":true,"except_online":true}`},
		{http.MethodPost, "/api/v1/clients/prune", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, ""},
		{http.MethodGet, "/api/v1/clients/policy", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, ""},
		{http.MethodPut, "/api/v1/clients/policy", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, `{"idle_days":30}`},
		{http.MethodGet, "/api/v1/status", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, ""},
		{http.MethodGet, "/api/v1/status", "", "Bearer " + fakeToken, wantClientType, wantClientVer, wantClientAPI, ""},
	}
	mu.Lock()
	defer mu.Unlock()
	if len(reqs) != len(want) {
		t.Fatalf("got %d requests, want %d: %+v", len(reqs), len(want), reqs)
	}
	for i := range want {
		if reqs[i] != want[i] {
			t.Fatalf("req[%d] = %+v, want %+v", i, reqs[i], want[i])
		}
	}
	if strings.Contains(allOutput.String(), fakeToken) {
		t.Fatalf("stdout/stderr leaked admin token: %q", allOutput.String())
	}
}

func TestTokenRedactedOnServer500(t *testing.T) {
	const fakeToken = "super-secret-500-echo-token-123456789"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"service":"mistral"}`))
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("echo Authorization: " + r.Header.Get("Authorization") + " raw=" + fakeToken))
	}))
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	dir := t.TempDir()
	d, cio := testDeps(
		dir,
		func(string) (string, error) { return addr, nil },
		func(string, bool) (string, error) { return fakeToken, nil },
		false,
		"",
	)
	code := run([]string{"--data-dir", dir, "clients", "list"}, d)
	if code != exitRuntime {
		t.Fatalf("exit=%d, want 1", code)
	}
	combined := cio.stdout.String() + cio.stderr.String()
	if strings.Contains(combined, fakeToken) {
		t.Fatalf("server 500 error output leaked admin token: %q", combined)
	}
}

func TestNonLoopbackAddressRejectedWithoutRequest(t *testing.T) {
	tokenCalled := false
	dir := t.TempDir()
	d, cio := testDeps(
		dir,
		func(string) (string, error) { return "10.0.0.1:19820", nil },
		func(string, bool) (string, error) {
			tokenCalled = true
			return "should-not-be-loaded", nil
		},
		false,
		"",
	)
	code := run([]string{"--data-dir", dir, "clients", "list"}, d)
	if code != exitRuntime {
		t.Fatalf("exit=%d, want 1 (stderr=%q)", code, cio.stderr.String())
	}
	if tokenCalled {
		t.Fatal("adminToken should not be called for non-loopback address")
	}
}

func TestClientAPITooOld426ExitsNonZeroWithHint(t *testing.T) {
	origVersion := app.Version
	app.Version = "v0.1.0"
	defer func() { app.Version = origVersion }()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"service":"mistral"}`))
			return
		}
		if r.Header.Get(app.HeaderClientType) != "mistralctl" ||
			r.Header.Get(app.HeaderClientVersion) != "v0.1.0" ||
			r.Header.Get(app.HeaderClientAPIVersion) != strconv.Itoa(app.ClientAPIVersion) {
			t.Errorf("unexpected handshake headers: type=%q ver=%q api=%q",
				r.Header.Get(app.HeaderClientType),
				r.Header.Get(app.HeaderClientVersion),
				r.Header.Get(app.HeaderClientAPIVersion))
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set(app.HeaderServerVersion, "v0.2.15")
		w.WriteHeader(http.StatusUpgradeRequired)
		_, _ = w.Write([]byte(`{"error":{"code":"client_api_too_old","client_api_version":0,"server_api_version":1,"min_client_api_version":1,"server_version":"v0.2.15"}}`))
	}))
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	dir := t.TempDir()
	d, cio := testDeps(
		dir,
		func(string) (string, error) { return addr, nil },
		func(string, bool) (string, error) { return "test-token", nil },
		false,
		"",
	)
	code := run([]string{"--data-dir", dir, "status"}, d)
	if code == exitOK {
		t.Fatalf("expected non-zero exit code for 426 client_api_too_old, got 0 (stdout=%q stderr=%q)", cio.stdout.String(), cio.stderr.String())
	}
	wantHint := "mistralctl 版本过旧（v0.1.0），请随 mistral 一起更新或重新安装"
	if !strings.Contains(cio.stderr.String(), wantHint) {
		t.Fatalf("stderr = %q, want %q", cio.stderr.String(), wantHint)
	}
}

func TestStatusMatchingVersionHasNoMismatchHint(t *testing.T) {
	srvVer := normalizeVersionTag(app.Version)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true,"service":"mistral"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set(app.HeaderServerVersion, srvVer)
		_, _ = w.Write([]byte(`{"version":"` + strings.TrimPrefix(srvVer, "v") + `","endpoint":"http://` + r.Host + `","active_clients":0,"online_clients":0}`))
	}))
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	dir := t.TempDir()
	d, cio := testDeps(
		dir,
		func(string) (string, error) { return addr, nil },
		func(string, bool) (string, error) { return "test-token", nil },
		false,
		"",
	)
	code := run([]string{"--data-dir", dir, "status"}, d)
	if code != exitOK {
		t.Fatalf("exit=%d stderr=%q", code, cio.stderr.String())
	}
	out := cio.stdout.String()
	if !strings.Contains(out, "版本: "+srvVer) || !strings.Contains(out, "CLI 版本: "+srvVer) {
		t.Fatalf("missing version lines in status output: %q", out)
	}
	if strings.Contains(out, "不一致") {
		t.Fatalf("unexpected mismatch hint when versions match: %q", out)
	}
}
