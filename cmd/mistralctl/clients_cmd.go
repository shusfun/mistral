package main

import (
	"fmt"
	"strings"

	"github.com/shusfun/mistral/internal/auth"
)

func handleClients(dataDir string, pluginMode bool, args []string, d deps, activeToken *string) error {
	if len(args) == 0 {
		return errWithCode(exitUsage, "缺少 clients 子命令\n%s", usageText())
	}
	sub := args[0]
	subArgs := args[1:]

	switch sub {
	case "list":
		return handleClientsList(dataDir, pluginMode, subArgs, d, activeToken)
	case "show":
		return handleClientsShow(dataDir, pluginMode, subArgs, d, activeToken)
	case "rename":
		return handleClientsRename(dataDir, pluginMode, subArgs, d, activeToken)
	case "revoke":
		return handleClientsRevoke(dataDir, pluginMode, subArgs, d, activeToken)
	case "prune":
		return handleClientsPrune(dataDir, pluginMode, subArgs, d, activeToken)
	case "policy":
		return handleClientsPolicy(dataDir, pluginMode, subArgs, d, activeToken)
	default:
		return errWithCode(exitUsage, "未知 clients 子命令: %s\n%s", sub, usageText())
	}
}

func handleClientsList(dataDir string, pluginMode bool, args []string, d deps, activeToken *string) error {
	pf, err := parseSubFlags(args, map[string]bool{"all": true, "json": true}, nil)
	if err != nil {
		return err
	}
	if len(pf.pos) != 0 {
		return errWithCode(exitUsage, "clients list 不接受位置参数")
	}
	includeAll := pf.bools["all"]
	asJSON := pf.bools["json"]

	oc, online, err := tryOnline(dataDir, pluginMode, d, activeToken)
	if err != nil {
		return err
	}
	var views []ClientView
	if online {
		views, err = oc.listClients(includeAll)
	} else {
		views, err = offlineListClients(dataDir, includeAll, d)
	}
	if err != nil {
		return err
	}
	if views == nil {
		views = []ClientView{}
	}
	if asJSON {
		return writeJSONLineRedacted(d.stdout, views, *activeToken)
	}
	writeClientTable(d.stdout, views)
	return nil
}

func handleClientsShow(dataDir string, pluginMode bool, args []string, d deps, activeToken *string) error {
	pf, err := parseSubFlags(args, map[string]bool{"json": true}, nil)
	if err != nil {
		return err
	}
	if len(pf.pos) != 1 || strings.TrimSpace(pf.pos[0]) == "" {
		return errWithCode(exitUsage, "用法: mistralctl clients show <id> [--json]")
	}
	id := pf.pos[0]
	asJSON := pf.bools["json"]

	oc, online, err := tryOnline(dataDir, pluginMode, d, activeToken)
	if err != nil {
		return err
	}
	var view ClientView
	if online {
		view, err = oc.showClient(id)
	} else {
		view, err = offlineShowClient(dataDir, id, d)
	}
	if err != nil {
		return err
	}
	if asJSON {
		return writeJSONLineRedacted(d.stdout, view, *activeToken)
	}
	writeClientDetail(d.stdout, view)
	return nil
}

func handleClientsRename(dataDir string, pluginMode bool, args []string, d deps, activeToken *string) error {
	pf, err := parseSubFlags(args, nil, nil)
	if err != nil {
		return err
	}
	if len(pf.pos) != 2 || strings.TrimSpace(pf.pos[0]) == "" {
		return errWithCode(exitUsage, "用法: mistralctl clients rename <id> <name>")
	}
	id, name := pf.pos[0], pf.pos[1]

	oc, online, err := tryOnline(dataDir, pluginMode, d, activeToken)
	if err != nil {
		return err
	}
	if online {
		if err := oc.renameClient(id, name); err != nil {
			return err
		}
	} else {
		if err := offlineRenameClient(dataDir, id, name, d); err != nil {
			return err
		}
	}
	_, _ = fmt.Fprintf(d.stdout, "已重命名客户端 %s -> %s\n", id, name)
	return nil
}

