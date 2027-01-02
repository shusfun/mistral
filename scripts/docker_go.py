#!/usr/bin/env python3
"""Run Mistral Go tests, vet, run, and build inside Docker with named-volume caches."""
from __future__ import annotations

import argparse
import hashlib
import pathlib
import re
import shlex
import shutil
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
COMPOSE_FILE = "compose.go-dev.yml"
DEFAULT_MEM_LIMIT = "8GiB"
DEFAULT_BUILD_OUTPUT = "/dev/null"
CACHE_DIRS = ("/go-cache", "/go-cache/build", "/go-cache/mod", "/go-cache/gopath")
CACHE_USAGE_SCRIPT = (
    'rc=0; for d in "$@"; do if [ ! -e "$d" ]; then printf "<not created>\\t%s\\n" "$d"; '
    'else du -sh "$d" || rc=$?; fi; done; exit "$rc"'
)
MOD_WARM_SCRIPT = 'if [ ! -f "$1" ]; then go mod download && touch "$1"; fi; shift; exec "$@"'

_GO_MOD_RE = re.compile(r"(?m)^\s*go\s+(\d+\.\d+(?:\.\d+)?)\s*(?://.*)?$")
_GO_VERSION_RE = re.compile(r"\bgo(\d+\.\d+(?:\.\d+)?)\b")
Runner = Callable[..., subprocess.CompletedProcess[str]]


class DockerGoError(RuntimeError):
    """Domain error surfaced as a concise message and non-zero exit code."""

@dataclass(frozen=True)
class ComposeSpec:
    compose_file: str; service: str; image: str; cache_volume: str


def _strip_yaml_scalar(raw: str) -> str:
    val = raw.strip()
    if val and val[0] in ("'", '"'):
        end = val.find(val[0], 1)
        if end != -1 and (end == len(val) - 1 or val[end + 1 :].lstrip().startswith("#")):
            return val[1:end].strip()
    return val.split(" #", 1)[0].strip() if " #" in val else val

def _parse_yaml_kv(text: str) -> tuple[str, str] | None:
    if ":" not in text or text.startswith("-"):
        return None
    key, rest = text.split(":", 1)
    return (key.strip(), rest.strip()) if key.strip() else None

def _collect_yaml_section(lines: Sequence[tuple[int, str]], section: str) -> list[tuple[str, dict[str, str]]]:
    entries: list[tuple[str, dict[str, str]]] = []
    in_sec, item_ind, field_ind = False, None, None
    for indent, text in lines:
        kv = _parse_yaml_kv(text)
        if indent == 0:
            in_sec, item_ind, field_ind = bool(kv and kv[0] == section), None, None
        elif in_sec and kv:
            if item_ind is None:
                item_ind = indent
            if indent == item_ind:
                entries.append((kv[0], {}))
                field_ind = None
            elif entries and indent > item_ind:
                field_ind = indent if field_ind is None else field_ind
                if indent == field_ind:
                    entries[-1][1][kv[0]] = kv[1]
    return entries

def load_compose_spec(repo_root: pathlib.Path = REPO_ROOT, compose_file: str = COMPOSE_FILE) -> ComposeSpec:
    path = repo_root / compose_file
    if not path.is_file():
        raise DockerGoError(f"compose file not found: {path}")
    parsed: list[tuple[int, str]] = []
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        lead = raw[: len(raw) - len(raw.lstrip(" \t"))]
        if "\t" in lead:
            raise DockerGoError(f"{compose_file}:{lineno}: tabs are not supported in indentation")
        parsed.append((len(lead), stripped))
    services = _collect_yaml_section(parsed, "services")
    if len(services) != 1:
        raise DockerGoError(f"{compose_file}: expected 1 service, found {len(services)}: {[k for k, _ in services]}")
    service, svc_fields = services[0]
    image = _strip_yaml_scalar(svc_fields.get("image", ""))
    if not image:
        raise DockerGoError(f"{compose_file}: service {service!r} missing image")
    volumes = _collect_yaml_section(parsed, "volumes")
    if len(volumes) != 1:
        raise DockerGoError(f"{compose_file}: expected 1 volume, found {len(volumes)}: {[k for k, _ in volumes]}")
    vol_key, vol_fields = volumes[0]
    cache_volume = _strip_yaml_scalar(vol_fields["name"]) if "name" in vol_fields else vol_key
    if not cache_volume:
        raise DockerGoError(f"{compose_file}: empty volume name for {vol_key!r}")
    return ComposeSpec(compose_file=compose_file, service=service, image=image, cache_volume=cache_volume)

