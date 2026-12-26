package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"github.com/klauspost/compress/zstd"
	"github.com/shusfun/mistral/internal/update"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "prepare":
			if e := runPrepare(os.Args[2:], os.Stdout, os.Stderr); e != nil {
				fmt.Fprintln(os.Stderr, e)
				os.Exit(1)
			}
			return
		case "verify":
			if e := runVerify(os.Args[2:], os.Stdout, os.Stderr); e != nil {
				fmt.Fprintln(os.Stderr, e)
				os.Exit(1)
			}
			return
		}
	}
	dir := flag.String("dir", "dist", "artifact directory")
	version := flag.String("version", "", "release tag")
	repo := flag.String("repository", "", "owner/repository")
	goos := flag.String("os", "", "package one target")
	arch := flag.String("arch", "", "amd64 or arm64")
	platforms := flag.String("platforms", strings.Join(allPlatforms, ","), "comma-separated os/arch targets included in the manifest")
	notesFile := flag.String("notes-file", defaultNotesFile, "markdown release notes file")
	minVersion := flag.String("min-version", defaultMinVersion, "minimum supported version for the manifest")
	flag.Parse()
	var e error
	if *goos != "" {
		e = pack(*dir, *goos, *arch)
	} else {
		e = manifestFor(*dir, *version, *repo, strings.Split(*platforms, ","), *notesFile, *minVersion)
	}
	if e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
func pack(dir, goos, arch string) error {
	if err := packWails(dir, goos, arch); err != nil {
		return err
	}
	label := "x64"
	if arch == "arm64" {
		label = "arm64"
	} else if arch != "amd64" {
		return fmt.Errorf("unsupported arch")
	}
	if goos == "windows" && arch == "amd64" {
		f, e := os.Create(filepath.Join(dir, "mistral-windows-x64.update.zip"))
		if e != nil {
			return e
		}
		defer f.Close()
		w := zip.NewWriter(f)
		for _, name := range []string{"mistral.exe", "mistral-updater.exe", "mistralctl.exe"} {
			b, e := os.ReadFile(filepath.Join(dir, name))
			if e != nil {
				return e
			}
			out, e := w.Create(name)
			if e != nil {
				return e
			}
			if _, e = out.Write(b); e != nil {
				return e
			}
		}
		return w.Close()
	}
	if goos != "darwin" {
		return fmt.Errorf("unsupported platform")
	}
	f, e := os.Create(filepath.Join(dir, "mistral-macos-"+label+".update.tar.zst"))
	if e != nil {
		return e
	}
	defer f.Close()
	z, e := zstd.NewWriter(f)
	if e != nil {
		return e
	}
	defer z.Close()
	w := tar.NewWriter(z)
	for _, name := range []string{"mistral.app", "mistral-updater"} {
		e = filepath.Walk(filepath.Join(dir, name), func(path string, info os.FileInfo, e error) error {
			if e != nil {
				return e
			}
			if !info.Mode().IsRegular() && !info.IsDir() {
				return fmt.Errorf("unsupported link: %s", path)
			}
			h, e := tar.FileInfoHeader(info, "")
			if e != nil {
				return e
			}
			h.Name, _ = filepath.Rel(dir, path)
			h.Name = filepath.ToSlash(h.Name)
			if e = w.WriteHeader(h); e != nil {
				return e
			}
			if info.IsDir() {
				return nil
			}
			in, e := os.Open(path)
			if e != nil {
				return e
			}
			defer in.Close()
			_, e = io.Copy(w, in)
			return e
		})
		if e != nil {
			return e
		}
	}
	return w.Close()
}

type platformTarget struct {
	os, arch, install, asset, wails string
}

var allPlatforms = []string{"windows/amd64", "darwin/amd64", "darwin/arm64"}

var knownPlatforms = map[string]platformTarget{
	"windows/amd64": {"windows", "amd64", "mistral-windows-x64-setup.exe", "mistral-windows-x64.update.zip", "mistral-windows-x64.wails.update.zip"},
	"darwin/amd64":  {"darwin", "amd64", "mistral-macos-x64.dmg", "mistral-macos-x64.update.tar.zst", "mistral-macos-x64.update.tar.gz"},
	"darwin/arm64":  {"darwin", "arm64", "mistral-macos-arm64.dmg", "mistral-macos-arm64.update.tar.zst", "mistral-macos-arm64.update.tar.gz"},
}

func manifest(dir, version, repo, notesFile, minVersion string) error {
	return manifestFor(dir, version, repo, allPlatforms, notesFile, minVersion)
}

