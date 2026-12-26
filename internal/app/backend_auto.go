package app

import (
	"context"
	"fmt"
	"runtime"
	"strings"
	"time"
)

// BackendDecision records why the runtime selected a backend and quantization tier.
// It lives strictly in memory and is never persisted to state.json.
type BackendDecision struct {
	Backend           string    `json:"backend"`
	Quant             string    `json:"quant,omitempty"`
	Downgraded        bool      `json:"downgraded,omitempty"`
	Reason            string    `json:"reason"`
	GPUName           string    `json:"gpu_name,omitempty"`
	GPUAvailableBytes uint64    `json:"gpu_available_bytes,omitempty"`
	RequiredBytes     uint64    `json:"required_bytes,omitempty"`
	DecidedAt         time.Time `json:"decided_at"`
}

func formatGB(bytes uint64) string {
	return fmt.Sprintf("%.1f GB", float64(bytes)/(1<<30))
}

func estimateModelBytesForQuant(model Installed, quant string) uint64 {
	weight := uint64(0)
	if model.Size > 0 {
		weight = uint64(model.Size)
	}
	if model.Format == "safetensors" {
		switch strings.ToUpper(strings.TrimSpace(quant)) {
		case "F16", "BF16":
			// Full half-precision weight size.
		case "Q8K", "Q8_0":
			weight = weight * 5 / 8
		case "Q6K":
			weight = weight / 2
		case "Q4K", "":
			weight = weight / 3
		case "Q2K":
			weight = weight / 5
		default:
			weight = weight / 3
		}
	}
	return weight + weight/4 + (384 << 20)
}

func inferGGUFQuant(model Installed) string {
	upper := strings.ToUpper(model.ID + " " + model.Path)
	for _, q := range []string{"Q8_0", "Q6_K", "Q5_K_M", "Q5_K_S", "Q4_K_M", "Q4_K_S", "Q4_0", "Q3_K_M", "Q2_K"} {
		if strings.Contains(upper, q) {
			return q
		}
	}
	return ""
}

func findEngineForBackend(installed []Installed, backend, preferred string) string {
	if preferred != "" {
		for _, in := range installed {
			if in.Kind == "engine" && in.Path == preferred && in.Backend == backend {
				return in.Path
			}
		}
	}
	for i := len(installed) - 1; i >= 0; i-- {
		in := installed[i]
		if in.Kind == "engine" && in.Backend == backend {
			return in.Path
		}
	}
	return ""
}

func bestCUDAGPU(device Device) (GPU, bool) {
	if !device.CUDA || len(device.GPUs) == 0 {
		return GPU{}, false
	}
	best := device.GPUs[0]
	for _, g := range device.GPUs[1:] {
		if g.Available > best.Available || (g.Available == best.Available && g.Total > best.Total) {
			best = g
		}
	}
	return best, true
}

func pickSafetensorsQuant(avail uint64, model Installed, requested string) (quant string, required uint64, downgraded bool, origQuant string, origReq uint64) {
	tiers := []string{"Q6K", "Q4K", "Q2K"}
	if req := strings.ToUpper(strings.TrimSpace(requested)); req != "" {
		found := -1
		for i, t := range tiers {
			if t == req {
				found = i
				break
			}
		}
		if found >= 0 {
			tiers = tiers[found:]
		} else {
			tiers = append([]string{req}, tiers...)
		}
	}
	origQuant = tiers[0]
	origReq = estimateModelBytesForQuant(model, origQuant)
	if avail == 0 {
		return origQuant, origReq, false, origQuant, origReq
	}
	for i, q := range tiers {
		need := estimateModelBytesForQuant(model, q)
		if avail >= need {
			return q, need, i > 0, origQuant, origReq
		}
	}
	return "", origReq, true, origQuant, origReq
}

