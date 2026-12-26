package app

import "testing"

// 渠道测试结果在模型条目上记下延迟：成功写入耗时，失败清零；重新拉取模型列表时保留。
func TestChannelModelTestResultRecordsLatency(t *testing.T) {
	a, err := New("127.0.0.1:0", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()

	root := a.root()
	root.mu.Lock()
	root.config.Channels = append(root.config.Channels, Channel{ID: "c1", Label: "C1", Kind: "llm", Model: "m1", Enabled: true})
	root.mu.Unlock()

	item := func() ChannelModelItem {
		t.Helper()
		root.mu.Lock()
		defer root.mu.Unlock()
		for _, ch := range root.config.Channels {
			if ch.ID == "c1" && ch.Models != nil {
				for _, it := range ch.Models.Items {
					if it.ID == "m1" {
						return it
					}
				}
			}
		}
		t.Fatal("找不到模型条目 m1")
		return ChannelModelItem{}
	}

	a.updateChannelModelTestResult("c1", "m1", "", true, "", 312)
	if got := item(); got.Status != "ok" || got.LatencyMs != 312 || got.TestedAt == "" {
		t.Fatalf("成功后条目 = %+v，期望 ok、312ms、有测试时间", got)
	}

	a.updateChannelModelTestResult("c1", "m1", "", false, "boom", 900)
	if got := item(); got.Status != "failed" || got.LatencyMs != 0 || got.Error != "boom" {
		t.Fatalf("失败后条目 = %+v，期望 failed、延迟清零、带错误", got)
	}
}
