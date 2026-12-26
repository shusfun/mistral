package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/shusfun/mistral/internal/update"
)

var (
	semverRe     = regexp.MustCompile(`^v(\d+)\.(\d+)\.(\d+)$`)
	appVersionRe = regexp.MustCompile(`(?m)^var\s+Version\s*=\s*"([^"]*)"`)
)

func parseSemver(s string) ([3]int, error) {
	var parts [3]int
	m := semverRe.FindStringSubmatch(s)
	if m == nil {
		return parts, fmt.Errorf("invalid version %q (expected vX.Y.Z)", s)
	}
	for i := 0; i < 3; i++ {
		n, err := strconv.Atoi(m[i+1])
		if err != nil || n < 0 {
			return parts, fmt.Errorf("invalid version %q", s)
		}
		parts[i] = n
	}
	return parts, nil
}

func isMinorOrMajorBump(from, to [3]int) bool {
	return to[0] > from[0] || (to[0] == from[0] && to[1] > from[1])
}

func validateMinVersion(version, minVersion string) error {
	if _, err := parseSemver(version); err != nil {
		return fmt.Errorf("版本格式非法: %w", err)
	}
	if _, err := parseSemver(minVersion); err != nil {
		return fmt.Errorf("min_version 格式非法: %w", err)
	}
	if update.IsNewer(version, minVersion) {
		return fmt.Errorf("min_version %s 高于目标版本 %s", minVersion, version)
	}
	return nil
}

// extractReleaseNotes extracts the markdown body between `### <version>（` and the next `### ` or `## ` heading.
func extractReleaseNotes(content, version string) (string, error) {
	norm := strings.ReplaceAll(content, "\r\n", "\n")
	norm = strings.ReplaceAll(norm, "\r", "\n")
	prefix := "### " + version + "（"
	lines := strings.Split(norm, "\n")
	start := -1
	for i, line := range lines {
		if strings.HasPrefix(line, prefix) {
			start = i + 1
			break
		}
	}
	if start == -1 {
		return "", fmt.Errorf("docs/releases.md 缺少 %s...）小节，请先编写发布记录", prefix)
	}
	end := len(lines)
	for i := start; i < len(lines); i++ {
		if strings.HasPrefix(lines[i], "### ") || strings.HasPrefix(lines[i], "## ") {
			end = i
			break
		}
	}
	body := strings.TrimSpace(strings.Join(lines[start:end], "\n"))
	if body == "" {
		return "", fmt.Errorf("docs/releases.md 中 %s...）小节内容为空", prefix)
	}
	return body, nil
}

func hasReleaseHeading(content, version string) bool {
	norm := strings.ReplaceAll(content, "\r\n", "\n")
	norm = strings.ReplaceAll(norm, "\r", "\n")
	prefix := "### " + version + "（"
	for _, line := range strings.Split(norm, "\n") {
		if strings.HasPrefix(line, prefix) {
			return true
		}
	}
	return false
}

func readAppVersion(content string) (string, error) {
	matches := appVersionRe.FindAllStringSubmatch(content, -1)
	if len(matches) != 1 {
		return "", fmt.Errorf("%s 应恰好包含一处 var Version = \"...\"，实际找到 %d 处", appVersionRelPath, len(matches))
	}
	return matches[0][1], nil
}

func replaceAppVersion(content, newVersion string) (string, error) {
	locs := appVersionRe.FindAllStringSubmatchIndex(content, -1)
	if len(locs) != 1 {
		return "", fmt.Errorf("%s 应恰好包含一处 var Version = \"...\"，实际找到 %d 处", appVersionRelPath, len(locs))
	}
	start, end := locs[0][2], locs[0][3]
	return content[:start] + newVersion + content[end:], nil
}

type byteSpan struct {
	start int
	end   int
	value string
}

type jsonFrame struct {
	kind      byte // '{' or '['
	state     int  // for '{': 0=key/end, 1=colon, 2=value, 3=comma/end
	parentKey string
	currKey   string
}

