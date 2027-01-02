package app

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	archiveutil "github.com/shusfun/mistral/internal/archive"
	"github.com/shusfun/mistral/internal/catalog"
	"github.com/shusfun/mistral/internal/download"
	"github.com/shusfun/mistral/internal/safefs"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func validateSupplementalSigningKey(pubKey string) error {
	trimmed := strings.TrimSpace(pubKey)
	if trimmed == "" {
		return errors.New("update_key_unconfigured: missing UPDATE_PUBLIC_KEY for supplemental asset verification")
	}
	raw, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return errors.New("update_key_unconfigured: invalid UPDATE_PUBLIC_KEY (expected base64 32-byte Ed25519 public key)")
	}
	return nil
}

func (a *App) prepareSupplementalSignature(signatureURL, assetName string) error {
	if err := validateSupplementalSigningKey(UpdatePublicKey); err != nil {
		return err
	}
	if strings.TrimSpace(signatureURL) == "" {
		if name := strings.TrimSpace(assetName); name != "" {
			return fmt.Errorf("asset_signature_missing: %s", name)
		}
		return errors.New("asset_signature_missing: signature URL is missing")
	}
	return nil
}

// verifySupplementalAsset is the single runtime Ed25519 verification entry point
// for all supplemental downloads (runtime engines and OCR bundles). On any failure
// it deletes filePath before returning a readable error.
func (a *App) verifySupplementalAsset(ctx context.Context, filePath, signatureURL, assetName string) error {
	if err := a.prepareSupplementalSignature(signatureURL, assetName); err != nil {
		_ = safefs.Remove(filePath)
		return err
	}
	client := a.client
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	sigReq, err := http.NewRequestWithContext(ctx, http.MethodGet, signatureURL, nil)
	if err != nil {
		_ = safefs.Remove(filePath)
		return fmt.Errorf("asset_signature_invalid: invalid signature request: %w", err)
	}
	resp, err := client.Do(sigReq)
	if err != nil {
		_ = safefs.Remove(filePath)
		return fmt.Errorf("asset_signature_invalid: signature download failed: %w", err)
	}
	sigBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 4096+1))
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_ = safefs.Remove(filePath)
		return fmt.Errorf("asset_signature_invalid: signature download returned HTTP %d", resp.StatusCode)
	}
	if readErr != nil {
		_ = safefs.Remove(filePath)
		return fmt.Errorf("asset_signature_invalid: failed to read signature body: %w", readErr)
	}
	if len(sigBytes) > 4096 {
		_ = safefs.Remove(filePath)
		return errors.New("asset_signature_invalid: signature file exceeds size limit")
	}
	if len(bytes.TrimSpace(sigBytes)) == 0 {
		_ = safefs.Remove(filePath)
		return errors.New("asset_signature_invalid: signature file is empty")
	}
	if err := verifyFileSignature(filePath, sigBytes, strings.TrimSpace(UpdatePublicKey)); err != nil {
		_ = safefs.Remove(filePath)
		if err.Error() == "update_key_unconfigured" {
			return errors.New("update_key_unconfigured: invalid UPDATE_PUBLIC_KEY")
		}
		return errors.New("asset_signature_invalid: Ed25519 signature verification failed")
	}
	return nil
}

// verifyFileSignature verifies an Ed25519 base64 signature over the SHA-256 digest of filePath.
func verifyFileSignature(filePath string, sigBytes []byte, base64PubKey string) error {
	pub, e := base64.StdEncoding.DecodeString(base64PubKey)
	if e != nil || len(pub) != ed25519.PublicKeySize {
		return errors.New("update_key_unconfigured")
	}
	sig, e := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sigBytes)))
	if e != nil || len(sig) != ed25519.SignatureSize {
		return errors.New("asset_signature_invalid")
	}
	f, e := os.Open(filePath)
	if e != nil {
		return e
	}
	defer f.Close()
	h := sha256.New()
	if _, e = io.Copy(h, f); e != nil {
		return e
	}
	if !ed25519.Verify(pub, h.Sum(nil), sig) {
		return errors.New("asset_signature_invalid")
	}
	return nil
}

