package app

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func repoRootForContractTest(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("go.mod not found")
		}
		dir = parent
	}
}

func TestSidecarContractMatchesCoreRoutes(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	defer a.Close()
	mux := http.NewServeMux()
	a.registerCoreHTTPRoutes(mux)
	mux.HandleFunc("/", a.auth(a.routeProxy))

	seen := map[string]bool{}
	for _, spec := range SidecarContract() {
		if seen[spec.Method] {
			t.Fatalf("duplicate sidecar method %q", spec.Method)
		}
		seen[spec.Method] = true

		if spec.RuntimeRoute {
			for _, action := range AllowedRuntimeActions {
				req := httptest.NewRequest(spec.HTTPMethod, "http://127.0.0.1:19820"+fmt.Sprintf(spec.Path, action), nil)
				_, pattern := mux.Handler(req)
				if pattern == "" || pattern == "/" {
					t.Errorf("sidecar runtime method %s action %q -> %s %s not registered in core mux (got pattern %q)", spec.Method, action, spec.HTTPMethod, req.URL.Path, pattern)
				}
			}
			continue
		}

		p := spec.Path
		if spec.PathIDKey != "" {
			p = fmt.Sprintf(p, "sample_id")
		}
		req := httptest.NewRequest(spec.HTTPMethod, "http://127.0.0.1:19820"+p, nil)
		_, pattern := mux.Handler(req)
		if pattern == "" || pattern == "/" {
			t.Errorf("sidecar method %s -> %s %s not registered in core mux (got pattern %q)", spec.Method, spec.HTTPMethod, p, pattern)
		}
		if !strings.HasPrefix(pattern, spec.HTTPMethod+" ") {
			t.Errorf("sidecar method %s expects HTTP %s but mux matched pattern %q", spec.Method, spec.HTTPMethod, pattern)
		}
	}
}

func TestGeneratedSidecarContractNoDrift(t *testing.T) {
	root := repoRootForContractTest(t)

	rulesJSON, err := os.ReadFile(filepath.Join(root, "shared", "translation-rules.json"))
	if err != nil {
		t.Fatalf("read shared/translation-rules.json: %v", err)
	}
	manifestPath := filepath.Join(root, "berth", "berth-plugin.json")
	manifestRaw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("read berth/berth-plugin.json: %v", err)
	}

	routesGo, err := RenderSidecarRoutesGo()
	if err != nil {
		t.Fatalf("RenderSidecarRoutesGo: %v", err)
	}
	manifestOut, err := RenderManifestSidecarJSON(manifestRaw)
	if err != nil {
		t.Fatalf("RenderManifestSidecarJSON: %v", err)
	}
	berthUITS, err := RenderBerthUIContractTS(rulesJSON)
	if err != nil {
		t.Fatalf("RenderBerthUIContractTS: %v", err)
	}
	sharedTS, err := RenderSharedDomainContractTS(rulesJSON)
	if err != nil {
		t.Fatalf("RenderSharedDomainContractTS: %v", err)
	}

	checks := []struct {
		rel  string
		want []byte
	}{
		{"cmd/berth-sidecar/routes.gen.go", routesGo},
		{"berth/berth-plugin.json", manifestOut},
		{"berth/ui/src/contract.gen.ts", berthUITS},
		{"shared/domain-contract.gen.ts", sharedTS},
	}
	for _, c := range checks {
		got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(c.rel)))
		if err != nil {
			t.Errorf("read %s: %v (run: go run ./scripts/gen_sidecar_contract.go)", c.rel, err)
			continue
		}
		if !bytes.Equal(got, c.want) {
			t.Errorf("%s drifted from core contract; run: go run ./scripts/gen_sidecar_contract.go", c.rel)
		}
	}
}

func TestTokenGetRequiresAlwaysConfirm(t *testing.T) {
	var found *SidecarMethodSpec
	for _, spec := range SidecarContract() {
		if spec.Method == "mistral.token.get" {
			s := spec
			found = &s
			break
		}
	}
	if found == nil {
		t.Fatal("mistral.token.get missing from SidecarContract")
	}
	if found.Risk == RiskLocalRead {
		t.Errorf("mistral.token.get must not be classified as %q", RiskLocalRead)
	}
	if found.Risk != RiskLocalAction {
		t.Errorf("mistral.token.get risk = %q, want %q", found.Risk, RiskLocalAction)
	}
	if found.ConfirmPolicy != PolicyAlways {
		t.Errorf("mistral.token.get confirm_policy = %q, want %q", found.ConfirmPolicy, PolicyAlways)
	}
}
