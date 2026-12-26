package app

import (
	"net/http"

	"github.com/shusfun/mistral/internal/auth"
)

// clientAuth returns the client authorization store (nil until newApp has opened auth.db).
func (a *App) clientAuth() *auth.Store { return a.root().authStore }

// WA-E3 replaces the stubs below with real implementations in their owning files
// (sse_hub.go / client_pairing*.go / http.go) and deletes them from this file.

// closeGrantSSE disconnects every HTTP SSE subscriber authenticated by grantID.
func (a *App) closeGrantSSE(grantID string) {}

// clientOnline reports whether the grant was seen within the online window (in-memory presence).
func (a *App) clientOnline(grantID string) bool { return false }

// clientReportedVersion returns the version last reported via heartbeat for the grant ("" if none).
func (a *App) clientReportedVersion(grantID string) string { return "" }

// clientGrantFromRequest returns the grant that authenticated r (set by auth()); false for admin/unauthenticated.
func (a *App) clientGrantFromRequest(r *http.Request) (auth.Grant, bool) { return auth.Grant{}, false }
