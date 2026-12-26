package desktop

import (
	"context"
	"testing"

	"github.com/shusfun/mistral/internal/app"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

type stubRestartUpdater struct{}

func (stubRestartUpdater) Check(context.Context) (*updater.Release, error) { return nil, nil }
func (stubRestartUpdater) DownloadAndInstall(context.Context) error        { return nil }
func (stubRestartUpdater) DownloadedPath() string                          { return "" }
func (stubRestartUpdater) Restart(context.Context) error                   { return nil }

func TestDesktopV0212_ShowRoutePendingUntilReadyAndSettingsAlias(t *testing.T) {
	manager, err := app.New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()

	type emitted struct {
		name string
		data []any
	}
	var events []emitted
	s := &Service{
		manager: manager,
		emitFn: func(name string, data ...any) {
			events = append(events, emitted{name: name, data: data})
		},
	}

	// Calling ShowRoute before ready must NOT panic or emit early; it must buffer normalized route.
	s.ShowRoute("#settings")
	if len(events) != 0 {
		t.Fatalf("expected no event emitted before ready, got %+v", events)
	}

	// When frontend reports ready, buffered route must be emitted as "updates".
	if _, err := s.Command(context.Background(), "ready", "", ""); err != nil {
		t.Fatalf("ready command failed: %v", err)
	}
	found := false
	for _, ev := range events {
		if ev.name == "desktop:navigate" && len(ev.data) == 1 {
			m, ok := ev.data[0].(map[string]string)
			if ok && m["route"] == "updates" {
				found = true
			}
		}
	}
	if !found {
		t.Fatalf("expected desktop:navigate with route=updates after ready, got %+v", events)
	}

	// Once ready, ShowRoute emits immediately via emitFn.
	events = nil
	s.ShowRoute("overview")
	if len(events) != 1 || events[0].name != "desktop:navigate" {
		t.Fatalf("expected immediate desktop:navigate after ready, got %+v", events)
	}
}

func TestDesktopV0212_NilWindowGuards(t *testing.T) {
	manager, err := app.New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()

	origPrepare := prepareGuardFn
	var gotHidden bool
	prepareGuardFn = func(_ *app.App, _, _ string, hidden bool) (string, error) {
		gotHidden = hidden
		return "", nil
	}
	t.Cleanup(func() { prepareGuardFn = origPrepare })

	s := &Service{
		manager:  manager,
		updater:  stubRestartUpdater{},
		notified: map[string]bool{},
	}

	// RestartUpdate with nil window must NOT panic when reading visibility and must treat window as hidden.
	if err := s.RestartUpdate(context.Background(), ""); err != nil {
		t.Fatalf("unexpected error from RestartUpdate: %v", err)
	}
	if !gotHidden {
		t.Fatalf("expected hidden=true when window is nil")
	}

	// notifyTask with nil window must not panic.
	if _, err := s.notifyTask("missing-op"); err != nil {
		t.Fatalf("unexpected error from notifyTask: %v", err)
	}
}