def compute_mod_cache_stamp(repo_root: pathlib.Path = REPO_ROOT) -> str:
    target = (repo_root / "go.sum") if (repo_root / "go.sum").is_file() else (repo_root / "go.mod")
    if not target.is_file():
        raise DockerGoError(f"neither go.sum nor go.mod found in {repo_root}")
    return f"/go-cache/.mod-warmed-{hashlib.sha256(target.read_bytes()).hexdigest()[:16]}"

def build_mod_warm_wrapper(inner_cmd: Sequence[str], stamp_path: str) -> list[str]:
    if not inner_cmd:
        raise ValueError("inner command must not be empty")
    return ["sh", "-c", MOD_WARM_SCRIPT, "--", stamp_path, *inner_cmd]

def parse_version_tuple(raw: str) -> tuple[int, int, int]:
    parts = raw.strip().split(".")
    if len(parts) not in (2, 3) or not all(p.isdigit() for p in parts):
        raise ValueError(f"invalid Go version string: {raw!r}")
    return (int(parts[0]), int(parts[1]), int(parts[2]) if len(parts) == 3 else 0)

def parse_go_mod_version(go_mod_text: str) -> tuple[str, tuple[int, int, int]]:
    for line in go_mod_text.splitlines():
        if m := _GO_MOD_RE.match(line):
            return (line.strip(), parse_version_tuple(m.group(1)))
    raise ValueError("go.mod does not contain a valid `go X.Y[.Z]` directive")

def parse_go_version_output(output: str) -> tuple[str, tuple[int, int, int]]:
    for line in (ln.strip() for ln in output.splitlines() if ln.strip()):
        if m := _GO_VERSION_RE.search(line):
            return (line, parse_version_tuple(m.group(1)))
    raise ValueError(f"cannot parse Go version from output: {output.strip()!r}")

def check_go_version_compatible(go_mod_text: str, go_version_output: str) -> tuple[str, str]:
    req_line, req_ver = parse_go_mod_version(go_mod_text)
    actual_line, actual_ver = parse_go_version_output(go_version_output)
    if actual_ver < req_ver:
        raise DockerGoError(
            "container Go version is older than go.mod requirement "
            f"(refusing to download toolchain with GOTOOLCHAIN=local): go.mod=`{req_line}`, container=`{actual_line}`"
        )
    return (req_line, actual_line)

def is_git_worktree(repo_root: pathlib.Path = REPO_ROOT) -> bool:
    return (repo_root / ".git").is_file()

def split_passthrough(argv: Sequence[str]) -> tuple[list[str], list[str]]:
    items = list(argv)
    if "--" in items:
        idx = items.index("--")
        return items[:idx], items[idx + 1 :]
    return items, []

def _format_cmd(cmd: Sequence[str]) -> str:
    return " ".join(shlex.quote(part) for part in cmd)

def build_compose_base_cmd(compose_file: str = COMPOSE_FILE) -> list[str]:
    return ["docker", "compose", "-f", compose_file]

def build_compose_build_cmd(spec: ComposeSpec) -> list[str]:
    return [*build_compose_base_cmd(spec.compose_file), "build", spec.service]

def build_compose_run_cmd(
    inner_cmd: Sequence[str], *, spec: ComposeSpec, env: Mapping[str, str] | None = None
) -> list[str]:
    cmd = [*build_compose_base_cmd(spec.compose_file), "run", "--rm", "--no-deps"]
    merged = {"GOTOOLCHAIN": "local", "GOMEMLIMIT": DEFAULT_MEM_LIMIT, **(env or {})}
    for key, value in merged.items():
        cmd.extend(["-e", f"{key}={value}"])
    return [*cmd, spec.service, *inner_cmd]

def build_test_inner_cmd(
    *, targets: Sequence[str], fresh: bool = False, timeout: str | None = None,
    tags: str | None = None, race: bool = False, extra: Sequence[str] = (),
) -> list[str]:
    cmd = ["go", "test", *(["-count=1"] if fresh else []), *(["-race"] if race else [])]
    if timeout:
        cmd.extend(["-timeout", timeout])
    if tags:
        cmd.extend(["-tags", tags])
    return [*cmd, *(targets or ["./..."]), *extra]