func (a *App) install(ctx context.Context, id string, asset catalog.Asset) error {
	if err := a.acquireResources(ctx); err != nil {
		return err
	}
	defer a.releaseResources()
	return a.installResource(ctx, id, asset)
}
func (a *App) installResource(ctx context.Context, id string, asset catalog.Asset) error {
	if asset.Kind == "engine" && asset.Backend != "" && asset.Backend != "auto" {
		a.changeOp(id, func(o *Operation) { o.Backend = asset.Backend })
	}
	if asset.Kind == "model" && len(asset.Files) > 0 {
		return a.installModel(ctx, id, asset)
	}
	if strings.ContainsAny(asset.ID, `/\:`) || strings.ContainsAny(asset.Version, `/\:`) {
		return errors.New("invalid_asset")
	}
	dirs := a.storageDirs()
	if err := checkDiskSpace(dirs.Models, asset.Size*2); err != nil {
		return err
	}
	if asset.Kind == "engine" && dirs.Runtime != dirs.Models {
		if err := checkDiskSpace(dirs.Runtime, asset.Size*2); err != nil {
			return err
		}
	}
	a.mu.Lock()
	mirrors := append([]string(nil), a.config.Mirrors...)
	a.mu.Unlock()
	urls := []string{asset.URL}
	for _, m := range mirrors {
		urls = append(urls, strings.TrimRight(m, "/")+"/"+asset.URL)
	}
	assetName := strings.TrimSpace(asset.Name)
	if assetName == "" {
		assetName = strings.TrimSpace(asset.ID)
	}
	if assetName != "" {
		a.changeOp(id, func(o *Operation) {
			if o.AssetKind == "" {
				o.AssetKind = asset.Kind
			}
			if o.AssetID == "" || asset.Kind == "engine" {
				o.AssetID = assetName
			}
		})
	}
	requireSig := (asset.Kind == "engine" && asset.Source != "official") || asset.Source == "supplement" || asset.SignatureURL != ""
	if requireSig {
		if err := a.prepareSupplementalSignature(asset.SignatureURL, assetName); err != nil {
			return err
		}
	}
	dest := filepath.Join(dirs.Models, "downloads", asset.Version+"-"+asset.ID)
	downloadDest := dest
	if requireSig {
		downloadDest = dest + ".unverified"
		_ = safefs.Remove(downloadDest)
	}
	err := download.Download(ctx, download.Request{Headers: http.Header{"Traceparent": []string{a.operationTrace(id)}}, URLs: urls, Dest: downloadDest, SHA256: asset.SHA256, MaxSize: asset.Size, Idle: 60 * time.Second,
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
		if requireSig {
			_ = safefs.Remove(downloadDest)
		}
		return err
	}
	if requireSig {
		a.changeOp(id, func(o *Operation) { o.Step = "verifying" })
		if err = a.verifySupplementalAsset(ctx, downloadDest, asset.SignatureURL, assetName); err != nil {
			return err
		}
		if err = safefs.Rename(downloadDest, dest); err != nil {
			_ = safefs.Remove(downloadDest)
			return err
		}
	}
	path := dest
	if asset.Kind == "engine" {
		dir := filepath.Join(dirs.Runtime, "engines", asset.Version, asset.Backend)
		staging := dir + ".staging"
		if err = safefs.RemoveAll(staging); err != nil {
			return err
		}
		if err = archiveutil.Extract(dest, staging, 2<<30); err != nil {
			_ = safefs.RemoveAll(staging)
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
			_ = safefs.RemoveAll(staging)
			return errors.New("engine_binary_missing")
		}
		// Replace missing or corrupt existing engine binary cleanly with freshly verified staging (M-S03).
		if _, err = os.Stat(dir); err == nil {
			if _, binErr := os.Stat(path); binErr == nil {
				_ = safefs.RemoveAll(staging)
			} else {
				_ = safefs.RemoveAll(dir)
				if err = safefs.Rename(staging, dir); err != nil {
					_ = safefs.RemoveAll(staging)
					return err
				}
			}
		} else if err = safefs.Rename(staging, dir); err != nil {
			_ = safefs.RemoveAll(staging)
			return err
		}
	} else {
		dir := filepath.Join(dirs.Models, "models", asset.Version)
		if err = os.MkdirAll(dir, 0700); err != nil {
			return err
		}
		path = filepath.Join(dir, asset.ID)
		_ = safefs.Remove(path)
		if err = safefs.Rename(dest, path); err != nil {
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
			remove := safefs.Remove
			if in.Format == "safetensors" {
				remove = safefs.RemoveAll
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
	logs := redactSecretValues(string(raw), secrets)
	return logs
}

func (a *App) exportDiagnostics() any {
	root := a.root()
	now := time.Now()
	a.mu.Lock()
	state := a.state
	cfg := a.config
	ops := append([]Operation(nil), a.operations...)
	channelViews := make([]ChannelView, len(cfg.Channels))
	chLabels := make(map[string]string, len(cfg.Channels))
	for i, ch := range cfg.Channels {
		channelViews[i] = channelToView(ch)
		chLabels[ch.ID] = ch.Label
	}
	secrets := make([]string, 0, len(cfg.Channels)+1)
	if cfg.Token != "" {
		secrets = append(secrets, cfg.Token)
	}
	for _, ch := range cfg.Channels {
		if ch.APIKey != "" {
			secrets = append(secrets, ch.APIKey)
		}
	}
	var curateCfg *GlossaryCurateConfig
	if cfg.GlossaryCurate != nil {
		cp := *cfg.GlossaryCurate
		curateCfg = &cp
	}
	configSummary := map[string]any{
		"theme":                   cfg.Theme,
		"language":                cfg.Language,
		"backend":                 cfg.Backend,
		"model":                   cfg.Model,
		"model_version":           cfg.ModelVersion,
		"engine_version":          cfg.EngineVersion,
		"auto_start":              cfg.AutoStart,
		"idle_minutes":            cfg.IdleMinutes,
		"mirrors":                 append([]string(nil), cfg.Mirrors...),
		"allowed_extensions":      append([]string(nil), cfg.AllowedExtensions...),
		"max_running_deployments": cfg.MaxRunningDeployments,
		"cold_start_fastlane":     cfg.ColdStartFastlane,
		"cache_fallback_any":      cfg.CacheFallbackAny,
		"default_target_lang":     cfg.DefaultTargetLang,
		"protected_terms":         append([]string(nil), cfg.ProtectedTerms...),
		"cache_budget_bytes":      cfg.CacheBudgetBytes,
		"route_order":             append([]string(nil), cfg.RouteOrder...),
		"cloud_image_confirmed":   cfg.CloudImageConfirmed,
		"glossary_curate":         curateCfg,
	}
	a.mu.Unlock()

	for _, child := range root.children() {
		ops = append(ops, child.operationSnapshot()...)
	}
	var storeStat any
	if ss, ok := root.cachedStoreStatus(); ok {
		storeStat = ss
	}
	var statsSnap any
	if st := root.ensureStats(); st != nil {
		statsSnap = st.query(now, "today", chLabels, root.clientGrantLabels())
	}
	clients := root.extensionStatusSnapshotFor(false)
	logs := readLogTailRedacted(filepath.Join(root.storageDirs().Hot, "manager.log"), 64<<10, secrets)
	return map[string]any{
		"version":      Version,
		"platform":     runtime.GOOS + "/" + runtime.GOARCH,
		"status":       state,
		"config":       configSummary,
		"channels":     channelViews,
		"route_health": root.routeHealthSnapshot(),
		"live":         root.buildLiveSnapshot(now),
		"stats":        statsSnap,
		"store_status": storeStat,
		"clients":      clients,
		"deployments":  a.deploymentViews(),
		"operations":   ops,
		"logs":         logs,
	}
}
