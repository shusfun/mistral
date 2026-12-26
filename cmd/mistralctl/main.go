package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/shusfun/mistral/internal/app"
	"github.com/shusfun/mistral/internal/auth"
)

const (
	exitOK       = 0
	exitRuntime  = 1
	exitUsage    = 2
	exitNotFound = 3
)

type exitError struct {
	code int
	msg  string
}

func (e *exitError) Error() string { return e.msg }

func errWithCode(code int, format string, args ...any) error {
	return &exitError{code: code, msg: fmt.Sprintf(format, args...)}
}

type deps struct {
	resolveDataDir func(dir string) (string, error)
	instanceAddr   func(dir string) (string, error)
	adminToken     func(dir string, pluginMode bool) (string, error)
	acquireLock    func(dir string) (*app.DataDirLock, error)
	isTTY          func() bool
	stdin          io.Reader
	stdout         io.Writer
	stderr         io.Writer
}

func defaultDeps() deps {
	return deps{
		resolveDataDir: app.CtlResolveDataDir,
		instanceAddr:   app.CtlInstanceAddr,
		adminToken:     app.CtlAdminToken,
		acquireLock:    app.AcquireDataDirLock,
		isTTY: func() bool {
			fi, err := os.Stdin.Stat()
			if err != nil {
				return false
			}
			return (fi.Mode() & os.ModeCharDevice) != 0
		},
		stdin:  os.Stdin,
		stdout: os.Stdout,
		stderr: os.Stderr,
	}
}

func main() {
	os.Exit(run(os.Args[1:], defaultDeps()))
}

func run(args []string, d deps) int {
	if d.stdin == nil {
		d.stdin = strings.NewReader("")
	}
	if d.stdout == nil {
		d.stdout = io.Discard
	}
	if d.stderr == nil {
		d.stderr = io.Discard
	}
	if d.isTTY == nil {
		d.isTTY = func() bool { return false }
	}

	var activeToken string
	err := dispatch(args, d, &activeToken)
	if err == nil {
		return exitOK
	}

	code := exitRuntime
	var ee *exitError
	if errors.As(err, &ee) {
		code = ee.code
	} else if errors.Is(err, auth.ErrNotFound) {
		code = exitNotFound
	}
	msg := redactToken(err.Error(), activeToken)
	if msg != "" {
		_, _ = fmt.Fprintln(d.stderr, msg)
	}
	return code
}

type globalOpts struct {
	dataDir    string
	pluginMode bool
	rest       []string
}

func parseGlobalArgs(args []string) (globalOpts, error) {
	var opts globalOpts
	rest := make([]string, 0, len(args))
	afterDash := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if afterDash {
			rest = append(rest, arg)
			continue
		}
		if arg == "--" {
			afterDash = true
			rest = append(rest, arg)
			continue
		}
		switch {
		case arg == "--plugin" || arg == "-plugin":
			opts.pluginMode = true
		case strings.HasPrefix(arg, "--plugin=") || strings.HasPrefix(arg, "-plugin="):
			val := arg[strings.IndexByte(arg, '=')+1:]
			b, err := parseBoolValue(val)
			if err != nil {
				return opts, errWithCode(exitUsage, "无效的 --plugin 参数值: %q", val)
			}
			opts.pluginMode = b
		case arg == "--data-dir" || arg == "-data-dir":
			if i+1 >= len(args) {
				return opts, errWithCode(exitUsage, "缺少 --data-dir 参数值")
			}
			i++
			opts.dataDir = args[i]
		case strings.HasPrefix(arg, "--data-dir=") || strings.HasPrefix(arg, "-data-dir="):
			opts.dataDir = arg[strings.IndexByte(arg, '=')+1:]
		default:
			rest = append(rest, arg)
		}
	}
	opts.rest = rest
	return opts, nil
}

func parseBoolValue(v string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "t", "true", "yes":
		return true, nil
	case "0", "f", "false", "no":
		return false, nil
	default:
		return false, errors.New("invalid bool")
	}
}

type parsedFlags struct {
	bools  map[string]bool
	values map[string]string
	pos    []string
}