def build_vet_inner_cmd(targets: Sequence[str], extra: Sequence[str] = ()) -> list[str]:
    return ["go", "vet", *([*extra, *targets] or ["./..."])]

def build_run_inner_cmd(run_args: Sequence[str]) -> list[str]:
    if not run_args:
        raise ValueError("`run` requires a target package or Go file")
    return ["go", "run", *run_args]

def build_go_build_plan(
    *, goos: str | None = None, goarch: str | None = None, cgo: str | None = None,
    output: str = DEFAULT_BUILD_OUTPUT, targets: Sequence[str] = (),
    extra: Sequence[str] = (), worktree: bool = False,
) -> tuple[dict[str, str], list[str]]:
    env: dict[str, str] = {}
    if goos: env["GOOS"] = goos
    if goarch: env["GOARCH"] = goarch
    if cgo is not None: env["CGO_ENABLED"] = cgo
    elif goos and goos != "linux": env["CGO_ENABLED"] = "0"
    extra_flags = [a for a in extra if a.startswith("-")]
    extra_targets = [a for a in extra if not a.startswith("-")]
    has_buildvcs = any(a == "-buildvcs" or a.startswith("-buildvcs=") for a in extra)
    cmd = ["go", "build", "-trimpath"]
    if worktree and not has_buildvcs:
        cmd.append("-buildvcs=false")
    cmd.extend(["-o", output])
    if extra_flags and extra_targets:
        cmd.extend([*extra, *targets])
    else:
        cmd.extend([*extra_flags, *([*targets, *extra_targets] or ["./..."])])
    return env, cmd

def _add_common_flags(parser: argparse.ArgumentParser, *, suppress_default: bool = False) -> None:
    default: object = argparse.SUPPRESS if suppress_default else False
    parser.add_argument("--rebuild", action="store_true", default=default, help="Rebuild image before running.")
    parser.add_argument("--dry-run", action="store_true", default=default, help="Print docker commands without running.")

def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Run Mistral Go workflows inside Docker.")
    _add_common_flags(p)
    sub = p.add_subparsers(dest="command", required=True)
    pt = sub.add_parser("test", help="Run `go test` in the container.")
    _add_common_flags(pt, suppress_default=True)
    pt.add_argument("targets", nargs="*", help="Go package patterns (default: ./...).")
    pt.add_argument("--fresh", action="store_true", help="Pass -count=1 to bypass Go test cache.")
    pt.add_argument("--timeout", default=None, help="Forward -timeout to `go test`.")
    pt.add_argument("--tags", default=None, help="Forward -tags to `go test`.")
    pt.add_argument("--race", action="store_true", help="Forward -race to `go test`.")
    pv = sub.add_parser("vet", help="Run `go vet` in the container.")
    _add_common_flags(pv, suppress_default=True)
    pv.add_argument("targets", nargs="*", help="Package patterns (default: ./...).")
    pr = sub.add_parser("run", help="Run `go run` in the container with full arg passthrough.")
    _add_common_flags(pr, suppress_default=True)
    pr.add_argument("run_args", nargs=argparse.REMAINDER, help="Target file/package and args for `go run`.")
    pb = sub.add_parser("build", help="Run `go build -trimpath` in the container.")
    _add_common_flags(pb, suppress_default=True)
    for flag, kw in (("--goos", {"default": None}), ("--goarch", {"default": None}),
                     ("--cgo", {"choices": ("0", "1"), "default": None})):
        pb.add_argument(flag, **kw)
    pb.add_argument("-o", "--output", default=DEFAULT_BUILD_OUTPUT)
    pb.add_argument("targets", nargs="*", help="Target packages (default: ./...).")
    _add_common_flags(sub.add_parser("shell", help="Open an interactive bash shell."), suppress_default=True)
    _add_common_flags(sub.add_parser("status", help="Show Docker and cache volume status."), suppress_default=True)
    return p

def _consume_common_flags(items: Sequence[str], idx: int, rebuild: bool, dry_run: bool) -> tuple[int, bool, bool]:
    while idx < len(items) and items[idx] in ("--rebuild", "--dry-run"):
        rebuild = rebuild or items[idx] == "--rebuild"
        dry_run = dry_run or items[idx] == "--dry-run"
        idx += 1
    return idx, rebuild, dry_run

