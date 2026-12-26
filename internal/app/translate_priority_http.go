package app

import (
	"log/slog"
	"net/http"
)

// translatePriority lets the extension reorder segments it has already queued when the viewport or tab focus changes.
func (a *App) translatePriority(w http.ResponseWriter, r *http.Request) {
	root := a.root()
	var req StreamPriorityRequest
	if status, code := decodeCompat(w, r, 1<<20, &req); status != 0 {
		fail(w, status, code)
		return
	}
	if !validStreamID(req.StreamID) {
		fail(w, 400, "invalid_stream_id")
		return
	}
	if len(req.Updates) == 0 {
		fail(w, 400, "translation_input_empty")
		return
	}
	if len(req.Updates) > maxTranslationSegments {
		fail(w, 400, "translation_too_many_segments")
		return
	}
	callerID := root.callerIdentity(r)
	root.streamMu.Lock()
	entry := root.streamQueues[req.StreamID]
	root.streamMu.Unlock()
	updated := 0
	if entry != nil {
		if entry.owner != callerID {
			fail(w, 403, "forbidden")
			return
		}
		entry.mu.Lock()
		for _, u := range req.Updates {
			if place := entry.places[u.Index]; place != nil && place.reprioritize(clampPriority(u.Priority)) {
				updated++
			}
		}
		entry.mu.Unlock()
	}
	slog.Info("translation.stage", "traceId", traceRoot(r.Header.Get("traceparent")), "phase", "translate.priority", "outcome", "success", "items", len(req.Updates), "updated", updated, "code.file.path", "internal/app/translate_stream.go", "code.function.name", "translatePriority")
	writeJSON(w, 200, map[string]any{"updated": updated})
}
