package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/shusfun/mistral/internal/catalog"
	"github.com/shusfun/mistral/internal/safefs"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func (a *App) modelsImportHandler(w http.ResponseWriter, r *http.Request) {
	if !a.isAdminRequest(r) {
		fail(w, http.StatusForbidden, "insufficient_scope")
		return
	}
	var body struct {
		Source string `json:"source"`
	}
	if status, code := decodeStrict(w, r, 1<<20, &body); status != 0 {
		fail(w, status, code)
		return
	}
	source := strings.TrimSpace(body.Source)
	if source == "" {
		fail(w, http.StatusBadRequest, "invalid_model_source")
		return
	}
	resolved, _, verr := validateReadableLocalPathDirs(source, true, a.sensitiveStorageDirs()...)
	if verr != nil {
		switch {
		case errors.Is(verr, os.ErrNotExist):
			fail(w, http.StatusNotFound, "model_not_installed")
		case verr.Error() == "symlink_unsupported":
			fail(w, http.StatusBadRequest, "model_symlink_unsupported")
		case verr.Error() == "path_forbidden":
			fail(w, http.StatusForbidden, "path_forbidden")
		default:
			fail(w, http.StatusBadRequest, "invalid_model_source")
		}
		return
	}
	op, err := a.ImportModel(resolved, r.Header.Get("traceparent"))
	if err != nil {
		switch err.Error() {
		case "model_not_installed":
			fail(w, http.StatusNotFound, err.Error())
		case "model_symlink_unsupported", "model_format_unsupported":
			fail(w, http.StatusBadRequest, err.Error())
		default:
			fail(w, http.StatusInternalServerError, err.Error())
		}
		return
	}
	writeJSON(w, http.StatusAccepted, op)
}

func (a *App) ImportModel(source, trace string) (Operation, error) {
	// Lstat checks symlinks uniformly for both single GGUF files and safetensors directories (M-S18).
	info, e := os.Lstat(source)
	if e != nil {
		if os.IsNotExist(e) {
			return Operation{}, errors.New("model_not_installed")
		}
		return Operation{}, fmt.Errorf("import_failed: %w", e)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return Operation{}, errors.New("model_symlink_unsupported")
	}
	if !info.IsDir() && !strings.HasSuffix(strings.ToLower(source), ".gguf") {
		return Operation{}, errors.New("model_format_unsupported")
	}
	return a.operation("import", trace, func(ctx context.Context, id string) error {
		// Serialize imports through the shared resource queue to avoid concurrent staging races (M-S22).
		if e := a.acquireResources(ctx); e != nil {
			return e
		}
		defer a.releaseResources()

		format := "gguf"
		root := filepath.Dir(source)
		var files []string
		if info.IsDir() {
			format = "safetensors"
			root = source
			e := filepath.WalkDir(root, func(p string, d fs.DirEntry, e error) error {
				if e != nil {
					return e
				}
				if d.Type()&os.ModeSymlink != 0 {
					return errors.New("model_symlink_unsupported")
				}
				if !d.IsDir() {
					ext := strings.ToLower(filepath.Ext(p))
					if ext == ".safetensors" || ext == ".json" || ext == ".model" || ext == ".txt" || ext == ".jinja" {
						files = append(files, p)
					}
				}
				return nil
			})
			if e != nil {
				return e
			}
			for _, name := range []string{"config.json"} {
				if _, e := os.Stat(filepath.Join(root, name)); e != nil {
					return errors.New("model_support_files_missing")
				}
			}
			if _, e := os.Stat(filepath.Join(root, "tokenizer.json")); e != nil {
				if _, e = os.Stat(filepath.Join(root, "tokenizer.model")); e != nil {
					return errors.New("model_support_files_missing")
				}
			}
		} else {
			files = []string{source}
		}
		asset := catalog.Asset{ID: catalog.ModelID(source, format), Kind: "model", Name: filepath.Base(source), Format: format, Source: "local", Backend: "any"}
		var manifest []catalog.ModelFile
		hasWeight := format == "gguf"
		for _, p := range files {
			select {
			case <-ctx.Done():
				return ctx.Err()
			default:
			}
			linfo, le := os.Lstat(p)
			if le != nil {
				return le
			}
			if linfo.Mode()&os.ModeSymlink != 0 {
				return errors.New("model_symlink_unsupported")
			}
			f, e := os.Open(p)
			if e != nil {
				return e
			}
			h := sha256.New()
			n, e := io.Copy(h, f)
			f.Close()
			if e != nil {
				return e
			}
			rel, _ := filepath.Rel(root, p)
			manifest = append(manifest, catalog.ModelFile{Path: filepath.ToSlash(rel), Size: n, SHA256: hex.EncodeToString(h.Sum(nil))})
			asset.Size += n
			if strings.HasSuffix(p, ".safetensors") {
				hasWeight = true
			}
		}
		if !hasWeight {
			return errors.New("model_weights_missing")
		}
		modelsDir := a.storageDirs().Models
		if e := checkDiskSpace(modelsDir, asset.Size); e != nil {
			return e
		}
		b, _ := json.Marshal(manifest)
		sum := sha256.Sum256(b)
		asset.Version = hex.EncodeToString(sum[:])
		asset.SHA256 = asset.Version
		asset.Files = manifest
		dest := filepath.Join(modelsDir, "models", asset.ID, asset.Version)
		stage := dest + ".importing"
		_ = safefs.RemoveAll(stage)
		if e = os.MkdirAll(stage, 0700); e != nil {
			return e
		}
		succeeded := false
		defer func() {
			if !succeeded {
				_ = safefs.RemoveAll(stage)
			}
		}()
		for i, p := range files {
			select {
			case <-ctx.Done():
				return ctx.Err()
			default:
			}
			target := filepath.Join(stage, filepath.FromSlash(manifest[i].Path))
			if e = os.MkdirAll(filepath.Dir(target), 0700); e != nil {
				return e
			}
			in, e := os.Open(p)
			if e != nil {
				return e
			}
			out, e := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
			if e != nil {
				in.Close()
				return e
			}
			_, e = io.Copy(out, in)
			in.Close()
			closeErr := out.Close()
			if e != nil {
				return e
			}
			if closeErr != nil {
				return closeErr
			}
			a.changeOp(id, func(o *Operation) {
				o.Progress = int64(i + 1)
				o.Total = int64(len(files))
				o.Step = "importing"
			})
		}
		if e = verifyModelFiles(stage, manifest); e != nil {
			return e
		}
		if _, e = os.Stat(dest); e == nil {
			if verifyModelFiles(dest, manifest) == nil {
				_ = safefs.RemoveAll(stage)
			} else {
				_ = safefs.RemoveAll(dest)
				if e = safefs.Rename(stage, dest); e != nil {
					return e
				}
			}
		} else if e = safefs.Rename(stage, dest); e != nil {
			return e
		}
		succeeded = true
		if format == "gguf" {
			dest = filepath.Join(dest, filepath.Base(source))
		}
		a.mu.Lock()
		for _, in := range a.installed {
			if in.Path == dest {
				a.mu.Unlock()
				return nil
			}
		}
		a.installed = append(a.installed, Installed{asset, dest})
		a.mu.Unlock()
		return a.save()
	}), nil
}