def _parse_run_cli(argv: Sequence[str]) -> tuple[argparse.Namespace, list[str]] | None:
    items = list(argv)
    idx, rebuild, dry_run = _consume_common_flags(items, 0, False, False)
    if idx >= len(items) or items[idx] != "run":
        return None
    idx, rebuild, dry_run = _consume_common_flags(items, idx + 1, rebuild, dry_run)
    if idx < len(items) and items[idx] == "--":
        idx += 1
    return argparse.Namespace(command="run", rebuild=rebuild, dry_run=dry_run, run_args=items[idx:]), []

def parse_cli(argv: Sequence[str]) -> tuple[argparse.Namespace, list[str]]:
    if (run_parsed := _parse_run_cli(argv)) is not None:
        return run_parsed
    head, extra = split_passthrough(argv)
    return _build_parser().parse_args(head), extra

def _run_capture(cmd: Sequence[str], *, runner: Runner = subprocess.run, cwd: pathlib.Path = REPO_ROOT) -> subprocess.CompletedProcess[str]:
    return runner(list(cmd), cwd=cwd, text=True, capture_output=True, check=False)

def _format_proc_error(proc: subprocess.CompletedProcess[str]) -> str:
    return (proc.stderr or proc.stdout or "").strip() or f"exit code {proc.returncode}"

def _require_docker(runner: Runner = subprocess.run) -> str:
    if shutil.which("docker") is None:
        raise DockerGoError("docker command not found in PATH")
    proc = _run_capture(["docker", "info", "--format", "{{.ServerVersion}}"], runner=runner)
    if proc.returncode != 0:
        raise DockerGoError(f"docker daemon unavailable: {_format_proc_error(proc)}")
    return (proc.stdout or "").strip()

def _inspect_exists(kind: str, name: str, runner: Runner = subprocess.run) -> bool:
    return _run_capture(["docker", kind, "inspect", name], runner=runner).returncode == 0

def _ensure_image(spec: ComposeSpec, *, rebuild: bool, runner: Runner = subprocess.run) -> None:
    if not rebuild and _inspect_exists("image", spec.image, runner=runner): return
    build_cmd = build_compose_build_cmd(spec)
    print(f"docker_go: building {spec.image}: {_format_cmd(build_cmd)}")
    if (rc := runner(build_cmd, cwd=REPO_ROOT, check=False).returncode) != 0:
        raise DockerGoError(f"failed to build {spec.image}: exit code {rc}")

def _verify_image_go_version(spec: ComposeSpec, repo_root: pathlib.Path = REPO_ROOT, *, runner: Runner = subprocess.run) -> tuple[str, str]:
    go_mod_text = (repo_root / "go.mod").read_text(encoding="utf-8")
    proc = _run_capture(
        ["docker", "run", "--rm", "--network", "none", "--entrypoint", "go", spec.image, "version"],
        runner=runner, cwd=repo_root,
    )
    if proc.returncode != 0:
        raise DockerGoError(f"failed to inspect Go version in {spec.image}: {_format_proc_error(proc)}")
    return check_go_version_compatible(go_mod_text, proc.stdout or "")

def _build_run_command_for_args(
    args: argparse.Namespace, extra: Sequence[str], *, worktree: bool,
    spec: ComposeSpec | None = None, stamp_path: str | None = None,
) -> list[str]:
    active = spec if spec is not None else load_compose_spec(REPO_ROOT)
    if args.command == "shell":
        return build_compose_run_cmd(["bash"], spec=active)
    stamp = stamp_path if stamp_path is not None else compute_mod_cache_stamp(REPO_ROOT)
    if args.command == "test":
        inner = build_test_inner_cmd(
            targets=args.targets, fresh=args.fresh, timeout=args.timeout,
            tags=args.tags, race=args.race, extra=extra,
        )
        return build_compose_run_cmd(build_mod_warm_wrapper(inner, stamp), spec=active)
    if args.command == "vet":
        return build_compose_run_cmd(build_mod_warm_wrapper(build_vet_inner_cmd(args.targets, extra), stamp), spec=active)
    if args.command == "run":
        return build_compose_run_cmd(build_mod_warm_wrapper(build_run_inner_cmd(args.run_args), stamp), spec=active)
    if args.command == "build":
        env, inner = build_go_build_plan(
            goos=args.goos, goarch=args.goarch, cgo=args.cgo,
            output=args.output, targets=args.targets, extra=extra, worktree=worktree,
        )
        return build_compose_run_cmd(build_mod_warm_wrapper(inner, stamp), spec=active, env=env)
    raise DockerGoError(f"unsupported command: {args.command}")

