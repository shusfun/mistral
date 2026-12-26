package app

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/shusfun/mistral/internal/catalog"
	"github.com/shusfun/mistral/internal/update"
)

type sigMockRoundTripFunc func(*http.Request) (*http.Response, error)

func (f sigMockRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func buildSigTestZip(t *testing.T, name string, payload []byte) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	data := buf.Bytes()
	sum := sha256.Sum256(data)
	return data, hex.EncodeToString(sum[:])
}

func signDigestBase64(priv ed25519.PrivateKey, data []byte) string {
	sum := sha256.Sum256(data)
	return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, sum[:]))
}

func engineBinName() string {
	if runtime.GOOS == "windows" {
		return "mistralrs.exe"
	}
	return "mistralrs"
}

func assertDirEmptyOrMissing(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return
		}
		t.Fatalf("readdir %s: %v", dir, err)
	}
	if len(entries) > 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("expected %s to have no persisted files, found: %v", dir, names)
	}
}

func newSigMockApp(t *testing.T, handler http.Handler) *App {
	t.Helper()
	a := fixtureApp(t)
	rt := sigMockRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		resp := rec.Result()
		resp.Request = req
		return resp, nil
	})
	mockClient := &http.Client{Transport: rt}
	a.client = mockClient
	a.catalog.HTTP = mockClient
	origTransport := http.DefaultTransport
	http.DefaultTransport = rt
	t.Cleanup(func() {
		http.DefaultTransport = origTransport
	})
	return a
}

func makeOCRReleaseJSON(repo, assetName string, archive []byte, shaHex string, includeSig bool) []byte {
	base := "https://github.com/" + repo + "/releases/download/" + ocrReleaseTag + "/"
	assets := []map[string]any{
		{
			"name":                 assetName,
			"size":                 len(archive),
			"digest":               "sha256:" + shaHex,
			"browser_download_url": base + assetName,
		},
	}
	if includeSig {
		assets = append(assets, map[string]any{
			"name":                 assetName + ".sig",
			"size":                 128,
			"browser_download_url": base + assetName + ".sig",
		})
	}
	b, _ := json.Marshal(map[string]any{
		"tag_name": ocrReleaseTag,
		"assets":   assets,
	})
	return b
}