func selectBackendAuto(device Device, model Installed, baseTuning Tuning, installed []Installed, preferredEngine string) (BackendDecision, string, Tuning) {
	now := deviceNowFn().UTC()
	effective := baseTuning
	cpuPath := findEngineForBackend(installed, "cpu", preferredEngine)

	tryAccelerator := func(backend, label, hwDesc string, avail uint64, gpuName string) (BackendDecision, string, Tuning, bool) {
		accelPath := findEngineForBackend(installed, backend, preferredEngine)
		if accelPath == "" {
			if cpuPath != "" {
				dec := BackendDecision{
					Backend:           "cpu",
					Downgraded:        true,
					GPUName:           gpuName,
					GPUAvailableBytes: avail,
					Reason:            fmt.Sprintf("检测到 %s，但未安装 %s 引擎，已回退到 CPU", hwDesc, label),
					DecidedAt:         now,
				}
				return dec, cpuPath, effective, true
			}
			return BackendDecision{}, "", effective, false
		}

		if model.Format == "safetensors" {
			q, req, down, origQ, origReq := pickSafetensorsQuant(avail, model, baseTuning.ISQ)
			if q == "" {
				if cpuPath != "" {
					dec := BackendDecision{
						Backend:           "cpu",
						Downgraded:        true,
						GPUName:           gpuName,
						GPUAvailableBytes: avail,
						RequiredBytes:     origReq,
						Reason:            fmt.Sprintf("检测到 %s，低于最低显存要求（%s 需 %s），已自动回退到 CPU", hwDesc, origQ, formatGB(origReq)),
						DecidedAt:         now,
					}
					return dec, cpuPath, effective, true
				}
				effective.ISQ = "Q2K"
				dec := BackendDecision{
					Backend:           backend,
					Quant:             "Q2K",
					Downgraded:        true,
					GPUName:           gpuName,
					GPUAvailableBytes: avail,
					RequiredBytes:     estimateModelBytesForQuant(model, "Q2K"),
					Reason:            fmt.Sprintf("检测到 %s，显存紧张，已自动降档至 %s + Q2K（未安装 CPU 引擎）", hwDesc, label),
					DecidedAt:         now,
				}
				return dec, accelPath, effective, true
			}
			effective.ISQ = q
			reason := fmt.Sprintf("检测到 %s，选 %s + %s", hwDesc, label, q)
			if down {
				reason = fmt.Sprintf("检测到 %s，%s 需 %s 显存不足，已自动降档至 %s + %s", hwDesc, origQ, formatGB(origReq), label, q)
			}
			dec := BackendDecision{
				Backend:           backend,
				Quant:             q,
				Downgraded:        down,
				GPUName:           gpuName,
				GPUAvailableBytes: avail,
				RequiredBytes:     req,
				Reason:            reason,
				DecidedAt:         now,
			}
			return dec, accelPath, effective, true
		}

		// GGUF or unspecified format: fixed quantization embedded in model file.
		quant := inferGGUFQuant(model)
		req := estimateModelBytesForQuant(model, quant)
		if avail > 0 && req > avail {
			if cpuPath != "" {
				dec := BackendDecision{
					Backend:           "cpu",
					Quant:             quant,
					Downgraded:        true,
					GPUName:           gpuName,
					GPUAvailableBytes: avail,
					RequiredBytes:     req,
					Reason:            fmt.Sprintf("检测到 %s，模型需 %s 显存不足，已自动回退到 CPU", hwDesc, formatGB(req)),
					DecidedAt:         now,
				}
				return dec, cpuPath, effective, true
			}
		}
		targetDesc := label
		if quant != "" {
			targetDesc = label + " + " + quant
		}
		dec := BackendDecision{
			Backend:           backend,
			Quant:             quant,
			GPUName:           gpuName,
			GPUAvailableBytes: avail,
			RequiredBytes:     req,
			Reason:            fmt.Sprintf("检测到 %s，选 %s", hwDesc, targetDesc),
			DecidedAt:         now,
		}
		return dec, accelPath, effective, true
	}

	if gpu, ok := bestCUDAGPU(device); ok {
		gpuName := strings.TrimSpace(gpu.Name)
		if gpuName == "" {
			gpuName = "NVIDIA GPU"
		}
		hwDesc := gpuName
		if gpu.Available > 0 {
			hwDesc = fmt.Sprintf("%s 可用 %s", gpuName, formatGB(gpu.Available))
		}
		if dec, path, eff, handled := tryAccelerator("cuda", "CUDA", hwDesc, gpu.Available, gpuName); handled {
			return dec, path, eff
		}
	}

	if device.Metal && device.Unified {
		hwDesc := "Apple Metal 统一内存"
		if device.Available > 0 {
			hwDesc = fmt.Sprintf("Apple Metal 统一内存可用 %s", formatGB(device.Available))
		}
		if dec, path, eff, handled := tryAccelerator("metal", "Metal", hwDesc, device.Available, "Apple Metal"); handled {
			return dec, path, eff
		}
	} else if (device.OS == "darwin" && device.Arch == "arm64") || (device.OS == "" && device.Arch == "" && runtime.GOOS == "darwin" && runtime.GOARCH == "arm64") {
		if findEngineForBackend(installed, "metal", preferredEngine) != "" {
			hwDesc := "Apple Silicon"
			if device.Available > 0 {
				hwDesc = fmt.Sprintf("Apple Silicon 可用 %s", formatGB(device.Available))
			}
			if dec, path, eff, handled := tryAccelerator("metal", "Metal", hwDesc, device.Available, "Apple Metal"); handled {
				return dec, path, eff
			}
		}
	}

	if preferredEngine != "" {
		for i := len(installed) - 1; i >= 0; i-- {
			in := installed[i]
			if in.Kind == "engine" && in.Path == preferredEngine {
				if in.Backend != "" && in.Backend != "cpu" {
					return BackendDecision{
						Backend:   in.Backend,
						Quant:     inferGGUFQuant(model),
						Reason:    fmt.Sprintf("未检测到可用 GPU，回退到已配置引擎后端 %s", strings.ToUpper(in.Backend)),
						DecidedAt: now,
					}, in.Path, effective
				}
				break
			}
		}
	}

	return BackendDecision{
		Backend:   "cpu",
		Quant:     inferGGUFQuant(model),
		Reason:    "未检测到可用 GPU，选 CPU",
		DecidedAt: now,
	}, cpuPath, effective
}

