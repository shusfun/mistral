package app

import (
	"strings"
	"testing"
)

// WL 条目 2/4：界面上没有可展开的日志控件，任何引擎失败摘要都不能再说「请展开」。
func TestWLEngineFailureSummaryNoExpandHint(t *testing.T) {
	codes := []string{"engine_start_failed", "engine_exited", "something_else", "model_load_timeout"}
	for _, code := range codes {
		_, summary := classifyEngineFailure(code, "", "")
		if strings.Contains(summary, "请展开") {
			t.Fatalf("code=%s summary=%q 仍含「请展开」", code, summary)
		}
	}
}