// manifestFor writes the signed manifest for exactly the listed platforms; a listed platform with a missing file is an error.
func manifestFor(dir, version, repo string, platforms []string, notesFile, minVersion string) error {
	if version == "" || strings.ContainsAny(version, "/\\:") || len(strings.Split(repo, "/")) != 2 {
		return fmt.Errorf("version and repository required")
	}
	if err := validateMinVersion(version, minVersion); err != nil {
		return err
	}
	if notesFile == "" {
		return fmt.Errorf("notes-file is required")
	}
	notesRaw, err := os.ReadFile(notesFile)
	if err != nil {
		return fmt.Errorf("read notes-file %s: %w", notesFile, err)
	}
	notes, err := extractReleaseNotes(string(notesRaw), version)
	if err != nil {
		return err
	}
	key, e := base64.StdEncoding.DecodeString(os.Getenv("UPDATE_SIGNING_KEY"))
	if e != nil || len(key) != ed25519.PrivateKeySize {
		return fmt.Errorf("UPDATE_SIGNING_KEY must be a base64 Ed25519 private key")
	}
	public := base64.StdEncoding.EncodeToString(ed25519.PrivateKey(key).Public().(ed25519.PublicKey))
	if public != os.Getenv("UPDATE_PUBLIC_KEY") {
		return fmt.Errorf("UPDATE_PUBLIC_KEY does not match signing key")
	}
	now := time.Now().UTC()
	m := update.Manifest{
		Version:      version,
		ReleaseEpoch: update.ReleaseEpoch,
		MinVersion:   minVersion,
		PublishedAt:  now.Format(time.RFC3339),
		ExpiresAt:    now.AddDate(1, 0, 0).Format(time.RFC3339),
		Notes:        notes,
	}
	var sums []string
	var targets []platformTarget
	for _, p := range platforms {
		t, ok := knownPlatforms[strings.TrimSpace(p)]
		if !ok {
			return fmt.Errorf("unknown platform %q", p)
		}
		targets = append(targets, t)
	}
	if len(targets) == 0 {
		return fmt.Errorf("no platforms")
	}
	for _, t := range targets {
		for _, name := range []string{t.install, t.asset} {
			f, e := os.Open(filepath.Join(dir, name))
			if e != nil {
				return e
			}
			h := sha256.New()
			n, e := io.Copy(h, f)
			f.Close()
			if e != nil {
				return e
			}
			sum := hex.EncodeToString(h.Sum(nil))
			sums = append(sums, sum+"  "+name)
			if name == t.asset {
				m.Assets = append(m.Assets, update.Asset{OS: t.os, Arch: t.arch, Kind: "update", URL: "https://github.com/" + repo + "/releases/download/" + version + "/" + name, SHA256: sum, Size: n})
			}
		}
	}
	for i := range targets {
		name := targets[i].wails
		f, e := os.Open(filepath.Join(dir, name))
		if e != nil {
			return e
		}
		h := sha256.New()
		n, copyErr := io.Copy(h, f)
		f.Close()
		if copyErr != nil {
			return copyErr
		}
		digest := h.Sum(nil)
		m.Assets = append(m.Assets, update.Asset{OS: targets[i].os, Arch: targets[i].arch, Kind: "wails-update", URL: "https://github.com/" + repo + "/releases/download/" + version + "/" + name, SHA256: hex.EncodeToString(digest), Size: n})
		sums = append(sums, hex.EncodeToString(digest)+"  "+name)
		sig := base64.StdEncoding.EncodeToString(ed25519.Sign(key, digest)) + "\n"
		if e = os.WriteFile(filepath.Join(dir, name+".sig"), []byte(sig), 0644); e != nil {
			return e
		}
	}
	b, e := json.MarshalIndent(m, "", "  ")
	if e != nil {
		return e
	}
	sort.Strings(sums)
	for name, data := range map[string][]byte{"release-manifest.json": append(b, '\n'), "SHA256SUMS": []byte(strings.Join(sums, "\n") + "\n")} {
		if e = os.WriteFile(filepath.Join(dir, name), data, 0644); e != nil {
			return e
		}
		sig := base64.StdEncoding.EncodeToString(ed25519.Sign(key, data)) + "\n"
		if e = os.WriteFile(filepath.Join(dir, name+".sig"), []byte(sig), 0644); e != nil {
			return e
		}
	}
	return nil
}

func packWails(dir, goos, arch string) error {
	if goos == "windows" && arch == "amd64" {
		f, e := os.Create(filepath.Join(dir, "mistral-windows-x64.wails.update.zip"))
		if e != nil {
			return e
		}
		defer f.Close()
		w := zip.NewWriter(f)
		out, e := w.Create("mistral.exe")
		if e != nil {
			return e
		}
		in, e := os.Open(filepath.Join(dir, "mistral.exe"))
		if e != nil {
			return e
		}
		defer in.Close()
		if _, e = io.Copy(out, in); e != nil {
			return e
		}
		return w.Close()
	}
	if goos != "darwin" || (arch != "amd64" && arch != "arm64") {
		return fmt.Errorf("unsupported platform")
	}
	label := "x64"
	if arch == "arm64" {
		label = "arm64"
	}
	f, e := os.Create(filepath.Join(dir, "mistral-macos-"+label+".update.tar.gz"))
	if e != nil {
		return e
	}
	defer f.Close()
	z := gzip.NewWriter(f)
	w := tar.NewWriter(z)
	root := filepath.Join(dir, "mistral.app")
	e = filepath.Walk(root, func(p string, info os.FileInfo, e error) error {
		if e != nil {
			return e
		}
		link := ""
		if info.Mode()&os.ModeSymlink != 0 {
			link, e = os.Readlink(p)
			if e != nil {
				return e
			}
		}
		h, e := tar.FileInfoHeader(info, link)
		if e != nil {
			return e
		}
		rel, _ := filepath.Rel(dir, p)
		h.Name = filepath.ToSlash(rel)
		if e = w.WriteHeader(h); e != nil {
			return e
		}
		if info.Mode().IsRegular() {
			in, e := os.Open(p)
			if e != nil {
				return e
			}
			defer in.Close()
			_, e = io.Copy(w, in)
			return e
		}
		return nil
	})
	if e != nil {
		return e
	}
	if e = w.Close(); e != nil {
		return e
	}
	return z.Close()
}
