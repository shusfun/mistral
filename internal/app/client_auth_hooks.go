package app

import "github.com/shusfun/mistral/internal/auth"

// clientAuth returns the client authorization store (nil until newApp has opened auth.db).
func (a *App) clientAuth() *auth.Store { return a.root().authStore }
