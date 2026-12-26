package app

import (
	"net/http"
	"strconv"
	"strings"
)

const (
	headerServerVersion    = "X-Mistral-Version"     // 值 vX.Y.Z
	headerServerAPIVersion = "X-Mistral-API-Version" // 值 strconv.Itoa(clientAPIVersion)
	headerClientType       = "X-Mistral-Client-Type"
	headerClientVersion    = "X-Mistral-Client-Version"
	headerClientAPIVersion = "X-Mistral-Client-API-Version"
	corsAllowHeaders       = "Authorization, Content-Type, traceparent, X-Request-ID, X-Mistral-UI, X-Mistral-Client-Type, X-Mistral-Client-Version, X-Mistral-Client-API-Version"
	corsExposeHeaders      = "X-Request-ID, traceparent, X-Mistral-Model-Revision, Retry-After, X-Mistral-Version, X-Mistral-API-Version"
)

func serverVersionTag() string {
	return "v" + strings.TrimPrefix(Version, "v")
}

func serverFeatures() []string {
	return []string{"handshake_v1", "pairing_reauth", "clients_api"}
}

func clientHandshakeFromRequest(r *http.Request) (clientType, clientVersion string, apiVersion int, explicit bool) {
	clientType = strings.TrimSpace(r.Header.Get(headerClientType))
	clientVersion = strings.TrimSpace(r.Header.Get(headerClientVersion))
	raw := strings.TrimSpace(r.Header.Get(headerClientAPIVersion))
	if raw == "" {
		return clientType, clientVersion, 1, false
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		return clientType, clientVersion, -1, true
	}
	return clientType, clientVersion, v, true
}

func (a *App) handshakeMiddleware(next http.Handler) http.Handler {
	serverAPIVersion := strconv.Itoa(clientAPIVersion)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		versionTag := serverVersionTag()
		w.Header().Set(headerServerVersion, versionTag)
		w.Header().Set(headerServerAPIVersion, serverAPIVersion)

		_, _, apiVersion, explicit := clientHandshakeFromRequest(r)

		if r.URL.Path == "/healthz" || r.Method == http.MethodOptions {
			next.ServeHTTP(w, r)
			return
		}

		if explicit {
			if apiVersion < 0 {
				if _, err := strconv.Atoi(strings.TrimSpace(r.Header.Get(headerClientAPIVersion))); err != nil {
					writeJSON(w, http.StatusBadRequest, map[string]any{
						"error": "invalid_client_api_version",
					})
					return
				}
			}
			if apiVersion < minClientAPIVersion {
				writeJSON(w, http.StatusUpgradeRequired, map[string]any{
					"error":                  "client_api_too_old",
					"client_api_version":     apiVersion,
					"server_api_version":     clientAPIVersion,
					"min_client_api_version": minClientAPIVersion,
					"server_version":         versionTag,
				})
				return
			}
		}

		next.ServeHTTP(w, r)
	})
}
