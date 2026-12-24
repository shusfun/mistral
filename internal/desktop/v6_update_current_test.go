package desktop

import (
	"context"
	"errors"
	"testing"

	"github.com/shusfun/mistral/internal/app"
	"github.com/wailsapp/wails/v3/pkg/updater"
)

type fakeUpdateClient struct {
	checkRelease   *updater.Release
	checkErr       error
	downloadCalled bool
	downloadErr    error
	downloadedPath string
	restartErr     error
}

func (f *fakeUpdateClient) Check(context.Context) (*updater.Release, error) {
	return f.checkRelease, f.checkErr
}

func (f *fakeUpdateClient) DownloadAndInstall(context.Context) error {
	f.downloadCalled = true
	return f.downloadErr
}

func (f *fakeUpdateClient) DownloadedPath() string {
	return f.downloadedPath
}

func (f *fakeUpdateClient) Restart(context.Context) error {
	return f.restartErr
}

func TestV6_InstallUpdateAlreadyCurrentSkipsDownload(t *testing.T) {
	origRepo, origKey := app.UpdateRepository, app.UpdatePublicKey
	app.UpdateRepository = "example/mistral"
	app.UpdatePublicKey = "dGVzdA=="
	defer func() {
		app.UpdateRepository = origRepo
		app.UpdatePublicKey = origKey
	}()

	a, err := app.New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	fake := &fakeUpdateClient{checkRelease: nil, checkErr: nil}
	s := &Service{
		manager: a,
		updater: fake,
	}

	err = s.InstallUpdate(context.Background(), "", "op-v6-1")
	if !errors.Is(err, app.ErrAlreadyCurrent) {
		t.Fatalf("expected app.ErrAlreadyCurrent, got %v", err)
	}
	if fake.downloadCalled {
		t.Fatal("DownloadAndInstall must not be called when Check returns nil release")
	}
}

func TestV6_MapUpdaterError(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"no_pending_release", updater.ErrNoPendingRelease, "already_current"},
		{"download_in_progress", updater.ErrDownloadInProgress, "update_in_progress"},
		{"restart_pending", updater.ErrRestartPending, "update_in_progress"},
		{"not_configured", updater.ErrNotConfigured, "updater_unavailable"},
		{"already_configured", updater.ErrAlreadyConfigured, "updater_unavailable"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := mapUpdaterError(tc.err)
			if got == nil || got.Error() != tc.want {
				t.Fatalf("mapUpdaterError(%v) = %v, want %q", tc.err, got, tc.want)
			}
		})
	}
}
