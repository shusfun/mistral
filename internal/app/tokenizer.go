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
	"sort"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/download"
	"github.com/shusfun/mistral/internal/safefs"
)

const hyMTTokenizerRepo = "tencent/HY-MT1.5-1.8B"
const tokenizerFallbackWarning = "tokenizer_local_fallback"

// tokenizerAPIBase can be overridden in tests to avoid contacting Hugging Face.
var tokenizerAPIBase = "https://huggingface.co"

func isValidLocalTokenizer(path string) bool {
	if path == "" {
		return false
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return false
	}
	return true
}

func findLocalHYMTTokenizer(modelPath, dataDir string) string {
	if modelPath != "" {
		candidate := filepath.Join(filepath.Dir(modelPath), "tokenizer.json")
		if isValidLocalTokenizer(candidate) {
			return candidate
		}
	}
	if dataDir != "" {
		cacheRepoDir := "models--" + strings.ReplaceAll(hyMTTokenizerRepo, "/", "--")
		pattern := filepath.Join(dataDir, "hf-cache", cacheRepoDir, "snapshots", "*", "tokenizer.json")
		matches, err := filepath.Glob(pattern)
		if err == nil && len(matches) > 0 {
			sort.Slice(matches, func(i, j int) bool {
				ii, errI := os.Stat(matches[i])
				ij, errJ := os.Stat(matches[j])
				if errI != nil || errJ != nil {
					return matches[i] > matches[j]
				}
				return ii.ModTime().After(ij.ModTime())
			})
			for _, m := range matches {
				if isValidLocalTokenizer(m) {
					return m
				}
			}
		}
	}
	return ""
}

func (a *App) downloadHYMTTokenizer(ctx context.Context, modelDir string) (string, error) {
	if err := os.MkdirAll(modelDir, 0700); err != nil {
		return "", err
	}
	dest := filepath.Join(modelDir, "tokenizer.json")
	if isValidLocalTokenizer(dest) {
		return dest, nil
	}

	dlCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	client := a.catalog.HTTP
	if client == nil {
		client = a.client
	}
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}

	base := strings.TrimRight(tokenizerAPIBase, "/")
	apiURL := base + "/api/models/" + hyMTTokenizerRepo + "/tree/main"
	req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, apiURL, nil)
	if err != nil {
		return "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	var entries []struct {
		Type string `json:"type"`
		Path string `json:"path"`
		Size int64  `json:"size"`
		OID  string `json:"oid"`
		LFS  *struct {
			OID string `json:"oid"`
		} `json:"lfs"`
	}
	decErr := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&entries)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || decErr != nil {
		return "", fmt.Errorf("tokenizer_metadata_http_%d", resp.StatusCode)
	}

	var sha256Hex, gitSHA1 string
	var maxSize int64
	found := false
	for _, entry := range entries {
		if entry.Type == "file" && entry.Path == "tokenizer.json" {
			found = true
			maxSize = entry.Size
			if entry.LFS != nil && len(entry.LFS.OID) == 64 {
				sha256Hex = entry.LFS.OID
			} else if len(entry.OID) == 40 {
				gitSHA1 = entry.OID
			}
			break
		}
	}
	if !found || (sha256Hex == "" && gitSHA1 == "") {
		return "", errors.New("tokenizer_metadata_missing")
	}

	resolveURL := base + "/" + hyMTTokenizerRepo + "/resolve/main/tokenizer.json?download=true"
	urls := []string{resolveURL}
	a.mu.Lock()
	mirrors := append([]string(nil), a.config.Mirrors...)
	a.mu.Unlock()
	for _, m := range mirrors {
		urls = append(urls, strings.TrimRight(m, "/")+"/"+resolveURL)
	}

	tmp := dest + ".tmp"
	_ = safefs.Remove(tmp)
	if err := download.Download(dlCtx, download.Request{
		URLs:    urls,
		Dest:    tmp,
		SHA256:  sha256Hex,
		GitSHA1: gitSHA1,
		MaxSize: maxSize,
		Idle:    15 * time.Second,
	}); err != nil {
		_ = safefs.Remove(tmp)
		return "", err
	}
	if !isValidLocalTokenizer(tmp) {
		_ = safefs.Remove(tmp)
		return "", errors.New("tokenizer_invalid")
	}
	if err := safefs.Rename(tmp, dest); err != nil {
		_ = safefs.Remove(tmp)
		return "", err
	}
	return dest, nil
}

// resolveHYMTTokenizerArgs selects a local tokenizer.json + offline env for HY-MT models.
// If missing locally, it tries once per modelPath to backfill tokenizer.json.
// When backfill also fails, it falls back to --tok-model-id with a warning code and online env.
func (a *App) resolveHYMTTokenizerArgs(ctx context.Context, model, modelPath string) ([]string, string, bool) {
	if !strings.HasPrefix(model, "HY-MT") {
		return nil, "", true
	}
	if local := findLocalHYMTTokenizer(modelPath, a.storageDirs().Models); local != "" {
		return []string{"-t", local}, "", true
	}

	a.mu.Lock()
	if a.tokenizerAttempted == nil {
		a.tokenizerAttempted = make(map[string]bool)
	}
	attempted := a.tokenizerAttempted[modelPath]
	if !attempted {
		a.tokenizerAttempted[modelPath] = true
	}
	a.mu.Unlock()

	if !attempted {
		if downloaded, err := a.downloadHYMTTokenizer(ctx, filepath.Dir(modelPath)); err == nil && downloaded != "" {
			slog.Info("runtime.tokenizer_backfilled", "model", model, "path", downloaded)
			return []string{"-t", downloaded}, "", true
		} else if err != nil {
			slog.Warn("runtime.tokenizer_fallback", "model", model, "error", err)
		}
	}
	return []string{"--tok-model-id", hyMTTokenizerRepo}, tokenizerFallbackWarning, false
}
