package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type wfStep struct {
	name      string
	uses      string
	with      map[string]string
	run       string
	hasRunKey bool
}

func parseWorkflowForTest(t *testing.T, content string) (pushTags []string, dispatchInputs []string, jobs map[string][]wfStep) {
	t.Helper()
	norm := strings.ReplaceAll(content, "\r\n", "\n")
	lines := strings.Split(norm, "\n")
	jobs = map[string][]wfStep{}

	var section string      // on, jobs, etc.
	var onSub string        // push, workflow_dispatch
	var inPushTags bool     // inside on.push.tags
	var inDispatchIn bool   // inside on.workflow_dispatch.inputs
	var currJob string      // current job key under jobs:
	var inSteps bool        // inside jobs.<job>.steps
	var inWith bool         // inside step.with
	var inRunBlock bool     // inside step.run: |
	var runIndent int       // indent baseline for block scalar
	var withIndent int      // indent of with: key
	var currStep *wfStep    // current step pointer

	flushStep := func() {
		if currStep != nil && currJob != "" {
			jobs[currJob] = append(jobs[currJob], *currStep)
			currStep = nil
		}
		inWith = false
		inRunBlock = false
	}

	for _, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		indent := len(raw) - len(strings.TrimLeft(raw, " "))
		if inRunBlock {
			if trimmed == "" || indent > runIndent {
				if currStep != nil {
					currStep.run += trimmed + "\n"
				}
				continue
			}
			inRunBlock = false
		}
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if indent == 0 {
			flushStep()
			currJob = ""
			inSteps = false
			onSub = ""
			inPushTags = false
			inDispatchIn = false
			if k, _, ok := strings.Cut(trimmed, ":"); ok {
				section = strings.TrimSpace(k)
			}
			continue
		}
		switch section {
		case "on":
			if indent == 2 {
				onSub, _, _ = strings.Cut(trimmed, ":")
				inPushTags = false
				inDispatchIn = false
				continue
			}
			if onSub == "push" && indent == 4 && strings.HasPrefix(trimmed, "tags:") {
				rest := strings.TrimSpace(strings.TrimPrefix(trimmed, "tags:"))
				if rest == "" {
					inPushTags = true
				} else if strings.HasPrefix(rest, "[") && strings.HasSuffix(rest, "]") {
					inner := strings.TrimSpace(rest[1 : len(rest)-1])
					for _, item := range strings.Split(inner, ",") {
						val := strings.Trim(strings.TrimSpace(item), `"'`)
						if val != "" {
							pushTags = append(pushTags, val)
						}
					}
				}
				continue
			}
			if inPushTags && strings.HasPrefix(trimmed, "- ") {
				pushTags = append(pushTags, strings.Trim(strings.TrimSpace(strings.TrimPrefix(trimmed, "- ")), `"'`))
				continue
			}
			if onSub == "workflow_dispatch" && indent == 4 && strings.HasPrefix(trimmed, "inputs:") {
				inDispatchIn = true
				continue
			}
			if inDispatchIn && indent == 6 {
				if k, _, ok := strings.Cut(trimmed, ":"); ok {
					dispatchInputs = append(dispatchInputs, strings.TrimSpace(k))
				}
			}
		case "jobs":
			if indent == 2 {
				flushStep()
				if k, _, ok := strings.Cut(trimmed, ":"); ok {
					currJob = strings.TrimSpace(k)
				}
				inSteps = false
				continue
			}
			if indent == 4 && trimmed == "steps:" {
				inSteps = true
				continue
			}
			if !inSteps {
				continue
			}
			if indent == 6 && strings.HasPrefix(trimmed, "- ") {
				flushStep()
				s := wfStep{with: map[string]string{}}
				currStep = &s
				rest := strings.TrimSpace(strings.TrimPrefix(trimmed, "- "))
				if k, v, ok := strings.Cut(rest, ":"); ok {
					k, v = strings.TrimSpace(k), strings.TrimSpace(v)
					switch k {
					case "name":
						s.name = strings.Trim(v, `"'`)
					case "uses":
						s.uses = strings.Trim(v, `"'`)
					}
				}
				continue
			}
			if currStep == nil {
				continue
			}
			if inWith {
				if indent > withIndent {
					if k, v, ok := strings.Cut(trimmed, ":"); ok {
						currStep.with[strings.TrimSpace(k)] = strings.Trim(strings.TrimSpace(v), `"'`)
					}
					continue
				}
				inWith = false
			}
			if indent == 8 {
				k, v, ok := strings.Cut(trimmed, ":")
				if !ok {
					continue
				}
				k, v = strings.TrimSpace(k), strings.TrimSpace(v)
				switch k {
				case "name":
					currStep.name = strings.Trim(v, `"'`)
				case "uses":
					currStep.uses = strings.Trim(v, `"'`)
				case "with":
					inWith = true
					withIndent = indent
				case "run":
					currStep.hasRunKey = true
					if v == "|" || v == ">" || v == "|-" || v == ">-" {
						inRunBlock = true
						runIndent = indent
					} else {
						currStep.run = v
					}
				}
			}
		}
	}
	flushStep()
	return pushTags, dispatchInputs, jobs
}

