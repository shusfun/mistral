package main

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/shusfun/mistral/internal/update"
)

const (
	defaultMinVersion = "v0.2.0"
	defaultNotesFile  = "docs/releases.md"
	workflowRelPath   = ".github/workflows/release.yml"
	appVersionRelPath = "internal/app/app.go"
	webPkgRelPath     = "web/package.json"
	webLockRelPath    = "web/package-lock.json"
	extPkgRelPath     = "extension/package.json"
	extLockRelPath    = "extension/package-lock.json"
)

// gitRunner executes a git command in dir and returns stdout.
type gitRunner func(dir string, args ...string) (string, error)

var runGit gitRunner = defaultGitRunner

func defaultGitRunner(dir string, args ...string) (string, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg != "" {
			return stdout.String(), fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, msg)
		}
		return stdout.String(), fmt.Errorf("git %s: %w", strings.Join(args, " "), err)
	}
	return stdout.String(), nil
}

type gateResult struct {
	Name   string
	Passed bool
	Reason string
}

type verifyOptions struct {
	workDir        string
	version        string
	remote         string
	platforms      []string
	minVersion     string
	allowMinorBump bool
	git            gitRunner
}

func runPrepare(args []string, out, errOut io.Writer) error {
	fs := flag.NewFlagSet("prepare", flag.ContinueOnError)
	fs.SetOutput(errOut)
	allowMinor := fs.Bool("allow-minor-bump", false, "allow minor or major version bump")
	version, err := parseSubcommandArgs(fs, args)
	if err != nil {
		return err
	}
	root, err := resolveRepoRoot(".", runGit)
	if err != nil {
		return err
	}
	return prepareRelease(root, version, *allowMinor, runGit, out)
}

func runVerify(args []string, out, errOut io.Writer) error {
	fs := flag.NewFlagSet("verify", flag.ContinueOnError)
	fs.SetOutput(errOut)
	allowMinor := fs.Bool("allow-minor-bump", false, "allow minor or major version bump")
	remote := fs.String("remote", "origin", "git remote name")
	platforms := fs.String("platforms", strings.Join(allPlatforms, ","), "comma-separated os/arch targets")
	minVersion := fs.String("min-version", defaultMinVersion, "minimum supported version")
	version, err := parseSubcommandArgs(fs, args)
	if err != nil {
		return err
	}
	root, err := resolveRepoRoot(".", runGit)
	if err != nil {
		return err
	}
	results := verifyRelease(verifyOptions{
		workDir:        root,
		version:        version,
		remote:         *remote,
		platforms:      parsePlatformList(*platforms),
		minVersion:     *minVersion,
		allowMinorBump: *allowMinor,
		git:            runGit,
	})
	failed := 0
	for _, r := range results {
		status := "PASS"
		if !r.Passed {
			status = "FAIL"
			failed++
		}
		fmt.Fprintf(out, "%s %s：%s\n", status, r.Name, r.Reason)
	}
	if failed > 0 {
		return fmt.Errorf("release gate failed: %d/%d checks failed", failed, len(results))
	}
	return nil
}

// parseSubcommandArgs supports both `<version> [flags...]` and `[flags...] <version>`.
func parseSubcommandArgs(fs *flag.FlagSet, args []string) (string, error) {
	var version string
	parseArgs := args
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		version = args[0]
		parseArgs = args[1:]
	}
	if err := fs.Parse(parseArgs); err != nil {
		return "", err
	}
	if version == "" {
		if fs.NArg() != 1 {
			return "", fmt.Errorf("usage: %s vX.Y.Z [flags]", fs.Name())
		}
		version = fs.Arg(0)
	} else if fs.NArg() != 0 {
		return "", fmt.Errorf("unexpected arguments: %v", fs.Args())
	}
	return version, nil
}

func resolveRepoRoot(dir string, git gitRunner) (string, error) {
	out, err := git(dir, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", err
	}
	root := strings.TrimSpace(out)
	if root == "" {
		return "", errors.New("could not determine repository root")
	}
	return filepath.FromSlash(root), nil
}

