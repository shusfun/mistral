package app

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/shusfun/mistral/internal/catalog"
)

func TestBackendAutoSelectionCases(t *testing.T) {
	installed := []Installed{
		{Asset: catalog.Asset{Kind: "engine", ID: "eng-cuda", Backend: "cuda"}, Path: "/engines/cuda/mistralrs"},
		{Asset: catalog.Asset{Kind: "engine", ID: "eng-metal", Backend: "metal"}, Path: "/engines/metal/mistralrs"},
		{Asset: catalog.Asset{Kind: "engine", ID: "eng-cpu", Backend: "cpu"}, Path: "/engines/cpu/mistralrs"},
	}
	safetensorsModel := Installed{
		Asset: catalog.Asset{Kind: "model", ID: "HY-MT-1.8B", Format: "safetensors", Size: 4 << 30}, // 4 GiB
		Path:  "/models/hy-mt",
	}

	t.Run("high_vram_cuda", func(t *testing.T) {
		dev := Device{
			CUDA: true,
			GPUs: []GPU{{Name: "NVIDIA GeForce RTX 4070", Driver: "551.86", Total: 12 << 30, Available: 10952166605}}, // ~10.2 GiB
		}
		dec, path, tuning := selectBackendAuto(dev, safetensorsModel, Tuning{}, installed, "")
		if dec.Backend != "cuda" || path != "/engines/cuda/mistralrs" {
			t.Fatalf("expected cuda engine, got backend=%q path=%q (%+v)", dec.Backend, path, dec)
		}
		if dec.Downgraded {
			t.Fatalf("expected no downgrade on high VRAM, got %+v", dec)
		}
		if dec.Quant != "Q6K" || tuning.ISQ != "Q6K" {
			t.Fatalf("expected Q6K on high VRAM, got quant=%q tuning=%+v", dec.Quant, tuning)
		}
		if !strings.Contains(dec.Reason, "RTX 4070") || !strings.Contains(dec.Reason, "10.2 GB") || !strings.Contains(dec.Reason, "CUDA") {
			t.Fatalf("reason missing hardware explanation: %q", dec.Reason)
		}
	})

	t.Run("low_vram_downgrade", func(t *testing.T) {
		// For 4 GiB safetensors (overhead = quantized_weight/4 + 384 MiB):
		// Q6K ≈ 2.875 GiB (3,087,007,744 B); Q4K ≈ 2.042 GiB (2,192,223,232 B); Q2K ≈ 1.375 GiB.
		dev := Device{
			CUDA: true,
			GPUs: []GPU{{Name: "NVIDIA GeForce RTX 3050", Driver: "551.86", Total: 4 << 30, Available: 2500 << 20}}, // ~2.44 GiB
		}
		dec, path, tuning := selectBackendAuto(dev, safetensorsModel, Tuning{}, installed, "")
		if dec.Backend != "cuda" || path != "/engines/cuda/mistralrs" {
			t.Fatalf("expected cuda with downgrade, got backend=%q path=%q (%+v)", dec.Backend, path, dec)
		}
		if !dec.Downgraded || dec.Quant != "Q4K" || tuning.ISQ != "Q4K" {
			t.Fatalf("expected downgrade to Q4K, got %+v tuning=%+v", dec, tuning)
		}
		if !strings.Contains(dec.Reason, "降档") || !strings.Contains(dec.Reason, "Q4K") {
			t.Fatalf("reason should explain downgrade: %q", dec.Reason)
		}
	})

	t.Run("very_low_vram_cpu_fallback", func(t *testing.T) {
		dev := Device{
			CUDA: true,
			GPUs: []GPU{{Name: "GTX 1050", Driver: "535.00", Total: 2 << 30, Available: 1200 << 20}},
		}
		dec, path, _ := selectBackendAuto(dev, safetensorsModel, Tuning{}, installed, "")
		if dec.Backend != "cpu" || path != "/engines/cpu/mistralrs" || !dec.Downgraded {
			t.Fatalf("expected CPU fallback on very low VRAM, got %+v path=%q", dec, path)
		}
		if !strings.Contains(dec.Reason, "CPU") || !strings.Contains(dec.Reason, "显存") {
			t.Fatalf("reason should explain VRAM fallback to CPU: %q", dec.Reason)
		}
	})

	t.Run("no_gpu_cpu", func(t *testing.T) {
		dev := Device{OS: "linux", Arch: "amd64", Cores: 8, Total: 16 << 30, Available: 8 << 30}
		dec, path, _ := selectBackendAuto(dev, safetensorsModel, Tuning{}, installed, "")
		if dec.Backend != "cpu" || path != "/engines/cpu/mistralrs" || dec.Downgraded {
			t.Fatalf("expected cpu with no GPU, got %+v path=%q", dec, path)
		}
		if !strings.Contains(dec.Reason, "GPU") || !strings.Contains(dec.Reason, "CPU") {
			t.Fatalf("reason should explain no GPU: %q", dec.Reason)
		}
	})

	t.Run("metal_unified_memory", func(t *testing.T) {
		dev := Device{OS: "darwin", Arch: "arm64", Unified: true, Metal: true, Available: 12 << 30}
		dec, path, _ := selectBackendAuto(dev, safetensorsModel, Tuning{}, installed, "")
		if dec.Backend != "metal" || path != "/engines/metal/mistralrs" || dec.Downgraded {
			t.Fatalf("expected metal on Apple Silicon with high unified memory, got %+v path=%q", dec, path)
		}
		if !strings.Contains(dec.Reason, "Metal") {
			t.Fatalf("reason should mention Metal: %q", dec.Reason)
		}
	})
}