func handleClientsRevoke(dataDir string, pluginMode bool, args []string, d deps, activeToken *string) error {
	pf, err := parseSubFlags(
		args,
		map[string]bool{"all": true, "except-online": true, "yes": true},
		map[string]bool{"type": true},
	)
	if err != nil {
		return err
	}
	clientType, hasType := pf.values["type"]
	revokeAll := pf.bools["all"]
	exceptOnline := pf.bools["except-online"]
	yes := pf.bools["yes"]

	if hasType {
		if clientType != auth.ClientTypeBrowserExtension && clientType != auth.ClientTypeT3PowerTools {
			return errWithCode(exitUsage, "无效的 --type 值: %q（可选: browser_extension, t3_powertools）", clientType)
		}
	}
	if exceptOnline && !revokeAll {
		return errWithCode(exitUsage, "--except-online 只能与 --all 一起使用")
	}

	modes := 0
	if len(pf.pos) > 0 {
		modes++
	}
	if hasType {
		modes++
	}
	if revokeAll {
		modes++
	}
	if modes != 1 || len(pf.pos) > 1 {
		return errWithCode(exitUsage, "用法: mistralctl clients revoke <id> | --type <browser_extension|t3_powertools> | --all [--except-online] [--yes]")
	}

	if len(pf.pos) == 1 {
		id := strings.TrimSpace(pf.pos[0])
		if id == "" {
			return errWithCode(exitUsage, "客户端 ID 不能为空")
		}
		oc, online, err := tryOnline(dataDir, pluginMode, d, activeToken)
		if err != nil {
			return err
		}
		if online {
			if err := oc.revokeClient(id); err != nil {
				return err
			}
		} else {
			if err := offlineRevokeClient(dataDir, id, d); err != nil {
				return err
			}
		}
		_, _ = fmt.Fprintf(d.stdout, "已撤销客户端 %s\n", id)
		return nil
	}

	// Batch revoke requires confirmation.
	if !yes {
		if !d.isTTY() {
			return errWithCode(exitUsage, "批量撤销需要确认，请在非交互终端加上 --yes 参数")
		}
		prompt := "确认撤销所有客户端授权？[y/N]: "
		if hasType {
			prompt = fmt.Sprintf("确认撤销类型为 %s 的所有客户端授权？[y/N]: ", formatClientType(clientType))
		} else if exceptOnline {
			prompt = "确认撤销所有离线客户端授权？[y/N]: "
		}
		if !confirmPrompt(d.stdin, d.stderr, prompt) {
			return errWithCode(exitUsage, "已取消批量撤销")
		}
	}

	req := batchRevokeRequest{
		All:          revokeAll,
		ExceptOnline: exceptOnline,
	}
	if hasType {
		req.ClientType = clientType
	}

	oc, online, err := tryOnline(dataDir, pluginMode, d, activeToken)
	if err != nil {
		return err
	}
	var count int
	if online {
		count, err = oc.revokeBatch(req)
	} else {
		count, err = offlineRevokeBatch(dataDir, req, d)
	}
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintf(d.stdout, "已撤销 %d 个客户端\n", count)
	return nil
}

func handleClientsPrune(dataDir string, pluginMode bool, args []string, d deps, activeToken *string) error {
	pf, err := parseSubFlags(args, nil, nil)
	if err != nil {
		return err
	}
	if len(pf.pos) != 0 {
		return errWithCode(exitUsage, "clients prune 不接受位置参数")
	}

	oc, online, err := tryOnline(dataDir, pluginMode, d, activeToken)
	if err != nil {
		return err
	}
	var count int
	if online {
		count, err = oc.pruneClients()
	} else {
		count, err = offlinePruneClients(dataDir, d)
	}
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintf(d.stdout, "已清理 %d 条历史授权\n", count)
	return nil
}

func handleClientsPolicy(dataDir string, pluginMode bool, args []string, d deps, activeToken *string) error {
	pf, err := parseSubFlags(args, nil, map[string]bool{"idle": true})
	if err != nil {
		return err
	}
	if len(pf.pos) != 0 {
		return errWithCode(exitUsage, "clients policy 不接受位置参数")
	}

	idleRaw, hasIdle := pf.values["idle"]
	var targetDays int
	if hasIdle {
		targetDays, err = parseIdlePolicy(idleRaw)
		if err != nil {
			return errWithCode(exitUsage, "无效的 --idle 值: %q（可选: 30d, 90d, 180d, never）", idleRaw)
		}
	}

	oc, online, err := tryOnline(dataDir, pluginMode, d, activeToken)
	if err != nil {
		return err
	}
	if !hasIdle {
		var days int
		if online {
			days, err = oc.getPolicy()
		} else {
			days, err = offlineGetPolicy(dataDir, d)
		}
		if err != nil {
			return err
		}
		_, _ = fmt.Fprintf(d.stdout, "%s\n", formatIdlePolicy(days))
		return nil
	}

	if online {
		err = oc.setPolicy(targetDays)
	} else {
		err = offlineSetPolicy(dataDir, targetDays, d)
	}
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintf(d.stdout, "已更新空闲过期策略为 %s\n", formatIdlePolicy(targetDays))
	return nil
}
