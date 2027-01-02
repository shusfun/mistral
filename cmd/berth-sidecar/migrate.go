package main

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/shusfun/mistral/internal/app"
)

func (s *sidecar) dispatchBuiltinMethod(ctx context.Context, method string, rawParams json.RawMessage) (any, *rpcErrorBody, bool) {
	switch method {
	case "mistral.status":
		return s.handleStatus(ctx), nil, true
	case "berth.prepare_migrate":
		res, err := s.handlePrepareMigrate(ctx, rawParams)
		return res, err, true
	default:
		return nil, nil, false
	}
}

func (s *sidecar) handlePrepareMigrate(ctx context.Context, rawParams json.RawMessage) (any, *rpcErrorBody) {
	if strings.TrimSpace(s.getenv(envServiceInferURL)) != "" {
		resolved, found, err := resolveRoute("berth.prepare_migrate", rawParams)
		if !found {
			return nil, &rpcErrorBody{Code: codeMethodNotFound, Message: "method not found"}
		}
		if err != nil {
			return nil, &rpcErrorBody{
				Code:    codeInvalidParams,
				Message: err.Error(),
				Data:    map[string]any{"reason": "invalid_params"},
			}
		}
		res, rpcErr := s.forwardRoute(ctx, resolved)
		if rpcErr == nil {
			return res, nil
		}
		if rpcErr.Code != codeServiceUnavailable || (rpcErr.Message != "service_not_running" && rpcErr.Message != "service_unreachable") {
			return nil, rpcErr
		}
	}

	dataDir := strings.TrimSpace(s.dataDir)
	if dataDir == "" {
		resolved, err := app.CtlResolveDataDir("")
		if err != nil {
			return nil, &rpcErrorBody{
				Code:    codeInternalError,
				Message: "data_dir_unavailable",
				Data:    map[string]any{"reason": "data_dir_unavailable"},
			}
		}
		dataDir = resolved
	}
	res, err := app.PrepareMigrateOffline(dataDir)
	if err != nil {
		return nil, &rpcErrorBody{
			Code:    codeInternalError,
			Message: "prepare_migrate_failed",
			Data:    map[string]any{"reason": err.Error(), "result": res},
		}
	}
	return res, nil
}
