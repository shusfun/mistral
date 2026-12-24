package app

import (
	"context"
	"errors"
	archiveutil "github.com/shusfun/mistral/internal/archive"
	"github.com/shusfun/mistral/internal/catalog"
	"github.com/shusfun/mistral/internal/download"
	"github.com/shusfun/mistral/internal/update"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func (a *App) install(ctx context.Context, id string, asset catalog.Asset) error {
	if err := a.acquireResources(ctx); err != nil {
		return err
	}
	defer a.releaseResources()
	return a.installResource(ctx, id, asset)
}
func (a *App) installResource(ctx context.Context, id string, asset catalog.Asset) error {
	if asset.Kind == "model" && len(asset.Files) > 0 {
		return a.installModel(ctx, id, asset)
	}
	if strings.ContainsAny(asset.ID, `/\:`) || strings.ContainsAny(asset.Version, `/\:`) {
		return errors.New("invalid_asset")
	}
	if err := checkDiskSpace(a.dataDir, asset.Size*2); err != nil {
		return err
	}
	a.mu.Lock()
	mirrors := append([]string(nil), a.config.Mirrors...)
	a.mu.Unlock()
	urls := []string{asset.URL}
	for _, m := range mirrors {
		urls = append(urls, strings.TrimRight(m, "/")+"/"+asset.URL)
	}
	dest := filepath.Join(a.dataDir, "downloads", asset.Version+"-"+asset.ID)
	err := download.Download(ctx, download.Request{Headers: http.Header{"Traceparent": []string{a.operationTrace(id)}}, URLs: urls, Dest: dest, SHA256: asset.SHA256, MaxSize: asset.Size, Idle: 60 * time.Second,
		OnProgress: func(p download.Progress) {
			a.changeOp(id, func(o *Operation) {
				o.Progress = p.Done
				o.Total = p.Total
				o.Source = p.Source
				o.Step = "downloading"
			})
		},
		OnStep: func(s string) {
			a.changeOp(id, func(o *Operation) {
				o.Step = "downloading"
				if strings.Contains(s, "校验") {
					o.Step = "verifying"
				}
			})
		},
	})
	if err != nil {
		return err
	}
	if asset.Kind == "engine" && asset.SignatureURL != "" && UpdatePublicKey != "" {
		sigReq, e := http.NewRequestWithContext(ctx, "GET", asset.SignatureURL, nil)
		if e != nil {
			return e
		}
		resp, e := a.client.Do(sigReq)
		if e != nil {
			return e
		}
		sigBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		if resp.StatusCode != 200 || readErr != nil {
			return errors.New("asset_signature_invalid")
		}
		if e = update.VerifyFileSignature(dest, sigBytes, UpdatePublicKey); e != nil {
			_ = os.Remove(dest)
			return e
		}
	}
	path := dest
	if asset.Kind == "engine" {
		dir := filepath.Join(a.dataDir, "engines", asset.Version, asset.Backend)
		staging := dir + ".staging"
		if err = os.RemoveAll(staging); err != nil {
			return err
		}
		if err = archiveutil.Extract(dest, staging, 2<<30); err != nil {
			_ = os.RemoveAll(staging)
			return err
		}
		name := "mistralrs"
		if runtime.GOOS == "windows" {
			name += ".exe"
		}
		err = filepath.WalkDir(staging, func(p string, d fs.DirEntry, e error) error {
			if e != nil {
				return e
			}
			if !d.IsDir() && d.Name() == name {
				rel, _ := filepath.Rel(staging, p)
				path = filepath.Join(dir, rel)
			}
			return nil
		})
		if err != nil || path == dest {
			_ = os.RemoveAll(staging)
			return errors.New("engine_binary_missing")
		}
		// Replace missing or corrupt existing engine binary cleanly with freshly verified staging (M-S03).
		if _, err = os.Stat(dir); err == nil {
			if _, binErr := os.Stat(path); binErr == nil {
				_ = os.RemoveAll(staging)
			} else {
				_ = os.RemoveAll(dir)
				if err = os.Rename(staging, dir); err != nil {
					_ = os.RemoveAll(staging)
					return err
				}
			}
		} else if err = os.Rename(staging, dir); err != nil {
			_ = os.RemoveAll(staging)
			return err
		}
	} else {
		dir := filepath.Join(a.dataDir, "models", asset.Version)
		if err = os.MkdirAll(dir, 0700); err != nil {
			return err
		}
		path = filepath.Join(dir, asset.ID)
		_ = os.Remove(path)
		if err = os.Rename(dest, path); err != nil {
			return err
		}
	}
	a.lifecycle.Lock()
	defer a.lifecycle.Unlock()
	a.mu.Lock()
	exists := false
	for _, in := range a.installed {
		if in.Path == path {
			exists = true
		}
	}
	if !exists {
		a.installed = append(a.installed, Installed{asset, path})
	}
	a.mu.Unlock()
	return a.save()
}

type backendResolution struct {
	Requested string `json:"backend_requested"`
	Resolved  string `json:"backend_resolved"`
	Reason    string `json:"backend_reason"`
	GPUName   string `json:"backend_gpu,omitempty"`
}

func (a *App) resolveAutoBackend(ctx context.Context) backendResolution {
	res := backendResolution{Requested: "auto", Resolved: "cpu", Reason: "no_cuda_detected"}
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		res.Resolved = "metal"
		res.Reason = "metal_apple_silicon"
		return res
	}
	detectCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	dev := deviceDetector(detectCtx)
	if dev.CUDA {
		res.Resolved = "cuda"
		res.Reason = "cuda_detected"
		if len(dev.GPUs) > 0 {
			res.GPUName = dev.GPUs[0].Name
		}
	}
	return res
}