func TestReleaseWorkflowContract(t *testing.T) {
	path := filepath.Join("..", "..", ".github", "workflows", "release.yml")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	content := string(raw)
	if strings.Contains(content, "inputs.publish") {
		t.Fatal("release.yml must not reference inputs.publish")
	}

	pushTags, dispatchInputs, jobs := parseWorkflowForTest(t, content)
	if len(pushTags) != 1 || pushTags[0] != "v*.*.*" {
		t.Fatalf("on.push.tags = %v, want [v*.*.*]", pushTags)
	}
	if len(dispatchInputs) != 1 || dispatchInputs[0] != "version" {
		t.Fatalf("workflow_dispatch.inputs = %v, want [version]", dispatchInputs)
	}

	platforms, err := parseReleasePlatformsFromWorkflow(content)
	if err != nil || len(platforms) == 0 {
		t.Fatalf("RELEASE_PLATFORMS parse failed: %v %v", platforms, err)
	}

	checkoutCount := 0
	for jobName, steps := range jobs {
		for _, s := range steps {
			if strings.HasPrefix(s.uses, "actions/checkout@") {
				checkoutCount++
				if s.with["fetch-depth"] != "0" {
					t.Errorf("job %s checkout fetch-depth = %q, want 0", jobName, s.with["fetch-depth"])
				}
				if s.with["fetch-tags"] != "true" {
					t.Errorf("job %s checkout fetch-tags = %q, want true", jobName, s.with["fetch-tags"])
				}
			}
		}
	}
	if checkoutCount != len(jobs) || checkoutCount == 0 {
		t.Fatalf("expected checkout in all %d jobs, found %d", len(jobs), checkoutCount)
	}

	mgrSteps := jobs["manager"]
	gateIdx := -1
	firstBuildIdx := -1
	hasPubKeyCheck := false
	for i, s := range mgrSteps {
		if s.name == "Release gate" && strings.Contains(s.run, "cmd/release verify") && strings.Contains(s.run, `git fetch --force origin "refs/tags/$VERSION:refs/tags/$VERSION"`) {
			gateIdx = i
		}
		if firstBuildIdx == -1 && (strings.Contains(s.run, "npm ci") || strings.Contains(s.run, "go build")) {
			firstBuildIdx = i
		}
		if strings.Contains(s.run, `test -n "$UPDATE_PUBLIC_KEY"`) {
			hasPubKeyCheck = true
		}
		if strings.Contains(s.run, "require('./web/package.json').version") || strings.Contains(s.run, "require('./extension/package.json').version") {
			t.Errorf("manager step %q still contains legacy package.json shell check", s.name)
		}
	}
	if gateIdx == -1 {
		t.Fatal("manager job missing Release gate step running cmd/release verify")
	}
	if firstBuildIdx == -1 || gateIdx >= firstBuildIdx {
		t.Fatalf("Release gate (idx %d) must precede first npm ci/go build step (idx %d)", gateIdx, firstBuildIdx)
	}
	if !hasPubKeyCheck {
		t.Fatal("manager job must retain UPDATE_PUBLIC_KEY non-empty check")
	}

	hasMistralctlBuild := false
	for _, s := range mgrSteps {
		for _, line := range strings.Split(s.run, "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.Contains(trimmed, "go build") && strings.Contains(trimmed, "dist/mistralctl") && strings.Contains(trimmed, "./cmd/mistralctl") {
				hasMistralctlBuild = true
				if strings.Contains(trimmed, "windowsgui") || strings.Contains(trimmed, "$gui") {
					t.Fatalf("mistralctl build command must not use windowsgui/$gui: %q", trimmed)
				}
				if !strings.Contains(trimmed, "internal/app.Version=$VERSION") {
					t.Fatalf("mistralctl build command must inject internal/app.Version=$VERSION: %q", trimmed)
				}
			}
		}
	}
	if !hasMistralctlBuild {
		t.Fatal("manager job missing go build step for dist/mistralctl from ./cmd/mistralctl")
	}

	metaSteps := jobs["metadata"]
	hasNotesFlag := false
	hasClobberUpload := false
	for _, s := range metaSteps {
		if s.name == "Sign metadata" && strings.Contains(s.run, "-notes-file docs/releases.md") {
			hasNotesFlag = true
		}
		if s.name == "Publish release" && strings.Contains(s.run, "gh release upload") && strings.Contains(s.run, "--clobber") {
			hasClobberUpload = true
		}
	}
	if !hasNotesFlag {
		t.Fatal("metadata Sign metadata step must pass -notes-file docs/releases.md")
	}
	if !hasClobberUpload {
		t.Fatal("metadata Publish release step must use gh release upload --clobber on dispatch")
	}
}
