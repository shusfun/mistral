package app

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestEventsNotifyOnOpChangeAndDedupe(t *testing.T) {
	a := fixtureApp(t)
	a.mu.Lock()
	a.operations = []Operation{{
		ID:        "op-evt-1",
		Kind:      "download",
		State:     "running",
		Step:      "starting",
		Progress:  0,
		Total:     100,
		UpdatedAt: time.Now().UTC(),
	}}
	a.mu.Unlock()

	sub, unsub := a.subscribeEvents()
	defer unsub()

	// 1. Real step change must notify immediately.
	a.changeOp("op-evt-1", func(o *Operation) {
		o.Step = "downloading"
	})
	select {
	case <-sub:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("expected notifyEventSubscribers on changeOp step transition")
	}

	// 2. Repeating identical state must NOT notify or bump UpdatedAt.
	a.mu.Lock()
	beforeUpdated := a.operations[0].UpdatedAt
	a.mu.Unlock()
	a.changeOp("op-evt-1", func(o *Operation) {
		o.Step = "downloading"
	})
	select {
	case <-sub:
		t.Fatal("must not notify when changeOp made no change")
	case <-time.After(80 * time.Millisecond):
	}
	a.mu.Lock()
	afterUpdated := a.operations[0].UpdatedAt
	a.mu.Unlock()
	if !afterUpdated.Equal(beforeUpdated) {
		t.Fatalf("no-op changeOp bumped UpdatedAt: %v -> %v", beforeUpdated, afterUpdated)
	}

	// 3. End-to-end SSE push arrives faster than 1s ticker, and duplicate change emits no extra frame.
	ctx, cancel := context.WithTimeout(context.Background(), 900*time.Millisecond)
	defer cancel()
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/v1/events", nil)
	req.Header.Set("Authorization", "Bearer "+a.token())
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	dataCh := make(chan string, 8)
	go func() {
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(make([]byte, 64*1024), 1<<20)
		var curEvent string
		for sc.Scan() {
			line := sc.Text()
			if line == "" {
				curEvent = ""
				continue
			}
			if strings.HasPrefix(line, "event:") {
				curEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
				continue
			}
			if curEvent == "status" && strings.HasPrefix(line, "data: ") {
				dataCh <- strings.TrimPrefix(line, "data: ")
			}
		}
		close(dataCh)
	}()

	// Initial snapshot.
	select {
	case <-dataCh:
	case <-time.After(300 * time.Millisecond):
		t.Fatal("missing initial SSE status snapshot")
	}

	start := time.Now()
	a.changeOp("op-evt-1", func(o *Operation) {
		o.State = "success"
		o.Step = "done"
	})
	select {
	case raw := <-dataCh:
		if time.Since(start) > 400*time.Millisecond {
			t.Fatalf("SSE op update took too long (%v), expected push via notifyEventSubscribers", time.Since(start))
		}
		var payload struct {
			Operations []Operation `json:"operations"`
		}
		if err := json.Unmarshal([]byte(raw), &payload); err != nil {
			t.Fatal(err)
		}
		if len(payload.Operations) != 1 || payload.Operations[0].State != "success" {
			t.Fatalf("unexpected SSE operations payload: %+v", payload.Operations)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for SSE op state change push")
	}

	// Repeat same state: must NOT produce another SSE data frame.
	a.changeOp("op-evt-1", func(o *Operation) {
		o.State = "success"
		o.Step = "done"
	})
	select {
	case raw, ok := <-dataCh:
		if ok {
			t.Fatalf("duplicate op state produced spurious SSE frame: %s", raw)
		}
	case <-time.After(250 * time.Millisecond):
	}
}

func TestEventsNotifyOnOpProgressThrottled(t *testing.T) {
	a := fixtureApp(t)
	a.mu.Lock()
	a.operations = []Operation{{
		ID:        "op-prog-1",
		Kind:      "download",
		State:     "running",
		Step:      "downloading",
		Progress:  0,
		Total:     100,
		UpdatedAt: time.Now().UTC(),
	}}
	a.mu.Unlock()

	sub, unsub := a.subscribeEvents()
	defer unsub()

	notified := 0
	for i := 1; i <= 20; i++ {
		a.changeOp("op-prog-1", func(o *Operation) {
			o.Progress = int64(i)
		})
		select {
		case <-sub:
			notified++
		default:
		}
	}
	if notified > 1 {
		t.Fatalf("expected rapid progress updates to be throttled to <=1 notification, got %d", notified)
	}
	// Progress then stalls: the throttled final value must still be pushed once (trailing edge).
	select {
	case <-sub:
	case <-time.After(time.Second):
		t.Fatal("throttled progress update was never pushed after progress stalled")
	}
}

func TestEventsNotifyOnRuntimeStateChange(t *testing.T) {
	a := fixtureApp(t)
	until := time.Now().UTC().Add(time.Minute)
	a.mu.Lock()
	a.state.State = "cooldown"
	a.state.CooldownUntil = &until
	a.mu.Unlock()

	sub, unsub := a.subscribeEvents()
	defer unsub()

	a.resetCooldown()
	select {
	case <-sub:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("expected notifyEventSubscribers when resetCooldown changes runtime state")
	}

	// Stopping an already stopped app with no change must NOT notify.
	a.stop(false)
	select {
	case <-sub:
		t.Fatal("stop() on already stopped app with identical state must not notify")
	case <-time.After(80 * time.Millisecond):
	}
}