func skipJSONWS(data []byte, i int) int {
	for i < len(data) {
		switch data[i] {
		case ' ', '\t', '\r', '\n':
			i++
		default:
			return i
		}
	}
	return i
}

func scanJSONString(data []byte, start int) (end int, unescaped string, err error) {
	if start >= len(data) || data[start] != '"' {
		return 0, "", errors.New("expected JSON string")
	}
	i := start + 1
	for i < len(data) {
		c := data[i]
		if c == '\\' {
			i += 2
			continue
		}
		if c == '"' {
			if err := json.Unmarshal(data[start:i+1], &unescaped); err != nil {
				return 0, "", err
			}
			return i + 1, unescaped, nil
		}
		i++
	}
	return 0, "", errors.New("unterminated JSON string")
}

// scanJSONVersionSpans returns value byte spans (inside quotes) for top-level "version"
// and, when includeLockRoot is true, packages[""].version.
func scanJSONVersionSpans(data []byte, includeLockRoot bool) (topSpans, lockSpans []byteSpan, err error) {
	var stack []jsonFrame
	i := skipJSONWS(data, 0)
	if i >= len(data) {
		return nil, nil, errors.New("empty JSON")
	}
	recordStringValue := func(valStart, valEnd int, val string) {
		n := len(stack)
		if n == 1 && stack[0].kind == '{' && stack[0].currKey == "version" {
			topSpans = append(topSpans, byteSpan{start: valStart + 1, end: valEnd - 1, value: val})
		}
		if includeLockRoot && n == 3 &&
			stack[0].kind == '{' &&
			stack[1].kind == '{' && stack[1].parentKey == "packages" &&
			stack[2].kind == '{' && stack[2].parentKey == "" &&
			stack[2].currKey == "version" {
			lockSpans = append(lockSpans, byteSpan{start: valStart + 1, end: valEnd - 1, value: val})
		}
	}
	advanceAfterValue := func() {
		if len(stack) == 0 {
			return
		}
		top := &stack[len(stack)-1]
		if top.kind == '{' {
			top.state = 3
		}
	}

	for i < len(data) {
		prev := i
		i = skipJSONWS(data, i)
		if i >= len(data) {
			break
		}
		if len(stack) > 0 && stack[len(stack)-1].kind == '{' {
			top := &stack[len(stack)-1]
			switch top.state {
			case 0:
				if data[i] == '}' {
					stack = stack[:len(stack)-1]
					i++
					advanceAfterValue()
					continue
				}
				if data[i] == '"' {
					end, key, err := scanJSONString(data, i)
					if err != nil {
						return nil, nil, err
					}
					top.currKey = key
					top.state = 1
					i = end
					continue
				}
				return nil, nil, fmt.Errorf("expected object key at offset %d", i)
			case 1:
				if data[i] != ':' {
					return nil, nil, fmt.Errorf("expected ':' at offset %d", i)
				}
				top.state = 2
				i++
				continue
			case 3:
				if data[i] == ',' {
					top.state = 0
					top.currKey = ""
					i++
					continue
				}
				if data[i] == '}' {
					stack = stack[:len(stack)-1]
					i++
					advanceAfterValue()
					continue
				}
				return nil, nil, fmt.Errorf("expected ',' or '}' at offset %d", i)
			}
		}

		switch data[i] {
		case '{':
			pkey := ""
			if len(stack) > 0 && stack[len(stack)-1].kind == '{' {
				pkey = stack[len(stack)-1].currKey
			}
			stack = append(stack, jsonFrame{kind: '{', state: 0, parentKey: pkey})
			i++
		case '[':
			pkey := ""
			if len(stack) > 0 && stack[len(stack)-1].kind == '{' {
				pkey = stack[len(stack)-1].currKey
			}
			stack = append(stack, jsonFrame{kind: '[', parentKey: pkey})
			i++
		case ']':
			if len(stack) == 0 || stack[len(stack)-1].kind != '[' {
				return nil, nil, fmt.Errorf("unexpected ']' at offset %d", i)
			}
			stack = stack[:len(stack)-1]
			i++
			advanceAfterValue()
		case ',':
			if len(stack) == 0 || stack[len(stack)-1].kind != '[' {
				return nil, nil, fmt.Errorf("unexpected ',' at offset %d", i)
			}
			i++
		case '"':
			end, val, err := scanJSONString(data, i)
			if err != nil {
				return nil, nil, err
			}
			recordStringValue(i, end, val)
			i = end
			advanceAfterValue()
		default:
			j := i
			for j < len(data) {
				c := data[j]
				if c == ',' || c == '}' || c == ']' || c == ' ' || c == '\t' || c == '\r' || c == '\n' {
					break
				}
				j++
			}
			if j == i {
				return nil, nil, fmt.Errorf("unexpected token %q at offset %d", data[i], i)
			}
			i = j
			advanceAfterValue()
		}
		if i == prev {
			return nil, nil, fmt.Errorf("parser stalled at offset %d", i)
		}
	}
	if len(stack) != 0 {
		return nil, nil, errors.New("unterminated JSON container")
	}
	return topSpans, lockSpans, nil
}