func prepareRelease(workDir, version string, allowMinorBump bool, git gitRunner, out io.Writer) error {
	nextVer, err := parseSemver(version)
	if err != nil {
		return err
	}
	branchOut, err := git(workDir, "branch", "--show-current")
	if err != nil {
		return err
	}
	branch := strings.TrimSpace(branchOut)
	if branch != "main" {
		return fmt.Errorf("prepare 必须在 main 分支执行，当前分支为 %q", branch)
	}
	statusOut, err := git(workDir, "status", "--porcelain")
	if err != nil {
		return err
	}
	if strings.TrimSpace(statusOut) != "" {
		return errors.New("工作区存在未提交改动，请先清理后再执行 prepare")
	}

	appPath := filepath.Join(workDir, filepath.FromSlash(appVersionRelPath))
	appBytes, err := os.ReadFile(appPath)
	if err != nil {
		return fmt.Errorf("读取 %s 失败: %w", appVersionRelPath, err)
	}
	currentVersion, err := readAppVersion(string(appBytes))
	if err != nil {
		return err
	}
	curVer, err := parseSemver(currentVersion)
	if err != nil {
		return fmt.Errorf("%s 当前版本 %q 非法: %w", appVersionRelPath, currentVersion, err)
	}
	if !update.IsNewer(currentVersion, version) {
		return fmt.Errorf("新版本 %s 必须严格大于当前版本 %s", version, currentVersion)
	}
	if isMinorOrMajorBump(curVer, nextVer) && !allowMinorBump {
		return fmt.Errorf("从 %s 跳升至 %s 涉及次版本或主版本变更（ADR 0008），须显式传入 -allow-minor-bump", currentVersion, version)
	}

	notesPath := filepath.Join(workDir, filepath.FromSlash(defaultNotesFile))
	notesBytes, err := os.ReadFile(notesPath)
	if err != nil {
		return fmt.Errorf("读取 %s 失败: %w", defaultNotesFile, err)
	}
	if _, err := extractReleaseNotes(string(notesBytes), version); err != nil {
		return err
	}

	type pendingWrite struct {
		rel  string
		path string
		data []byte
		perm os.FileMode
	}
	var writes []pendingWrite

	appUpdated, err := replaceAppVersion(string(appBytes), version)
	if err != nil {
		return err
	}
	appInfo, err := os.Stat(appPath)
	if err != nil {
		return err
	}
	writes = append(writes, pendingWrite{appVersionRelPath, appPath, []byte(appUpdated), appInfo.Mode().Perm()})

	bareVer := strings.TrimPrefix(version, "v")
	for _, item := range []struct {
		rel  string
		lock bool
	}{
		{webPkgRelPath, false},
		{extPkgRelPath, false},
		{webLockRelPath, true},
		{extLockRelPath, true},
	} {
		p := filepath.Join(workDir, filepath.FromSlash(item.rel))
		info, statErr := os.Stat(p)
		if statErr != nil {
			if item.lock && errors.Is(statErr, os.ErrNotExist) {
				continue
			}
			return fmt.Errorf("读取 %s 失败: %w", item.rel, statErr)
		}
		orig, readErr := os.ReadFile(p)
		if readErr != nil {
			return fmt.Errorf("读取 %s 失败: %w", item.rel, readErr)
		}
		updated, repErr := replaceJSONVersions(orig, bareVer, item.lock)
		if repErr != nil {
			return fmt.Errorf("更新 %s 失败: %w", item.rel, repErr)
		}
		writes = append(writes, pendingWrite{item.rel, p, updated, info.Mode().Perm()})
	}

	for _, w := range writes {
		if err := os.WriteFile(w.path, w.data, w.perm); err != nil {
			return fmt.Errorf("写入 %s 失败: %w", w.rel, err)
		}
	}

	fmt.Fprintf(out, "已更新版本 %s -> %s：\n", currentVersion, version)
	for _, w := range writes {
		fmt.Fprintf(out, "  - %s\n", w.rel)
	}
	fmt.Fprintln(out, "下一步（本命令不提交、不打 tag）：")
	fmt.Fprintln(out, "  1. 检查改动：git diff")
	fmt.Fprintf(out, "  2. 提交并合入 main（经 PR）：chore(release): prepare %s\n", version)
	fmt.Fprintf(out, "  3. 在 main 上打附注 tag：git tag -a %s -m \"%s\"\n", version, version)
	fmt.Fprintf(out, "  4. 推送 tag：git push origin %s\n", version)
	fmt.Fprintf(out, "  5. 门禁校验：go run ./cmd/release verify %s -platforms windows/amd64\n", version)
	return nil
}