func (a *App) resolveBackendDecision(ctx context.Context) (BackendDecision, string, Tuning) {
	a.mu.Lock()
	cfgBackend := a.config.Backend
	preferredEngine := a.config.Engine
	baseTuning := a.config.Tuning
	installed := append([]Installed(nil), a.installed...)
	model, _ := a.modelLocked(a.config.Model, a.config.ModelVersion)
	a.mu.Unlock()

	if cfgBackend != "auto" {
		path := findEngineForBackend(installed, cfgBackend, preferredEngine)
		quant := baseTuning.ISQ
		if quant == "" {
			quant = inferGGUFQuant(model)
		}
		dec := BackendDecision{
			Backend:   cfgBackend,
			Quant:     quant,
			Reason:    fmt.Sprintf("用户指定 %s 后端", strings.ToUpper(cfgBackend)),
			DecidedAt: deviceNowFn().UTC(),
		}
		a.mu.Lock()
		a.backendDecision = &dec
		a.mu.Unlock()
		return dec, path, baseTuning
	}

	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	device := deviceDetector(probeCtx)
	cancel()

	dec, path, effective := selectBackendAuto(device, model, baseTuning, installed, preferredEngine)
	a.mu.Lock()
	a.backendDecision = &dec
	a.mu.Unlock()
	return dec, path, effective
}

func (a *App) getBackendDecision() *BackendDecision {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.backendDecision == nil {
		return nil
	}
	cp := *a.backendDecision
	return &cp
}