func TestDetectDeviceCacheTTLNoDiskWrite(t *testing.T) {
	resetDeviceCache()
	defer func() {
		deviceProbeFn = detectDeviceUncached
		deviceNowFn = time.Now
		resetDeviceCache()
	}()

	var calls atomic.Int32
	cur := time.Date(2026, 12, 25, 3, 0, 0, 0, time.UTC)
	deviceNowFn = func() time.Time { return cur }
	deviceProbeFn = func(_ context.Context) Device {
		calls.Add(1)
		return Device{CUDA: true, GPUs: []GPU{{Name: "RTX 4070", Available: 10 << 30}}}
	}

	dir := t.TempDir()
	_ = detectDevice(context.Background())
	_ = detectDevice(context.Background())
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 probe call within TTL, got %d", got)
	}
	cur = cur.Add(deviceCacheTTL + time.Second)
	_ = detectDevice(context.Background())
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected probe refresh after TTL expiry, got %d", got)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("device probe should not write disk, entries=%v err=%v", entries, err)
	}
}

func TestClassifyEngineFailure(t *testing.T) {
	cases := []struct {
		name         string
		code         string
		detail       string
		logTail      string
		wantCategory string
		wantSubstr   string
	}{
		{"oom", "engine_exited", "CUDA out of memory during decode", "", "out_of_memory", "显存不足"},
		{"driver", "engine_exited", "CUDA driver version is insufficient for CUDA runtime version", "", "driver_too_old", "驱动版本过低"},
		{"corrupt", "engine_exited", "invalid gguf magic header", "", "model_corrupt", "模型文件损坏"},
		{"port", "engine_start_failed", "listen tcp 127.0.0.1:8080: bind: address already in use", "", "port_conflict", "端口冲突"},
		{"missing_engine", "engine_missing", "", "", "engine_missing", "引擎"},
		{"timeout", "model_load_timeout", "", "", "model_load_timeout", "超时"},
		{"start_failed", "engine_start_failed", "", "", "engine_start_failed", "可在运行日志查看原因"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cat, summary := classifyEngineFailure(tc.code, tc.detail, tc.logTail)
			if cat != tc.wantCategory {
				t.Fatalf("category = %q, want %q (summary=%q)", cat, tc.wantCategory, summary)
			}
			if !strings.Contains(summary, tc.wantSubstr) {
				t.Fatalf("summary = %q, want substring %q", summary, tc.wantSubstr)
			}
			if strings.Contains(summary, "请展开") {
				t.Fatalf("summary = %q should not contain 请展开", summary)
			}
		})
	}
}

func TestStatusExposesBackendDecisionWithoutDiskWrite(t *testing.T) {
	resetDeviceCache()
	defer func() {
		deviceProbeFn = detectDeviceUncached
		resetDeviceCache()
	}()
	deviceProbeFn = func(_ context.Context) Device {
		return Device{CUDA: true, GPUs: []GPU{{Name: "RTX 4070", Total: 12 << 30, Available: 10952166605}}}
	}

	dir := t.TempDir()
	a, err := New("127.0.0.1:0", dir)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	a.mu.Lock()
	a.config.Backend = "auto"
	a.installed = []Installed{
		{Asset: catalog.Asset{Kind: "engine", ID: "eng-cuda", Backend: "cuda"}, Path: filepath.Join(dir, "cuda")},
		{Asset: catalog.Asset{Kind: "model", ID: catalog.DefaultModel, Format: "gguf", Size: 2 << 30}, Path: filepath.Join(dir, "m.gguf")},
	}
	a.config.Model = catalog.DefaultModel
	a.mu.Unlock()

	dec, _, _ := a.resolveBackendDecision(context.Background())
	if dec.Backend != "cuda" || !strings.Contains(dec.Reason, "RTX 4070") {
		t.Fatalf("unexpected backend decision: %+v", dec)
	}

	req := httptest.NewRequest("GET", "/api/v1/status", nil)
	req.Header.Set("Authorization", "Bearer "+a.token())
	rec := httptest.NewRecorder()
	a.status(rec, req)
	if rec.Code != 200 {
		t.Fatalf("status=%d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		SelectedBackend string           `json:"selected_backend"`
		BackendDecision *BackendDecision `json:"backend_decision"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.BackendDecision == nil || out.BackendDecision.Backend != "cuda" || !strings.Contains(out.BackendDecision.Reason, "RTX 4070") {
		t.Fatalf("expected backend_decision in status response, got %+v", out)
	}
}