func verifyRelease(opts verifyOptions) []gateResult {
	var results []gateResult
	v := opts.version
	remote := opts.remote
	if remote == "" {
		remote = "origin"
	}
	minVer := opts.minVersion
	if minVer == "" {
		minVer = defaultMinVersion
	}
	git := opts.git
	dir := opts.workDir

	// 1. tag 格式
	targetVer, verErr := parseSemver(v)
	if verErr != nil {
		results = append(results, gateResult{"tag 格式", false, fmt.Sprintf("版本 %q 不符合 ^v\\d+\\.\\d+\\.\\d+$", v)})
	} else {
		results = append(results, gateResult{"tag 格式", true, fmt.Sprintf("版本 %s 符合 ^v\\d+\\.\\d+\\.\\d+$", v)})
	}

	// 2. 附注 tag
	tagRef := "refs/tags/" + v
	tagTypeOut, tagTypeErr := git(dir, "cat-file", "-t", tagRef)
	tagType := strings.TrimSpace(tagTypeOut)
	tagExists := tagTypeErr == nil
	if tagTypeErr != nil {
		results = append(results, gateResult{"附注 tag", false, fmt.Sprintf("读取 %s 失败: %v", tagRef, tagTypeErr)})
	} else if tagType != "tag" {
		results = append(results, gateResult{"附注 tag", false, fmt.Sprintf("%s 类型为 %s，必须是附注 tag（git tag -a）", tagRef, tagType)})
	} else {
		results = append(results, gateResult{"附注 tag", true, fmt.Sprintf("%s 为附注 tag", tagRef)})
	}

	// 3. 工作区干净
	statusOut, statusErr := git(dir, "status", "--porcelain")
	if statusErr != nil {
		results = append(results, gateResult{"工作区干净", false, statusErr.Error()})
	} else if trimmed := strings.TrimSpace(statusOut); trimmed != "" {
		count := len(strings.Split(trimmed, "\n"))
		results = append(results, gateResult{"工作区干净", false, fmt.Sprintf("存在 %d 处未提交改动", count)})
	} else {
		results = append(results, gateResult{"工作区干净", true, "工作区干净"})
	}

	// 4. 祖先校验
	remoteMain := "refs/remotes/" + remote + "/main"
	if !tagExists {
		results = append(results, gateResult{"祖先校验", false, fmt.Sprintf("本地 tag %s 不存在", v)})
	} else if _, err := git(dir, "merge-base", "--is-ancestor", tagRef+"^{commit}", remoteMain); err != nil {
		results = append(results, gateResult{"祖先校验", false, fmt.Sprintf("tag %s 指向的提交不是 %s/main 的祖先", v, remote)})
	} else {
		results = append(results, gateResult{"祖先校验", true, fmt.Sprintf("tag %s 指向的提交是 %s/main 的祖先", v, remote)})
	}

	// 5. 远端 tag 一致
	if !tagExists {
		results = append(results, gateResult{"远端 tag 一致", false, fmt.Sprintf("本地 tag %s 不存在", v)})
	} else {
		localOIDOut, localErr := git(dir, "rev-parse", tagRef)
		remoteOut, remoteErr := git(dir, "ls-remote", "--tags", remote, tagRef)
		if localErr != nil {
			results = append(results, gateResult{"远端 tag 一致", false, localErr.Error()})
		} else if remoteErr != nil {
			results = append(results, gateResult{"远端 tag 一致", false, fmt.Sprintf("查询远端 %s 失败: %v", remote, remoteErr)})
		} else {
			localOID := strings.TrimSpace(localOIDOut)
			remoteOID := ""
			for _, line := range strings.Split(strings.ReplaceAll(remoteOut, "\r\n", "\n"), "\n") {
				fields := strings.Fields(line)
				if len(fields) == 2 && fields[1] == tagRef {
					remoteOID = fields[0]
					break
				}
			}
			switch {
			case remoteOID == "":
				results = append(results, gateResult{"远端 tag 一致", false, fmt.Sprintf("远端 %s 不存在 %s", remote, tagRef)})
			case remoteOID != localOID:
				results = append(results, gateResult{"远端 tag 一致", false, fmt.Sprintf("远端 %s 与本地 %s 不一致", remoteOID, localOID)})
			default:
				short := localOID
				if len(short) > 12 {
					short = short[:12]
				}
				results = append(results, gateResult{"远端 tag 一致", true, fmt.Sprintf("远端 %s %s 与本地一致 (%s)", remote, tagRef, short)})
			}
		}
	}

	// 6. 四处版本一致（从 tag 指向提交读取）
	var releaseNotesContent string
	releaseNotesReadOK := false
	if !tagExists {
		results = append(results, gateResult{"四处版本一致", false, fmt.Sprintf("本地 tag %s 不存在", v)})
	} else {
		var mismatches []string
		bareVer := strings.TrimPrefix(v, "v")

		if content, err := git(dir, "show", v+":"+appVersionRelPath); err != nil {
			mismatches = append(mismatches, fmt.Sprintf("%s 读取失败", appVersionRelPath))
		} else if got, err := readAppVersion(content); err != nil {
			mismatches = append(mismatches, err.Error())
		} else if got != v {
			mismatches = append(mismatches, fmt.Sprintf("%s=%s（期望 %s）", appVersionRelPath, got, v))
		}

		for _, pkg := range []string{webPkgRelPath, extPkgRelPath} {
			if content, err := git(dir, "show", v+":"+pkg); err != nil {
				mismatches = append(mismatches, fmt.Sprintf("%s 读取失败", pkg))
			} else if got, err := readJSONTopLevelVersion([]byte(content)); err != nil {
				mismatches = append(mismatches, fmt.Sprintf("%s: %v", pkg, err))
			} else if got != bareVer {
				mismatches = append(mismatches, fmt.Sprintf("%s=%s（期望 %s）", pkg, got, bareVer))
			}
		}

		if content, err := git(dir, "show", v+":"+defaultNotesFile); err != nil {
			mismatches = append(mismatches, fmt.Sprintf("%s 读取失败", defaultNotesFile))
		} else {
			releaseNotesContent = content
			releaseNotesReadOK = true
			if !hasReleaseHeading(content, v) {
				mismatches = append(mismatches, fmt.Sprintf("%s 缺少 ### %s（ 小节", defaultNotesFile, v))
			}
		}

		if len(mismatches) > 0 {
			results = append(results, gateResult{"四处版本一致", false, strings.Join(mismatches, "；")})
		} else {
			results = append(results, gateResult{"四处版本一致", true, fmt.Sprintf("四处版本均为 %s", v)})
		}
	}

	// 7. 严格递增
	if verErr != nil {
		results = append(results, gateResult{"严格递增", false, "目标版本格式非法，无法比较"})
	} else if tagsOut, err := git(dir, "tag", "-l", "v*.*.*"); err != nil {
		results = append(results, gateResult{"严格递增", false, err.Error()})
	} else {
		maxTag := ""
		var maxVer [3]int
		for _, line := range strings.Split(strings.ReplaceAll(tagsOut, "\r\n", "\n"), "\n") {
			t := strings.TrimSpace(line)
			if t == "" || t == v {
				continue
			}
			parsed, err := parseSemver(t)
			if err != nil {
				continue
			}
			if maxTag == "" || update.IsNewer(maxTag, t) {
				maxTag = t
				maxVer = parsed
			}
		}
		switch {
		case maxTag == "":
			results = append(results, gateResult{"严格递增", true, "无其他 v*.*.* tag，视为首个版本"})
		case !update.IsNewer(maxTag, v):
			results = append(results, gateResult{"严格递增", false, fmt.Sprintf("版本 %s 未严格大于现有最大 tag %s", v, maxTag)})
		case isMinorOrMajorBump(maxVer, targetVer) && !opts.allowMinorBump:
			results = append(results, gateResult{"严格递增", false, fmt.Sprintf("从 %s 跳升至 %s 跨次版本或主版本，需显式传入 -allow-minor-bump", maxTag, v)})
		case isMinorOrMajorBump(maxVer, targetVer):
			results = append(results, gateResult{"严格递增", true, fmt.Sprintf("版本 %s 严格大于 %s（已允许跨次版本/主版本）", v, maxTag)})
		default:
			results = append(results, gateResult{"严格递增", true, fmt.Sprintf("版本 %s 严格大于现有最大 tag %s", v, maxTag)})
		}
	}

	// 8. 发布说明可生成
	if !tagExists {
		results = append(results, gateResult{"发布说明可生成", false, fmt.Sprintf("本地 tag %s 不存在", v)})
	} else if !releaseNotesReadOK {
		results = append(results, gateResult{"发布说明可生成", false, fmt.Sprintf("无法从 %s 读取 %s", v, defaultNotesFile)})
	} else if notes, err := extractReleaseNotes(releaseNotesContent, v); err != nil {
		results = append(results, gateResult{"发布说明可生成", false, err.Error()})
	} else if err := validateMinVersion(v, minVer); err != nil {
		results = append(results, gateResult{"发布说明可生成", false, err.Error()})
	} else {
		results = append(results, gateResult{"发布说明可生成", true, fmt.Sprintf("发布说明非空（%d 字节），min_version=%s <= %s", len(notes), minVer, v)})
	}

	// 9. 平台配置
	if len(opts.platforms) == 0 {
		results = append(results, gateResult{"平台配置", false, "-platforms 不能为空"})
	} else {
		var unknown []string
		for _, p := range opts.platforms {
			if _, ok := knownPlatforms[p]; !ok {
				unknown = append(unknown, p)
			}
		}
		if len(unknown) > 0 {
			results = append(results, gateResult{"平台配置", false, fmt.Sprintf("未知平台: %s", strings.Join(unknown, ", "))})
		} else if !tagExists {
			results = append(results, gateResult{"平台配置", false, fmt.Sprintf("本地 tag %s 不存在，无法校验 %s", v, workflowRelPath)})
		} else if wf, err := git(dir, "show", v+":"+workflowRelPath); err != nil {
			results = append(results, gateResult{"平台配置", false, fmt.Sprintf("读取 %s:%s 失败: %v", v, workflowRelPath, err)})
		} else if wfPlatforms, err := parseReleasePlatformsFromWorkflow(wf); err != nil {
			results = append(results, gateResult{"平台配置", false, err.Error()})
		} else if strings.Join(opts.platforms, ",") != strings.Join(wfPlatforms, ",") {
			results = append(results, gateResult{"平台配置", false, fmt.Sprintf("传入平台 [%s] 与 release.yml RELEASE_PLATFORMS [%s] 不一致", strings.Join(opts.platforms, ","), strings.Join(wfPlatforms, ","))})
		} else {
			results = append(results, gateResult{"平台配置", true, fmt.Sprintf("平台 [%s] 均受支持且与 release.yml 一致", strings.Join(opts.platforms, ","))})
		}
	}

	return results
}