func readJSONTopLevelVersion(data []byte) (string, error) {
	top, _, err := scanJSONVersionSpans(data, false)
	if err != nil {
		return "", err
	}
	if len(top) != 1 {
		return "", fmt.Errorf("expected exactly 1 top-level \"version\", found %d", len(top))
	}
	return top[0].value, nil
}

func replaceJSONVersions(data []byte, newVersion string, isLockfile bool) ([]byte, error) {
	top, lock, err := scanJSONVersionSpans(data, isLockfile)
	if err != nil {
		return nil, err
	}
	if len(top) != 1 {
		return nil, fmt.Errorf("expected exactly 1 top-level \"version\", found %d", len(top))
	}
	spans := append([]byteSpan{}, top...)
	if isLockfile {
		if len(lock) > 1 {
			return nil, fmt.Errorf("expected at most 1 packages[\"\"].version, found %d", len(lock))
		}
		spans = append(spans, lock...)
	}
	out := append([]byte(nil), data...)
	for i := 0; i < len(spans); i++ {
		for j := i + 1; j < len(spans); j++ {
			if spans[j].start > spans[i].start {
				spans[i], spans[j] = spans[j], spans[i]
			}
		}
	}
	for _, sp := range spans {
		buf := make([]byte, 0, len(out)-((sp.end-sp.start)-len(newVersion)))
		buf = append(buf, out[:sp.start]...)
		buf = append(buf, newVersion...)
		buf = append(buf, out[sp.end:]...)
		out = buf
	}
	if !json.Valid(out) {
		return nil, errors.New("updated JSON is invalid")
	}
	return out, nil
}

func parsePlatformList(raw string) []string {
	var out []string
	for _, p := range strings.Split(raw, ",") {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func parseReleasePlatformsFromWorkflow(content string) ([]string, error) {
	norm := strings.ReplaceAll(content, "\r\n", "\n")
	norm = strings.ReplaceAll(norm, "\r", "\n")
	inEnv := false
	for _, line := range strings.Split(norm, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := len(line) - len(strings.TrimLeft(line, " \t"))
		if indent == 0 {
			inEnv = trimmed == "env:"
			continue
		}
		if inEnv && strings.HasPrefix(trimmed, "RELEASE_PLATFORMS:") {
			val := strings.TrimSpace(strings.TrimPrefix(trimmed, "RELEASE_PLATFORMS:"))
			val = strings.Trim(val, `"'`)
			list := parsePlatformList(val)
			if len(list) == 0 {
				return nil, errors.New("release.yml RELEASE_PLATFORMS 为空")
			}
			return list, nil
		}
	}
	return nil, errors.New("release.yml 缺少顶层 env.RELEASE_PLATFORMS")
}
