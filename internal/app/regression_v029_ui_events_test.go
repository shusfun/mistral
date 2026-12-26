package app

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRegressionV029UIEventsAllowsWorkbenchPhases(t *testing.T) {
	a := fixtureApp(t)
	server := httptest.NewServer(a.Handler())
	defer server.Close()

	trace := "00-11111111111111111111111111111111-2222222222222222-01"
	for _, phase := range []string{"translation.stream", "translation.image"} {
		t.Run(phase, func(t *testing.T) {
			body := `{"events":[{"traceparent":"` + trace + `","phase":"` + phase + `","outcome":"started","duration_ms":0}]}`
			req, err := http.NewRequest("POST", server.URL+"/api/v1/ui-events", bytes.NewBufferString(body))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("traceparent", trace)
			req.Header.Set("Authorization", "Bearer "+a.token())
			resp, err := server.Client().Do(req)
			if err != nil {
				t.Fatal(err)
			}
			respBody, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("phase %q returned HTTP %d, want 200 (body=%s)", phase, resp.StatusCode, string(respBody))
			}
		})
	}
}
