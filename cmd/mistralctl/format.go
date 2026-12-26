package main

import (
	"errors"
	"fmt"
	"io"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/shusfun/mistral/internal/auth"
)

func parseIdlePolicy(raw string) (int, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "30d":
		return 30, nil
	case "90d":
		return 90, nil
	case "180d":
		return 180, nil
	case "never":
		return 0, nil
	default:
		return 0, errors.New("invalid_idle_policy")
	}
}

func formatIdlePolicy(days int) string {
	switch days {
	case 0:
		return "never"
	case 30:
		return "30d"
	case 90:
		return "90d"
	case 180:
		return "180d"
	default:
		return fmt.Sprintf("%dd", days)
	}
}

func formatClientType(t string) string {
	switch t {
	case auth.ClientTypeBrowserExtension:
		return "扩展"
	case auth.ClientTypeT3PowerTools:
		return "T3 PowerTools"
	default:
		if t == "" {
			return "-"
		}
		return t
	}
}

func formatClientStatus(s string) string {
	switch s {
	case auth.StatusActive:
		return "使用中"
	case auth.StatusExpired:
		return "已过期"
	case auth.StatusRevoked:
		return "已撤销"
	case auth.StatusReplaced:
		return "已替换"
	default:
		if s == "" {
			return "-"
		}
		return s
	}
}

func formatClientName(v ClientView) string {
	if v.DisplayName != "" {
		return v.DisplayName
	}
	if v.Label != "" {
		return v.Label
	}
	return "-"
}

func formatTimeOrDefault(t *time.Time, empty string) string {
	if t == nil {
		return empty
	}
	return t.Local().Format("2006-01-02 15:04")
}

func formatBoolYesNo(b bool) string {
	if b {
		return "是"
	}
	return "否"
}

func writeClientTable(w io.Writer, views []ClientView) {
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "ID\t类型\t名称\t版本\t最近使用\t到期\t状态\t在线")
	for _, v := range views {
		ver := v.ClientVersion
		if ver == "" {
			ver = "-"
		}
		_, _ = fmt.Fprintf(
			tw,
			"%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
			v.ID,
			formatClientType(v.ClientType),
			formatClientName(v),
			ver,
			formatTimeOrDefault(v.LastUsedAt, "从未"),
			formatTimeOrDefault(v.ExpiresAt, "永不"),
			formatClientStatus(v.Status),
			formatBoolYesNo(v.Online),
		)
	}
	_ = tw.Flush()
}

func writeClientDetail(w io.Writer, v ClientView) {
	ver := v.ClientVersion
	if ver == "" {
		ver = "-"
	}
	scopes := "-"
	if len(v.Scopes) > 0 {
		scopes = strings.Join(v.Scopes, ", ")
	}
	firstAuth := "-"
	if !v.FirstAuthorizedAt.IsZero() {
		firstAuth = v.FirstAuthorizedAt.Local().Format("2006-01-02 15:04")
	}
	_, _ = fmt.Fprintf(w, "ID: %s\n", v.ID)
	_, _ = fmt.Fprintf(w, "类型: %s\n", formatClientType(v.ClientType))
	_, _ = fmt.Fprintf(w, "Client ID: %s\n", v.ClientID)
	_, _ = fmt.Fprintf(w, "名称: %s\n", formatClientName(v))
	if v.Label != "" {
		_, _ = fmt.Fprintf(w, "标签: %s\n", v.Label)
	}
	_, _ = fmt.Fprintf(w, "版本: %s\n", ver)
	_, _ = fmt.Fprintf(w, "令牌摘要: %s\n", v.TokenHint)
	_, _ = fmt.Fprintf(w, "权限: %s\n", scopes)
	_, _ = fmt.Fprintf(w, "首次授权: %s\n", firstAuth)
	_, _ = fmt.Fprintf(w, "最近重授权: %s\n", formatTimeOrDefault(v.LastReauthorizedAt, "从未"))
	_, _ = fmt.Fprintf(w, "重授权次数: %d\n", v.ReauthorizeCount)
	_, _ = fmt.Fprintf(w, "最近使用: %s\n", formatTimeOrDefault(v.LastUsedAt, "从未"))
	_, _ = fmt.Fprintf(w, "到期策略: %s\n", v.ExpiresPolicy)
	_, _ = fmt.Fprintf(w, "到期时间: %s\n", formatTimeOrDefault(v.ExpiresAt, "永不"))
	_, _ = fmt.Fprintf(w, "状态: %s\n", formatClientStatus(v.Status))
	if v.EndedAt != nil {
		_, _ = fmt.Fprintf(w, "结束时间: %s\n", formatTimeOrDefault(v.EndedAt, "-"))
		_, _ = fmt.Fprintf(w, "结束原因: %s\n", v.EndReason)
	}
	_, _ = fmt.Fprintf(w, "在线: %s\n", formatBoolYesNo(v.Online))
	_, _ = fmt.Fprintf(w, "迁移: %s\n", formatBoolYesNo(v.Migrated))
}

func writeOnlineStatus(w io.Writer, info statusSummary, cliVersion, token string) {
	serverVer := info.version
	if info.serverHeaderVersion != "" {
		serverVer = info.serverHeaderVersion
	}
	_, _ = fmt.Fprintf(w, "版本: %s\n", redactToken(serverVer, token))
	_, _ = fmt.Fprintf(w, "CLI 版本: %s\n", redactToken(cliVersion, token))
	if info.serverHeaderVersion != "" && normalizeVersionTag(info.serverHeaderVersion) != normalizeVersionTag(cliVersion) {
		_, _ = fmt.Fprintf(w, "提示: mistralctl 版本（%s）与服务端版本（%s）不一致，建议同步更新\n", redactToken(cliVersion, token), redactToken(info.serverHeaderVersion, token))
	}
	_, _ = fmt.Fprintf(w, "地址: %s\n", redactToken(info.addr, token))
	if info.hasCounts {
		_, _ = fmt.Fprintf(w, "Active 客户端: %d\n", info.activeClients)
		_, _ = fmt.Fprintf(w, "在线客户端: %d\n", info.onlineClients)
	} else {
		_, _ = fmt.Fprintln(w, "Active 客户端: -")
		_, _ = fmt.Fprintln(w, "在线客户端: -")
	}
}
