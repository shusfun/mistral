package desktop

import (
	"context"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/app"
)

type stubDesktop struct{}

func (stubDesktop) Ready() bool                                         { return true }
func (stubDesktop) Show()                                               {}
func (stubDesktop) RefreshMenus()                                       {}
func (stubDesktop) CheckUpdate(context.Context) (any, error)            { return nil, nil }
func (stubDesktop) InstallUpdate(context.Context, string, string) error { return nil }

func TestV2B2_ShouldNotifyOperationKind(t *testing.T) {
	want := []string{"update", "install", "import", "prepare", "start", "stop", "restart", "ocr_install", "fallback_cpu"}
	for _, kind := range want {
		if !shouldNotifyOperationKind(kind) {
			t.Fatalf("expected kind %q to notify", kind)
		}
	}
	if shouldNotifyOperationKind("unknown_kind") {
		t.Fatal("unexpected notification for unknown_kind")
	}
}

func TestV2B2_RouteForOperation(t *testing.T) {
	cases := []struct {
		op   app.Operation
		want string
	}{
		{app.Operation{Kind: "update"}, "updates"},
		{app.Operation{Kind: "install"}, "models"},
		{app.Operation{Kind: "import"}, "models"},
		{app.Operation{Kind: "prepare"}, "instances"},
		{app.Operation{Kind: "start"}, "instances"},
		{app.Operation{Kind: "stop"}, "instances"},
		{app.Operation{Kind: "restart"}, "instances"},
		{app.Operation{Kind: "ocr_install", Source: "translate"}, "translate"},
		{app.Operation{Kind: "ocr_install", Source: "settings"}, "updates"},
		{app.Operation{Kind: "ocr_install"}, "updates"},
		{app.Operation{Kind: "fallback_cpu"}, "overview"},
		{app.Operation{Kind: "other"}, "activity"},
	}
	for _, tc := range cases {
		if got := routeForOperation(tc.op); got != tc.want {
			t.Fatalf("routeForOperation(%+v) = %q, want %q", tc.op, got, tc.want)
		}
	}
}

func TestV2B2_CommandUpdateParsesForce(t *testing.T) {
	a, err := app.New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	a.AttachDesktop(stubDesktop{})
	s := &Service{manager: a}

	if _, err := s.Command(context.Background(), "update", "{not-json", ""); err == nil || err.Error() != "invalid_json" {
		t.Fatalf("expected invalid_json, got %v", err)
	}
	res, err := s.Command(context.Background(), "update", `{"force":true}`, "")
	if err != nil {
		t.Fatalf("expected force update to succeed, got %v", err)
	}
	op, ok := res.(app.Operation)
	if !ok || op.Kind != "update" || op.Step != "checking" {
		t.Fatalf("unexpected command result: %#v", res)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, done := a.CompletedOperation(op.ID); done {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
}