func parseSubFlags(args []string, boolNames, valueNames map[string]bool) (parsedFlags, error) {
	pf := parsedFlags{
		bools:  make(map[string]bool),
		values: make(map[string]string),
	}
	afterDash := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if afterDash {
			pf.pos = append(pf.pos, arg)
			continue
		}
		if arg == "--" {
			afterDash = true
			continue
		}
		if strings.HasPrefix(arg, "-") && arg != "-" {
			trimmed := strings.TrimPrefix(strings.TrimPrefix(arg, "-"), "-")
			name, val, hasEq := strings.Cut(trimmed, "=")
			if boolNames[name] {
				if hasEq {
					b, err := parseBoolValue(val)
					if err != nil {
						return pf, errWithCode(exitUsage, "无效的 --%s 参数值: %q", name, val)
					}
					pf.bools[name] = b
				} else {
					pf.bools[name] = true
				}
				continue
			}
			if valueNames[name] {
				if !hasEq {
					if i+1 >= len(args) {
						return pf, errWithCode(exitUsage, "缺少 --%s 参数值", name)
					}
					i++
					val = args[i]
				}
				pf.values[name] = val
				continue
			}
			return pf, errWithCode(exitUsage, "未知参数: %s", arg)
		}
		pf.pos = append(pf.pos, arg)
	}
	return pf, nil
}

func dispatch(args []string, d deps, activeToken *string) error {
	opts, err := parseGlobalArgs(args)
	if err != nil {
		return err
	}
	if len(opts.rest) == 0 {
		return usageError()
	}

	dataDir, err := d.resolveDataDir(opts.dataDir)
	if err != nil {
		return errWithCode(exitRuntime, "解析数据目录失败: %v", err)
	}

	cmd := opts.rest[0]
	cmdArgs := opts.rest[1:]
	switch cmd {
	case "status":
		return handleStatus(dataDir, opts.pluginMode, cmdArgs, d, activeToken)
	case "clients":
		return handleClients(dataDir, opts.pluginMode, cmdArgs, d, activeToken)
	case "-h", "--help", "help":
		printUsage(d.stdout)
		return nil
	default:
		return errWithCode(exitUsage, "未知命令: %s\n%s", cmd, usageText())
	}
}

func handleStatus(dataDir string, pluginMode bool, args []string, d deps, activeToken *string) error {
	pf, err := parseSubFlags(args, map[string]bool{"json": true}, nil)
	if err != nil {
		return err
	}
	if len(pf.pos) != 0 {
		return errWithCode(exitUsage, "status 不接受位置参数")
	}
	asJSON := pf.bools["json"]

	oc, online, err := tryOnline(dataDir, pluginMode, d, activeToken)
	if err != nil {
		return err
	}
	if online {
		raw, err := oc.statusRaw()
		if err != nil {
			return err
		}
		if asJSON {
			out := redactToken(strings.TrimRight(string(raw), "\r\n"), oc.token)
			_, _ = fmt.Fprintln(d.stdout, out)
			return nil
		}
		info := parseStatusSummary(raw, oc.addr)
		if !info.hasCounts {
			if list, lErr := oc.listClients(false); lErr == nil {
				info.activeClients = len(list)
				info.onlineClients = countOnline(list)
				info.hasCounts = true
			}
		}
		writeOnlineStatus(d.stdout, info, oc.token)
		return nil
	}

	active, err := offlineStatus(dataDir, d)
	if err != nil {
		return err
	}
	if asJSON {
		payload := map[string]any{
			"running":        false,
			"active_clients": active,
			"online_clients": 0,
		}
		return writeJSONLine(d.stdout, payload)
	}
	_, _ = fmt.Fprintf(d.stdout, "状态: 未运行\nActive 客户端: %d\n", active)
	return nil
}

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

func confirmPrompt(in io.Reader, out io.Writer, prompt string) bool {
	_, _ = fmt.Fprint(out, prompt)
	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && len(line) == 0 {
		return false
	}
	ans := strings.ToLower(strings.TrimSpace(line))
	return ans == "y" || ans == "yes"
}

func writeJSONLine(w io.Writer, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintln(w, string(b))
	return nil
}

func writeJSONLineRedacted(w io.Writer, v any, token string) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintln(w, redactToken(string(b), token))
	return nil
}

func usageText() string {
	return strings.TrimSpace(`用法: mistralctl [--data-dir <dir>] [--plugin] <command>
命令:
  clients list [--all] [--json]
  clients show <id> [--json]
  clients rename <id> <name>
  clients revoke <id> | --type <browser_extension|t3_powertools> | --all [--except-online] [--yes]
  clients prune
  clients policy [--idle 30d|90d|180d|never]
  status [--json]`)
}

func printUsage(w io.Writer) {
	_, _ = fmt.Fprintln(w, usageText())
}

func usageError() error {
	return errWithCode(exitUsage, "%s", usageText())
}
