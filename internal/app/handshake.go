package app

import (
	"net/http"
	"strconv"
	"strings"
)

const (
	HeaderServerVersion    = "X-Mistral-Version"     // 值 vX.Y.Z
	HeaderServerAPIVersion = "X-Mistral-API-Version" // 值 strconv.Itoa(clientAPIVersion)
	HeaderClientType       = "X-Mistral-Client-Type"
	HeaderClientVersion    = "X-Mistral-Client-Version"
	HeaderClientAPIVersion = "X-Mistral-Client-API-Version"

	headerServerVersion    = HeaderServerVersion
	headerServerAPIVersion = HeaderServerAPIVersion
	headerClientType       = HeaderClientType
	headerClientVersion    = HeaderClientVersion
	headerClientAPIVersion = HeaderClientAPIVersion
	corsAllowHeaders       = "Authorization, Content-Type, traceparent, X-Request-ID, X-Mistral-UI, X-Mistral-Client-Type, X-Mistral-Client-Version, X-Mistral-Client-API-Version"
	corsExposeHeaders      = "X-Request-ID, traceparent, X-Mistral-Model-Revision, Retry-After, X-Mistral-Version, X-Mistral-API-Version"
)

func serverVersionTag() string {
	return "v" + strings.TrimPrefix(Version, "v")
}

func serverFeatures() []string {
	return []string{"handshake_v1", "pairing_reauth", "clients_api"}
}

// clientHandshakeFromRequest 读取客户端可选握手头。缺失按 API 1；valid=false 表示头存在但不是整数。
func clientHandshakeFromRequest(r *http.Request) (clientType, clientVersion string, apiVersion int, explicit, valid bool) {
	clientType = strings.TrimSpace(r.Header.Get(headerClientType))
	clientVersion = strings.TrimSpace(r.Header.Get(headerClientVersion))
	raw := strings.TrimSpace(r.Header.Get(headerClientAPIVersion))
	if raw == "" {
		return clientType, clientVersion, 1, false, true
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		return clientType, clientVersion, 0, true, false
	}
	return clientType, clientVersion, v, true, true
}

// handshakeMiddleware 是最外层：任何响应（含 Host/Origin 拒绝的 403）都带服务端版本头。
func (a *App) handshakeMiddleware(next http.Handler) http.Handler {
	serverAPIVersion := strconv.Itoa(clientAPIVersion)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(headerServerVersion, serverVersionTag())
		w.Header().Set(headerServerAPIVersion, serverAPIVersion)
		next.ServeHTTP(w, r)
	})
}

// clientAPIGate 排在 wrapMiddleware（Host/Origin 校验与 CORS）之后，
// 这样外来 Host 先得 403，扩展收到的 426 也带 CORS 头、能读到错误体。
func (a *App) clientAPIGate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" || r.Method == http.MethodOptions {
			next.ServeHTTP(w, r)
			return
		}
		_, _, apiVersion, explicit, valid := clientHandshakeFromRequest(r)
		if !valid {
			fail(w, http.StatusBadRequest, "invalid_client_api_version")
			return
		}
		if explicit && apiVersion < minClientAPIVersion {
			// 与 fail() 同形：扩展按 error.code 解析，版本信息放在 error 对象内。
			writeJSON(w, http.StatusUpgradeRequired, map[string]any{"error": map[string]any{
				"code":                   "client_api_too_old",
				"client_api_version":     apiVersion,
				"server_api_version":     clientAPIVersion,
				"min_client_api_version": minClientAPIVersion,
				"server_version":         serverVersionTag(),
			}})
			return
		}
		next.ServeHTTP(w, r)
	})
}