func TestSupplementalDownloadRequiresValidSignature(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("zip archive OCR fixture targets windows/amd64")
	}
	origPub := UpdatePublicKey
	origSupplement := SupplementRepository
	defer func() {
		UpdatePublicKey = origPub
		SupplementRepository = origSupplement
	}()

	pubA, privA, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	_, privB, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pubAB64 := base64.StdEncoding.EncodeToString(pubA)

	const testRepo = "example/mistral-supplement"
	const testEngineName = "mistralrs-cpu-x86_64-pc-windows-msvc.zip"
	const testEngineTag = "v0.9.9"
	ocrAssetName, err := ocrArchiveAssetName()
	if err != nil {
		t.Fatal(err)
	}

	validZip, validSHA := buildSigTestZip(t, engineBinName(), []byte("binary-payload-v1"))
	tamperedZip, tamperedSHA := buildSigTestZip(t, engineBinName(), []byte("binary-payload-v2"))
	validSig := signDigestBase64(privA, validZip)
	wrongKeySig := signDigestBase64(privB, validZip)

	makeEngineAsset := func(sha string, size int, sigURL string) catalog.Asset {
		base := "https://github.com/" + testRepo + "/releases/download/" + testEngineTag + "/"
		return catalog.Asset{
			ID:           testEngineName,
			Name:         testEngineName,
			Kind:         "engine",
			Version:      testEngineTag,
			OS:           runtime.GOOS,
			Arch:         runtime.GOARCH,
			Backend:      "cpu",
			URL:          base + testEngineName,
			SignatureURL: sigURL,
			SHA256:       sha,
			Size:         int64(size),
			Source:       "supplement",
		}
	}

	engineSigURL := "https://github.com/" + testRepo + "/releases/download/" + testEngineTag + "/" + testEngineName + ".sig"

	t.Run("positive_engine_valid_signature", func(t *testing.T) {
		UpdatePublicKey = pubAB64
		SupplementRepository = testRepo
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".sig") {
				_, _ = w.Write([]byte(validSig + "\n"))
				return
			}
			_, _ = w.Write(validZip)
		})
		a := newSigMockApp(t, mux)
		defer a.Close()
		if err := a.installResource(context.Background(), "op-eng-ok", makeEngineAsset(validSHA, len(validZip), engineSigURL)); err != nil {
			t.Fatalf("expected valid signed engine to install, got: %v", err)
		}
		found := false
		for _, in := range a.installedSnapshot() {
			if in.ID == testEngineName && in.Version == testEngineTag {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected installed engine %s %s in snapshot: %+v", testEngineName, testEngineTag, a.installedSnapshot())
		}
	})

	t.Run("positive_ocr_valid_signature", func(t *testing.T) {
		UpdatePublicKey = pubAB64
		SupplementRepository = testRepo
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Host, "api.github.com"):
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write(makeOCRReleaseJSON(testRepo, ocrAssetName, validZip, validSHA, true))
			case strings.HasSuffix(r.URL.Path, ".sig"):
				_, _ = w.Write([]byte(validSig + "\n"))
			default:
				_, _ = w.Write(validZip)
			}
		})
		a := newSigMockApp(t, mux)
		defer a.Close()
		a.mu.Lock()
		a.operations = []Operation{{ID: "op-ocr-ok", Kind: "ocr_install", State: "running"}}
		a.mu.Unlock()
		if err := a.installOCRBundle(context.Background(), "op-ocr-ok"); err != nil {
			t.Fatalf("expected valid signed OCR bundle to install, got: %v", err)
		}
		workerPath := filepath.Join(a.ensureOCRSupervisor().dir, "ocr_worker.py")
		if _, err := os.Stat(workerPath); err != nil {
			t.Fatalf("expected installed ocr_worker.py, got: %v", err)
		}
	})

	t.Run("negative_engine_no_public_key", func(t *testing.T) {
		UpdatePublicKey = ""
		SupplementRepository = testRepo
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".sig") {
				_, _ = w.Write([]byte(validSig))
				return
			}
			_, _ = w.Write(validZip)
		})
		a := newSigMockApp(t, mux)
		defer a.Close()
		err := a.installResource(context.Background(), "op-eng-nokey", makeEngineAsset(validSHA, len(validZip), engineSigURL))
		if err == nil || !strings.Contains(err.Error(), "update_key_unconfigured") {
			t.Fatalf("expected update_key_unconfigured when UPDATE_PUBLIC_KEY is empty, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "engines"))
	})

	t.Run("negative_ocr_no_public_key", func(t *testing.T) {
		UpdatePublicKey = ""
		SupplementRepository = testRepo
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Host, "api.github.com"):
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write(makeOCRReleaseJSON(testRepo, ocrAssetName, validZip, validSHA, true))
			case strings.HasSuffix(r.URL.Path, ".sig"):
				_, _ = w.Write([]byte(validSig))
			default:
				_, _ = w.Write(validZip)
			}
		})
		a := newSigMockApp(t, mux)
		defer a.Close()
		a.mu.Lock()
		a.operations = []Operation{{ID: "op-ocr-nokey", Kind: "ocr_install", State: "running"}}
		a.mu.Unlock()
		err := a.installOCRBundle(context.Background(), "op-ocr-nokey")
		if err == nil || !strings.Contains(err.Error(), "update_key_unconfigured") {
			t.Fatalf("expected update_key_unconfigured when UPDATE_PUBLIC_KEY is empty, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, a.ensureOCRSupervisor().dir)
	})

	t.Run("negative_engine_missing_signature_url", func(t *testing.T) {
		UpdatePublicKey = pubAB64
		SupplementRepository = testRepo
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write(validZip)
		})
		a := newSigMockApp(t, mux)
		defer a.Close()
		err := a.installResource(context.Background(), "op-eng-nosig", makeEngineAsset(validSHA, len(validZip), ""))
		if err == nil || !strings.Contains(err.Error(), "asset_signature_invalid") {
			t.Fatalf("expected asset_signature_invalid when signature URL is missing, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "engines"))
	})

	t.Run("negative_engine_signature_http_404", func(t *testing.T) {
		UpdatePublicKey = pubAB64
		SupplementRepository = testRepo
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
		err := a.installResource(context.Background(), "op-eng-404", makeEngineAsset(validSHA, len(validZip), engineSigURL))
		if err == nil || !strings.Contains(err.Error(), "asset_signature_invalid") {
			t.Fatalf("expected asset_signature_invalid on signature 404, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "engines"))
	})

	t.Run("negative_ocr_signature_http_404", func(t *testing.T) {
		UpdatePublicKey = pubAB64
		SupplementRepository = testRepo
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Host, "api.github.com"):
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write(makeOCRReleaseJSON(testRepo, ocrAssetName, validZip, validSHA, true))
			case strings.HasSuffix(r.URL.Path, ".sig"):
				w.WriteHeader(http.StatusNotFound)
			default:
				_, _ = w.Write(validZip)
			}
		})
		a := newSigMockApp(t, mux)
		defer a.Close()
		a.mu.Lock()
		a.operations = []Operation{{ID: "op-ocr-404", Kind: "ocr_install", State: "running"}}
		a.mu.Unlock()
		err := a.installOCRBundle(context.Background(), "op-ocr-404")
		if err == nil || !strings.Contains(err.Error(), "asset_signature_invalid") {
			t.Fatalf("expected asset_signature_invalid on signature 404, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, a.ensureOCRSupervisor().dir)
	})

	t.Run("negative_engine_tampered_1_byte", func(t *testing.T) {
		UpdatePublicKey = pubAB64
		SupplementRepository = testRepo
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
		err := a.installResource(context.Background(), "op-eng-tamper", makeEngineAsset(tamperedSHA, len(tamperedZip), engineSigURL))
		if err == nil || !strings.Contains(err.Error(), "asset_signature_invalid") {
			t.Fatalf("expected asset_signature_invalid on 1-byte tampered engine, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "engines"))
	})

	t.Run("negative_ocr_tampered_1_byte", func(t *testing.T) {
		UpdatePublicKey = pubAB64
		SupplementRepository = testRepo
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Host, "api.github.com"):
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write(makeOCRReleaseJSON(testRepo, ocrAssetName, tamperedZip, tamperedSHA, true))
			case strings.HasSuffix(r.URL.Path, ".sig"):
				_, _ = w.Write([]byte(validSig))
			default:
				_, _ = w.Write(tamperedZip)
			}
		})
		a := newSigMockApp(t, mux)
		defer a.Close()
		a.mu.Lock()
		a.operations = []Operation{{ID: "op-ocr-tamper", Kind: "ocr_install", State: "running"}}
		a.mu.Unlock()
		err := a.installOCRBundle(context.Background(), "op-ocr-tamper")
		if err == nil || !strings.Contains(err.Error(), "asset_signature_invalid") {
			t.Fatalf("expected asset_signature_invalid on 1-byte tampered OCR archive, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, a.ensureOCRSupervisor().dir)
	})

	t.Run("negative_engine_wrong_signing_key", func(t *testing.T) {
		UpdatePublicKey = pubAB64
		SupplementRepository = testRepo
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, ".sig") {
				_, _ = w.Write([]byte(wrongKeySig))
				return
			}
			_, _ = w.Write(validZip)
		})
		a := newSigMockApp(t, mux)
		defer a.Close()
		err := a.installResource(context.Background(), "op-eng-wrongkey", makeEngineAsset(validSHA, len(validZip), engineSigURL))
		if err == nil || !strings.Contains(err.Error(), "asset_signature_invalid") {
			t.Fatalf("expected asset_signature_invalid for wrong signing key, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "engines"))
	})

	t.Run("negative_ocr_wrong_signing_key", func(t *testing.T) {
		UpdatePublicKey = pubAB64
		SupplementRepository = testRepo
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.Contains(r.URL.Host, "api.github.com"):
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write(makeOCRReleaseJSON(testRepo, ocrAssetName, validZip, validSHA, true))
			case strings.HasSuffix(r.URL.Path, ".sig"):
				_, _ = w.Write([]byte(wrongKeySig))
			default:
				_, _ = w.Write(validZip)
			}
		})
		a := newSigMockApp(t, mux)
		defer a.Close()
		a.mu.Lock()
		a.operations = []Operation{{ID: "op-ocr-wrongkey", Kind: "ocr_install", State: "running"}}
		a.mu.Unlock()
		err := a.installOCRBundle(context.Background(), "op-ocr-wrongkey")
		if err == nil || !strings.Contains(err.Error(), "asset_signature_invalid") {
			t.Fatalf("expected asset_signature_invalid for wrong signing key, got: %v", err)
		}
		assertDirEmptyOrMissing(t, filepath.Join(a.dataDir, "downloads"))
		assertDirEmptyOrMissing(t, a.ensureOCRSupervisor().dir)
	})

	t.Run("real_release_pubkey_verifies_v0212_fixture_and_rejects_berth_root", func(t *testing.T) {
		const officialBerthRootPubKey = "9krUqPngIbbmnxwTCg3UC9pp2AkuzelVbLbc8PCIU1o="
		keyBytes, err := os.ReadFile(filepath.Join("..", "..", "berth", "update-public-key.txt"))
		if err != nil {
			t.Fatalf("read berth/update-public-key.txt: %v", err)
		}
		releasePubKeyB64 := strings.TrimSpace(string(keyBytes))
		releasePub, err := base64.StdEncoding.DecodeString(releasePubKeyB64)
		if err != nil || len(releasePub) != ed25519.PublicKeySize {
			t.Fatalf("invalid release public key: len=%d err=%v", len(releasePub), err)
		}
		berthPub, err := base64.StdEncoding.DecodeString(officialBerthRootPubKey)
		if err != nil || len(berthPub) != ed25519.PublicKeySize {
			t.Fatalf("invalid berth root public key fixture: len=%d err=%v", len(berthPub), err)
		}

		sumsData, err := os.ReadFile(filepath.Join("..", "update", "testdata", "v0.2.12", "SHA256SUMS"))
		if err != nil {
			t.Fatalf("read v0.2.12 SHA256SUMS: %v", err)
		}
		sigRaw, err := os.ReadFile(filepath.Join("..", "update", "testdata", "v0.2.12", "SHA256SUMS.sig"))
		if err != nil {
			t.Fatalf("read v0.2.12 SHA256SUMS.sig: %v", err)
		}
		sigBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sigRaw)))
		if err != nil || len(sigBytes) != ed25519.SignatureSize {
			t.Fatalf("invalid v0.2.12 signature: len=%d err=%v", len(sigBytes), err)
		}

		if !ed25519.Verify(ed25519.PublicKey(releasePub), sumsData, sigBytes) {
			t.Fatalf("mistral release pubkey %s failed to verify real v0.2.12 SHA256SUMS.sig", releasePubKeyB64)
		}
		if ed25519.Verify(ed25519.PublicKey(berthPub), sumsData, sigBytes) {
			t.Fatalf("Berth root pubkey must not verify real mistral v0.2.12 SHA256SUMS.sig")
		}
		if err := validateSupplementalSigningKey(releasePubKeyB64); err != nil {
			t.Fatalf("validateSupplementalSigningKey rejected release pubkey: %v", err)
		}

		tmp := filepath.Join(t.TempDir(), "sample.zip")
		if err := os.WriteFile(tmp, validZip, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := update.VerifyFileSignature(tmp, []byte(validSig), releasePubKeyB64); err == nil || err.Error() != "asset_signature_invalid" {
			t.Fatalf("expected mistral release pubkey to reject ephemeral test sig with asset_signature_invalid, got: %v", err)
		}
	})
}
