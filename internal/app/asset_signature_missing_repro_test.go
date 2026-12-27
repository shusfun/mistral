package app

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/catalog"
)

func TestSupplementalMissingSignatureIsDistinctAndNamed(t *testing.T) {
	origPub := UpdatePublicKey
	origSupplement := SupplementRepository
	defer func() {
		UpdatePublicKey = origPub
		SupplementRepository = origSupplement
	}()

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	UpdatePublicKey = base64.StdEncoding.EncodeToString(pub)
	SupplementRepository = "example/mistral-supplement"

	const assetName = "mistralrs-cuda-x86_64-pc-windows-msvc.zip"
	const tag = "v0.9.5"
	validZip, validSHA := buildSigTestZip(t, engineBinName(), []byte("engine-payload-v1"))
	tamperedZip, tamperedSHA := buildSigTestZip(t, engineBinName(), []byte("engine-payload-v2"))
	validSig := signDigestBase64(priv, validZip)
	baseURL := "https://github.com/" + SupplementRepository + "/releases/download/" + tag + "/"

	makeAsset := func(sha string, size int, sigURL string) catalog.Asset {
		return catalog.Asset{
			ID:           assetName,
			Name:         assetName,
			Kind:         "engine",
			Version:      tag,
			OS:           runtime.GOOS,
			Arch:         runtime.GOARCH,
			Backend:      "cuda",
			URL:          baseURL + assetName,
			SignatureURL: sigURL,
			SHA256:       sha,
			Size:         int64(size),
			Source:       "supplement",
		}
	}

	t.Run("missing_signature_url_returns_asset_signature_missing_with_asset_name", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			t.Fatalf("unexpected download request when signature URL is missing: %s", r.URL.String())
		})
		a := newSigMockApp(t, mux)
		defer a.Close()

		a.mu.Lock()
		a.operations = []Operation{{ID: "op-missing-sig", Kind: "install", AssetKind: "engine", State: "running"}}
		a.mu.Unlock()

		err := a.installResource(context.Background(), "op-missing-sig", makeAsset(validSHA, len(validZip), ""))
		if err == nil {
			t.Fatal("expected error when SignatureURL is empty, got nil")
		}
		if !strings.HasPrefix(err.Error(), "asset_signature_missing:") {
			t.Fatalf("expected error code asset_signature_missing, got: %v", err)
		}
		if !strings.Contains(err.Error(), assetName) {
			t.Fatalf("expected error to contain asset name %q, got: %v", assetName, err)
		}

		a.mu.Lock()
		op := a.operations[0]
		a.mu.Unlock()
		if op.AssetID != assetName {
			t.Fatalf("expected operation asset_id to be %q, got %q", assetName, op.AssetID)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "engines"))
	})

	t.Run("operation_persists_asset_signature_missing_and_asset_name", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			t.Fatalf("unexpected download request: %s", r.URL.String())
		})
		a := newSigMockApp(t, mux)
		defer a.Close()

		op := a.operation("install", "", func(ctx context.Context, id string) error {
			a.changeOp(id, func(o *Operation) {
				o.AssetKind = "engine"
				o.Step = "checking"
			})
			return a.installResource(ctx, id, makeAsset(validSHA, len(validZip), ""))
		})

		deadline := time.Now().Add(3 * time.Second)
		var final Operation
		for time.Now().Before(deadline) {
			a.mu.Lock()
			for _, item := range a.operations {
				if item.ID == op.ID {
					final = item
				}
			}
			a.mu.Unlock()
			if final.State != "running" {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if final.State != "failed" {
			t.Fatalf("expected failed state, got %q", final.State)
		}
		if final.Error != "asset_signature_missing" {
			t.Fatalf("expected op.Error asset_signature_missing, got %q (detail=%q)", final.Error, final.Detail)
		}
		if final.AssetID != assetName {
			t.Fatalf("expected op.AssetID %q, got %q", assetName, final.AssetID)
		}
		if !strings.Contains(final.Detail, assetName) {
			t.Fatalf("expected op.Detail to contain asset name %q, got %q", assetName, final.Detail)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "engines"))
	})

	t.Run("signature_http_404_still_returns_asset_signature_invalid", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".sig") {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_, _ = w.Write(validZip)
		})
		a := newSigMockApp(t, mux)
		defer a.Close()

		err := a.installResource(context.Background(), "op-404", makeAsset(validSHA, len(validZip), baseURL+assetName+".sig"))
		if err == nil || !strings.HasPrefix(err.Error(), "asset_signature_invalid:") {
			t.Fatalf("expected asset_signature_invalid on signature 404, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "engines"))
	})

	t.Run("tampered_1_byte_still_returns_asset_signature_invalid", func(t *testing.T) {
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".sig") {
				_, _ = w.Write([]byte(validSig))
				return
			}
			_, _ = w.Write(tamperedZip)
		})
		a := newSigMockApp(t, mux)
		defer a.Close()

		err := a.installResource(context.Background(), "op-tampered", makeAsset(tamperedSHA, len(tamperedZip), baseURL+assetName+".sig"))
		if err == nil || !strings.HasPrefix(err.Error(), "asset_signature_invalid:") {
			t.Fatalf("expected asset_signature_invalid on tampered asset, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "engines"))
	})
}
