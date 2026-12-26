package app

import (
	"net/http"

	"github.com/shusfun/mistral/internal/auth"
)

// clientAuth returns the client authorization store (nil until newApp has opened auth.db).
func (a *App) clientAuth() *auth.Store { return a.root().authStore }

// Stub for WA-E4; remove after merging E4.
func (a *App) registerClientAdminRoutes(mux *http.ServeMux) {}