def _run_status(
    repo_root: pathlib.Path = REPO_ROOT, *, spec: ComposeSpec | None = None,
    rebuild: bool = False, runner: Runner = subprocess.run,
) -> int:
    active = spec if spec is not None else load_compose_spec(repo_root)
    server_ver = _require_docker(runner=runner)
    cli_p = _run_capture(["docker", "version", "--format", "{{.Client.Version}}"], runner=runner)
    comp_p = _run_capture(["docker", "compose", "version", "--short"], runner=runner)
    req_line, _ = parse_go_mod_version((repo_root / "go.mod").read_text(encoding="utf-8"))
    cli_ver = (cli_p.stdout or "").strip() if cli_p.returncode == 0 else "unknown"
    comp_ver = (comp_p.stdout or "").strip() if comp_p.returncode == 0 else "unknown"
    print(f"Docker CLI: {cli_ver} | Engine: {server_ver} | Compose: {comp_ver}\ngo.mod: {req_line}")
    if rebuild:
        _ensure_image(active, rebuild=True, runner=runner)
    has_image = _inspect_exists("image", active.image, runner=runner)
    print(f"Image {active.image}: {'present' if has_image else 'missing'}")
    rc = 0
    if has_image:
        try:
            _req, actual = _verify_image_go_version(active, repo_root, runner=runner)
            print(f"Container Go: {actual} (compatible)")
        except DockerGoError as exc:
            print(f"Container Go: ERROR - {exc}", file=sys.stderr)
            rc = 1
    has_volume = _inspect_exists("volume", active.cache_volume, runner=runner)
    print(f"Volume {active.cache_volume}: {'present' if has_volume else 'missing'}")
    if has_volume and has_image:
        du_proc = _run_capture(
            ["docker", "run", "--rm", "--network", "none", "-v", f"{active.cache_volume}:/go-cache:ro",
             "--entrypoint", "sh", active.image, "-c", CACHE_USAGE_SCRIPT, "--", *CACHE_DIRS],
            runner=runner, cwd=repo_root,
        )
        for line in (du_proc.stdout or "").splitlines():
            if line.strip():
                print(f"  {line}")
        if du_proc.stderr and du_proc.stderr.strip():
            print(du_proc.stderr.rstrip(), file=sys.stderr)
        if du_proc.returncode != 0:
            if not (du_proc.stderr and du_proc.stderr.strip()):
                print(f"docker_go: cache usage check failed (exit code {du_proc.returncode})", file=sys.stderr)
            rc = 1
    return rc

def main(argv: Sequence[str] | None = None) -> int:
    args, extra = parse_cli(sys.argv[1:] if argv is None else argv)
    rebuild, dry_run = bool(getattr(args, "rebuild", False)), bool(getattr(args, "dry_run", False))
    worktree = is_git_worktree(REPO_ROOT)
    try:
        spec = load_compose_spec(REPO_ROOT)
        stamp = None if args.command in ("status", "shell") else compute_mod_cache_stamp(REPO_ROOT)
        if dry_run:
            if rebuild:
                print(f"[dry-run] {_format_cmd(build_compose_build_cmd(spec))}")
            if args.command == "status":
                print(f"[dry-run] docker info --format '{{{{.ServerVersion}}}}'\n[dry-run] docker image inspect {spec.image}\n[dry-run] docker volume inspect {spec.cache_volume}")
                return 0
            print(f"[dry-run] {_format_cmd(_build_run_command_for_args(args, extra, worktree=worktree, spec=spec, stamp_path=stamp))}")
            return 0
        if args.command == "status":
            return _run_status(REPO_ROOT, spec=spec, rebuild=rebuild)
        _require_docker()
        _ensure_image(spec, rebuild=rebuild)
        _verify_image_go_version(spec, REPO_ROOT)
        cmd = _build_run_command_for_args(args, extra, worktree=worktree, spec=spec, stamp_path=stamp)
    except (DockerGoError, ValueError, OSError) as exc:
        print(f"docker_go: {exc}", file=sys.stderr)
        return 1
    print(f"docker_go: {_format_cmd(cmd)}")
    return subprocess.run(cmd, cwd=REPO_ROOT, check=False).returncode

if __name__ == "__main__":
    raise SystemExit(main())