func (a *App) engineAssetWithResolution(ctx context.Context, backend string) (catalog.Asset, backendResolution, error) {
	if backend == "" {
		backend = "auto"
	}
	if backend == "auto" {
		res := a.resolveAutoBackend(ctx)
		asset, err := a.catalog.SelectEngine(ctx, SupplementRepository, "", runtime.GOOS, runtime.GOARCH, res.Resolved)
		if err != nil && res.Resolved == "cuda" && err.Error() == "asset_missing" {
			// Fall back cleanly to CPU when upstream/supplement has no CUDA build for this platform.
			res.Resolved = "cpu"
			res.Reason = "cuda_asset_missing_fallback_cpu"
			asset, err = a.catalog.SelectEngine(ctx, SupplementRepository, "", runtime.GOOS, runtime.GOARCH, "cpu")
		}
		return asset, res, err
	}
	res := backendResolution{Requested: backend, Resolved: backend, Reason: "explicit"}
	if backend != "cpu" && backend != "cuda" && backend != "metal" {
		return catalog.Asset{}, res, errors.New("backend_invalid")
	}
	asset, err := a.catalog.SelectEngine(ctx, SupplementRepository, "", runtime.GOOS, runtime.GOARCH, backend)
	return asset, res, err
}

func (a *App) engineAsset(ctx context.Context, backend string) (catalog.Asset, error) {
	asset, _, err := a.engineAssetWithResolution(ctx, backend)
	return asset, err
}
func (a *App) installedSnapshot() []Installed {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]Installed(nil), a.installed...)
}
func (a *App) deleteModel(id, version string) error {
	a.lifecycle.Lock()
	defer a.lifecycle.Unlock()
	for _, child := range a.children() {
		child.lifecycle.Lock()
		defer child.lifecycle.Unlock()
		child.mu.Lock()
		used := child.engine != nil && child.state.Model == id
		child.mu.Unlock()
		if used {
			return errors.New("model_in_use")
		}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.engine != nil && a.state.Model == id {
		return errors.New("model_in_use")
	}
	for i, in := range a.installed {
		if in.Kind == "model" && in.ID == id && (version == "" || in.Version == version) {
			remove := os.Remove
			if in.Format == "safetensors" {
				remove = os.RemoveAll
			}
			if err := remove(in.Path); err != nil {
				return err
			}
			a.installed = append(a.installed[:i], a.installed[i+1:]...)
			return nil
		}
	}
	return errors.New("model_not_installed")
}
func readLogTailRedacted(path string, maxBytes int64, secrets []string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	info, _ := f.Stat()
	sought := false
	if info != nil && info.Size() > maxBytes {
		if _, err := f.Seek(-maxBytes, 2); err == nil {
			sought = true
		}
	}
	b := make([]byte, maxBytes)
	n, _ := f.Read(b)
	raw := b[:n]
	if sought {
		if idx := strings.IndexByte(string(raw), '\n'); idx >= 0 {
			raw = raw[idx+1:]
		} else {
			for len(raw) > 0 && raw[0]&0xC0 == 0x80 {
				raw = raw[1:]
			}
		}
	}
	logs := string(raw)
	for _, s := range secrets {
		if s != "" {
			logs = strings.ReplaceAll(logs, s, "[redacted]")
		}
	}
	return logs
}

func (a *App) exportDiagnostics() any {
	a.mu.Lock()
	dataDir := a.dataDir
	state := a.state
	ops := append([]Operation(nil), a.operations...)
	secrets := make([]string, 0, len(a.config.Channels)+len(a.config.ClientTokens)+1)
	if a.config.Token != "" {
		secrets = append(secrets, a.config.Token)
	}
	for _, ch := range a.config.Channels {
		if ch.APIKey != "" {
			secrets = append(secrets, ch.APIKey)
		}
	}
	for _, g := range a.config.ClientTokens {
		if g.Token != "" {
			secrets = append(secrets, g.Token)
		}
	}
	a.mu.Unlock()

	logs := readLogTailRedacted(filepath.Join(dataDir, "manager.log"), 64<<10, secrets)
	return map[string]any{"version": Version, "platform": runtime.GOOS + "/" + runtime.GOARCH, "status": state, "operations": ops, "logs": logs}
}
