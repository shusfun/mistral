//go:build ignore

// Generates sidecar RPC routes, Berth plugin manifest sidecar declarations, and
// frontend contract types from internal/app/route_contract*.go + shared/translation-rules.json.
// Usage: go run ./scripts/gen_sidecar_contract.go [--check]
package main

import (
	"bytes"
	"flag"
	"fmt"
	"os"
	"path/filepath"

	"github.com/shusfun/mistral/internal/app"
)

type genTarget struct {
	relPath string
	content []byte
}

func main() {
	checkOnly := flag.Bool("check", false, "verify generated files are up to date without writing")
	flag.Parse()

	root, err := findRepoRoot()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	rulesPath := filepath.Join(root, "shared", "translation-rules.json")
	rulesJSON, err := os.ReadFile(rulesPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read %s: %v\n", rulesPath, err)
		os.Exit(1)
	}

	manifestPath := filepath.Join(root, "berth", "berth-plugin.json")
	manifestRaw, err := os.ReadFile(manifestPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "read %s: %v\n", manifestPath, err)
		os.Exit(1)
	}

	routesGo, err := app.RenderSidecarRoutesGo()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	manifestOut, err := app.RenderManifestSidecarJSON(manifestRaw)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	berthUITS, err := app.RenderBerthUIContractTS(rulesJSON)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	sharedTS, err := app.RenderSharedDomainContractTS(rulesJSON)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	targets := []genTarget{
		{relPath: "cmd/berth-sidecar/routes.gen.go", content: routesGo},
		{relPath: "berth/berth-plugin.json", content: manifestOut},
		{relPath: "berth/ui/src/contract.gen.ts", content: berthUITS},
		{relPath: "shared/domain-contract.gen.ts", content: sharedTS},
	}

	var drifted []string
	for _, tgt := range targets {
		abs := filepath.Join(root, filepath.FromSlash(tgt.relPath))
		existing, readErr := os.ReadFile(abs)
		if readErr == nil && bytes.Equal(existing, tgt.content) {
			continue
		}
		if *checkOnly {
			drifted = append(drifted, tgt.relPath)
			continue
		}
		if err := os.WriteFile(abs, tgt.content, 0644); err != nil {
			fmt.Fprintf(os.Stderr, "write %s: %v\n", tgt.relPath, err)
			os.Exit(1)
		}
		fmt.Printf("updated %s\n", tgt.relPath)
	}

	if *checkOnly && len(drifted) > 0 {
		fmt.Fprintf(os.Stderr, "generated contract files are out of sync: %v\nrun: go run ./scripts/gen_sidecar_contract.go\n", drifted)
		os.Exit(1)
	}
}

func findRepoRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("go.mod not found above working directory")
		}
		dir = parent
	}
}
