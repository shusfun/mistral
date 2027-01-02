package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	archiveutil "github.com/shusfun/mistral/internal/archive"
	"github.com/shusfun/mistral/internal/catalog"
	"github.com/shusfun/mistral/internal/download"
	"github.com/shusfun/mistral/internal/safefs"
)

func ocrArchiveAssetName() (string, error) {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "windows/amd64":
		return "rapidocr-ppocrv4-windows-amd64.zip", nil
	case "darwin/arm64":
		return "rapidocr-ppocrv4-darwin-arm64.tar.gz", nil
	case "darwin/amd64":
		return "rapidocr-ppocrv4-darwin-amd64.tar.gz", nil
	default:
		return "", errors.New("platform_unsupported")
	}
}

func (a *App) ensureOCRSupervisor() *OCRSupervisor {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	if root.ocr == nil {
		root.ocr = newOCRSupervisor(root)
	}
	return root.ocr
}

func (a *App) resolveOCRAsset(ctx context.Context) (catalog.Asset, error) {
	assetName, err := ocrArchiveAssetName()
	if err != nil {
		return catalog.Asset{}, err
	}
	repo := SupplementRepository
	if repo == "" {
		return catalog.Asset{}, errors.New("supplement_repository_required")
	}
	apiURL := fmt.Sprintf("https://api.github.com/repos/%s/releases/tags/%s", repo, ocrReleaseTag)
	req, err := http.NewRequestWithContext(ctx, "GET", apiURL, nil)
	if err != nil {
		return catalog.Asset{}, err
	}
	resp, err := a.catalog.HTTP.Do(req)
	if err != nil {
		return catalog.Asset{}, errors.New("download_connection_failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return catalog.Asset{}, fmt.Errorf("metadata_http_%03d", resp.StatusCode)
	}
	var rel struct {
		Assets []struct {
			Name               string `json:"name"`
			Size               int64  `json:"size"`
			Digest             string `json:"digest"`
			BrowserDownloadURL string `json:"browser_download_url"`
		} `json:"assets"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&rel); err != nil {
		return catalog.Asset{}, errors.New("manifest_invalid")
	}
	expectedPrefix := "https://github.com/" + repo + "/releases/download/"
	var found catalog.Asset
	var sigURL, sumsURL string
	for _, item := range rel.Assets {
		if !strings.HasPrefix(item.BrowserDownloadURL, expectedPrefix) {
			continue
		}
		if item.Name == assetName {
			found = catalog.Asset{
				Kind:    "ocr",
				ID:      assetName,
				Version: ocrReleaseTag,
				URL:     item.BrowserDownloadURL,
				Size:    item.Size,
				SHA256:  strings.TrimPrefix(item.Digest, "sha256:"),
			}
		} else if item.Name == assetName+".sig" {
			sigURL = item.BrowserDownloadURL
		} else if item.Name == "SHA256SUMS" {
			sumsURL = item.BrowserDownloadURL
		}
	}
	if found.ID == "" {
		return catalog.Asset{}, errors.New("asset_missing")
	}
	if found.SHA256 == "" && sumsURL != "" {
		sReq, _ := http.NewRequestWithContext(ctx, "GET", sumsURL, nil)
		if sResp, sErr := a.catalog.HTTP.Do(sReq); sErr == nil {
			b, _ := io.ReadAll(io.LimitReader(sResp.Body, 64<<10))
			_ = sResp.Body.Close()
			for _, line := range strings.Split(string(b), "\n") {
				parts := strings.Fields(line)
				if len(parts) >= 2 && strings.TrimPrefix(parts[1], "*") == assetName && len(parts[0]) == 64 {
					found.SHA256 = strings.ToLower(parts[0])
					break
				}
			}
		}
	}
	if len(found.SHA256) != 64 {
		return catalog.Asset{}, errors.New("official_digest_missing")
	}
	found.SignatureURL = sigURL
	return found, nil
}

func (a *App) installOCRBundle(ctx context.Context, opID string) error {
	root := a.root()
	sup := root.ensureOCRSupervisor()
	dirs := root.storageDirs()
	if err := checkDiskSpace(dirs.Runtime, ocrRequiredDiskBytes); err != nil {
		return err
	}
	if dirs.Models != dirs.Runtime {
		if err := checkDiskSpace(dirs.Models, ocrEstimatedArchiveBytes); err != nil {
			return err
		}
	}
	root.changeOp(opID, func(o *Operation) {
		o.AssetKind = "ocr"
		o.AssetID = "rapidocr-ppocrv4"
		o.Step = "checking"
	})
	asset, err := root.resolveOCRAsset(ctx)
	if err != nil {
		return err
	}
	assetName := strings.TrimSpace(asset.Name)
	if assetName == "" {
		assetName = strings.TrimSpace(asset.ID)
	}
	if err := root.prepareSupplementalSignature(asset.SignatureURL, assetName); err != nil {
		return err
	}
	if asset.Size > 0 {
		sup.setArchiveBytes(asset.Size)
	}
	root.mu.Lock()
	mirrors := append([]string(nil), root.config.Mirrors...)
	root.mu.Unlock()

	urls := []string{asset.URL}
	for _, m := range mirrors {
		urls = append(urls, strings.TrimRight(m, "/")+"/"+asset.URL)
	}
	destArchive := filepath.Join(dirs.Models, "downloads", asset.Version+"-"+asset.ID)
	unverifiedArchive := filepath.Join(dirs.Models, "downloads", ".unverified-"+asset.Version+"-"+asset.ID)
	_ = safefs.Remove(unverifiedArchive)
	defer func() {
		_ = safefs.Remove(unverifiedArchive)
		_ = safefs.Remove(destArchive)
	}()
	err = download.Download(ctx, download.Request{
		HTTP:    root.client,
		Headers: http.Header{"Traceparent": []string{root.operationTrace(opID)}},
		URLs:    urls,
		Dest:    unverifiedArchive,
		SHA256:  asset.SHA256,
		MaxSize: max(asset.Size, 256<<20),
		Idle:    60 * time.Second,
		OnProgress: func(p download.Progress) {
			root.changeOp(opID, func(o *Operation) {
				o.Progress = p.Done
				o.Total = p.Total
				o.Source = p.Source
				o.Step = "downloading"
			})
		},
	})
	if err != nil {
		return err
	}
	root.changeOp(opID, func(o *Operation) { o.Step = "verifying" })
	if err := root.verifySupplementalAsset(ctx, unverifiedArchive, asset.SignatureURL, assetName); err != nil {
		return err
	}
	if err := safefs.Rename(unverifiedArchive, destArchive); err != nil {
		return err
	}

	root.changeOp(opID, func(o *Operation) { o.Step = "extracting" })
	sup.Stop()
	staging := sup.dir + ".staging"
	_ = safefs.RemoveAll(staging)
	if err := archiveutil.Extract(destArchive, staging, 512<<20); err != nil {
		_ = safefs.RemoveAll(staging)
		return err
	}
	if err := os.WriteFile(filepath.Join(staging, "ocr_worker.py"), []byte(embeddedOCRWorkerPy), 0600); err != nil {
		_ = safefs.RemoveAll(staging)
		return err
	}
	_ = safefs.RemoveAll(sup.dir)
	if err := safefs.Rename(staging, sup.dir); err != nil {
		_ = safefs.RemoveAll(staging)
		return err
	}
	_ = safefs.Remove(destArchive)
	sup.invalidateDiskBytes()
	root.invalidateTempStorageCache()
	slog.Info("ocr.installed", "dir", sup.dir)
	return nil
}

func (a *App) ocrStatus(w http.ResponseWriter, r *http.Request) {
	sup := a.root().ensureOCRSupervisor()
	writeJSON(w, 200, sup.Status())
}

func (a *App) ocrInstall(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Source string `json:"source"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		if status, code := decodeStrict(w, r, 4096, &req); status != 0 {
			fail(w, status, code)
			return
		}
	}
	source := strings.TrimSpace(req.Source)
	if source != "" && source != "translate" && source != "settings" {
		fail(w, 400, "invalid_source")
		return
	}
	root := a.root()
	root.taskStart.Lock()
	defer root.taskStart.Unlock()
	if conflict, ok := root.exclusiveTaskConflict("ocr_install"); ok {
		failTaskConflict(w, conflict)
		return
	}
	trace := r.Header.Get("traceparent")
	op := root.operation("ocr_install", trace, func(ctx context.Context, id string) error {
		if source != "" {
			root.changeOp(id, func(o *Operation) { o.Source = source })
		}
		return root.installOCRBundle(ctx, id)
	})
	if source != "" {
		op.Source = source
		root.changeOp(op.ID, func(o *Operation) { o.Source = source })
	}
	writeJSON(w, 202, op)
}

func (a *App) ocrDelete(w http.ResponseWriter, r *http.Request) {
	sup := a.root().ensureOCRSupervisor()
	if err := sup.Delete(); err != nil {
		fail(w, 500, "operation_failed")
		return
	}
	a.root().invalidateTempStorageCache()
	a.root().notifyEventSubscribers()
	writeJSON(w, 200, sup.Status())
}
