package app

import "strings"

func classifyEngineFailure(code, detail, logTail string) (category, summary string) {
	combined := strings.ToLower(code + "\n" + detail + "\n" + logTail)
	switch {
	case failureContainsAny(combined,
		"out of memory",
		"cuda oom",
		"cuda_oom",
		"cublas_status_alloc_failed",
		"metal out of memory",
		"insufficient gpu memory",
		"failed to allocate",
		"vram",
		"显存不足",
	):
		return "out_of_memory", "显存不足：请关闭占用显存的程序、降低量化档位，或改用 CPU 后端。"
	case failureContainsAny(combined,
		"driver version is insufficient",
		"minimum driver",
		"driver is too old",
		"cuda driver version",
		"insufficient driver",
		"unsupported driver",
		"nvidia driver",
		"cuinit",
		"驱动版本过低",
	):
		return "driver_too_old", "显卡驱动版本过低：请更新显卡驱动，或临时切换到 CPU 后端。"
	case failureContainsAny(combined,
		"invalid gguf",
		"gguf magic",
		"bad magic",
		"checksum mismatch",
		"sha256 mismatch",
		"corrupt",
		"truncated",
		"unexpected eof",
		"malformed",
		"failed to load model",
		"unsupported gguf",
		"模型文件损坏",
	):
		return "model_corrupt", "模型文件损坏：请删除当前模型后重新下载。"
	case failureContainsAny(combined,
		"address already in use",
		"only one usage of each socket address",
		"eaddrinuse",
		"port in use",
		"port already in use",
		"端口冲突",
	):
		return "port_conflict", "端口冲突：本地端口被其他程序占用，请关闭占用进程后重试。"
	}

	switch code {
	case "engine_missing":
		return "engine_missing", "未找到推理引擎文件，请重新安装对应后端的引擎。"
	case "model_not_installed", "install_engine_and_model_first":
		return "model_not_installed", "尚未安装引擎或模型，请先完成安装。"
	case "model_load_timeout":
		return "model_load_timeout", "模型加载超时：可改用更小量化档位或切换到 CPU 重试。"
	case "engine_start_failed":
		return "engine_start_failed", "引擎进程启动失败，可在运行日志查看原因。"
	default:
		return "engine_exited", "引擎异常退出，请展开日志查看详情或改用 CPU 重试。"
	}
}

func failureContainsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}
