package update

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
)

type Asset struct {
	OS     string `json:"os"`
	Arch   string `json:"arch"`
	Kind   string `json:"kind"`
	URL    string `json:"url"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

const ReleaseEpoch = 1

type Manifest struct {
	Version      string  `json:"version"`
	ReleaseEpoch int     `json:"release_epoch,omitempty"`
	MinVersion   string  `json:"min_version,omitempty"`
	PublishedAt  string  `json:"published_at,omitempty"`
	ExpiresAt    string  `json:"expires_at,omitempty"`
	Notes        string  `json:"notes"`
	Assets       []Asset `json:"assets"`
}

func IsNewer(current, next string) bool {
	parse := func(s string) ([3]int, string, bool) {
		var parts [3]int
		s = strings.TrimPrefix(s, "v")
		v, pre, _ := strings.Cut(s, "-")
		items := strings.Split(v, ".")
		if len(items) != 3 {
			return parts, pre, false
		}
		for i, x := range items {
			n, e := strconv.Atoi(x)
			if e != nil || n < 0 {
				return parts, pre, false
			}
			parts[i] = n
		}
		return parts, pre, true
	}
	c, cp, ok := parse(current)
	n, np, nok := parse(next)
	if !ok || !nok {
		return false
	}
	for i := range c {
		if n[i] != c[i] {
			return n[i] > c[i]
		}
	}
	return cp != "" && np == ""
}

func Verify(path, want string) error {
	f, e := os.Open(path)
	if e != nil {
		return e
	}
	defer f.Close()
	h := sha256.New()
	if _, e = io.Copy(h, f); e != nil {
		return e
	}
	if hex.EncodeToString(h.Sum(nil)) != strings.TrimPrefix(strings.ToLower(want), "sha256:") {
		return errors.New("digest_mismatch")
	}
	return nil
}
func FetchManifest(ctx context.Context, client *http.Client, raw string) (Manifest, error) {
	b, e := get(ctx, client, raw, 4<<20)
	if e != nil {
		return Manifest{}, e
	}
	var m Manifest
	e = json.Unmarshal(b, &m)
	if e == nil && m.Version == "" {
		e = errors.New("manifest_invalid")
	}
	return m, e
}
func FetchSigned(ctx context.Context, client *http.Client, raw, key string) (Manifest, error) {
	if !strings.HasPrefix(raw, "https://") {
		return Manifest{}, errors.New("https_required")
	}
	pub, e := base64.StdEncoding.DecodeString(key)
	if e != nil || len(pub) != ed25519.PublicKeySize {
		return Manifest{}, errors.New("update_key_unconfigured")
	}
	b, e := get(ctx, client, raw, 4<<20)
	if e != nil {
		return Manifest{}, e
	}
	sig, e := get(ctx, client, raw+".sig", 4096)
	if e != nil {
		return Manifest{}, e
	}
	signature, e := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sig)))
	Phase(ctx, "verifying", sourceHost(raw))
	if e != nil || !ed25519.Verify(pub, b, signature) {
		return Manifest{}, errors.New("update_signature_invalid")
	}
	var m Manifest
	if e = json.Unmarshal(b, &m); e != nil {
		return m, e
	}
	if m.Version == "" || strings.ContainsAny(m.Version, "/\\:") {
		return m, errors.New("version_invalid")
	}
	if m.ExpiresAt != "" {
		exp, e := time.Parse(time.RFC3339, m.ExpiresAt)
		if e != nil {
			return m, errors.New("manifest_invalid")
		}
		if time.Now().After(exp) {
			return m, errors.New("manifest_expired")
		}
	}
	if m.MinVersion != "" && IsNewer(m.Version, m.MinVersion) {
		return m, errors.New("manifest_invalid")
	}
	for _, a := range m.Assets {
		if !strings.HasPrefix(a.URL, "https://github.com/") || len(a.SHA256) != 64 || a.Size <= 0 {
			return m, errors.New("update_asset_invalid")
		}
	}
	return m, nil
}

// VerifyFileSignature verifies an Ed25519 base64 signature over the SHA-256 digest of filePath (M-S08).
func VerifyFileSignature(filePath string, sigBytes []byte, base64PubKey string) error {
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
func get(ctx context.Context, c *http.Client, raw string, n int64) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if c == nil {
		c = &http.Client{Timeout: 30 * time.Second}
	}
	req, e := http.NewRequestWithContext(ctx, "GET", raw, nil)
	if e != nil {
		return nil, e
	}
	if trace := Trace(ctx); trace != "" {
		req.Header.Set("traceparent", trace)
	}
	resp, e := c.Do(req)
	if e != nil {
		return nil, e
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, metadataStatusError(resp.StatusCode)
	}
	b, e := io.ReadAll(io.LimitReader(resp.Body, n+1))
	if int64(len(b)) > n {
		return nil, errors.New("metadata_too_large")
	}
	return b, e
}
func Stage(path, version, root string) (string, error) {
	if version == "" || strings.ContainsAny(version, "/\\:") {
		return "", errors.New("version_invalid")
	}
	dir := filepath.Join(root, "versions", version)
	if e := os.MkdirAll(dir, 0700); e != nil {
		return "", e
	}
	dest := filepath.Join(dir, filepath.Base(path))
	return dest, safefs.Rename(path, dest)
}
