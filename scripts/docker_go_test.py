#!/usr/bin/env python3
"""Unit tests for scripts/docker_go.py and Mistral Docker configuration guards."""
from __future__ import annotations

import hashlib
import io
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import docker_go  # noqa: E402


class VersionPolicyTest(unittest.TestCase):
    def test_parse_go_mod_version(self) -> None:
        line, ver = docker_go.parse_go_mod_version("module github.com/shusfun/mistral\n\ngo 1.26.0\n")
        self.assertEqual(line, "go 1.26.0")
        self.assertEqual(ver, (1, 26, 0))

        line2, ver2 = docker_go.parse_go_mod_version("module demo\ngo 1.26 // comment\n")
        self.assertEqual(line2, "go 1.26 // comment")
        self.assertEqual(ver2, (1, 26, 0))

        with self.assertRaises(ValueError):
            docker_go.parse_go_mod_version("module empty\n")

    def test_parse_go_version_output(self) -> None:
        line, ver = docker_go.parse_go_version_output("go version go1.26.3 linux/amd64\n")
        self.assertEqual(line, "go version go1.26.3 linux/amd64")
        self.assertEqual(ver, (1, 26, 3))

        with self.assertRaises(ValueError):
            docker_go.parse_go_version_output("not a go version")

    def test_version_compatibility_equal_higher_and_lower(self) -> None:
        go_mod = "module github.com/shusfun/mistral\n\ngo 1.26.0\n"
        self.assertEqual(
            docker_go.check_go_version_compatible(go_mod, "go version go1.26.0 linux/amd64"),
            ("go 1.26.0", "go version go1.26.0 linux/amd64"),
        )
        self.assertEqual(
            docker_go.check_go_version_compatible(go_mod, "go version go1.26.5 linux/amd64"),
            ("go 1.26.0", "go version go1.26.5 linux/amd64"),
        )
        with self.assertRaises(docker_go.DockerGoError) as ctx:
            docker_go.check_go_version_compatible(go_mod, "go version go1.25.9 linux/amd64")
        msg = str(ctx.exception)
        self.assertIn("go version go1.25.9 linux/amd64", msg)
        self.assertIn("go 1.26.0", msg)


class ComposeSpecTest(unittest.TestCase):
    def test_load_real_compose_spec(self) -> None:
        spec = docker_go.load_compose_spec(REPO_ROOT)
        self.assertEqual(spec.compose_file, "compose.go-dev.yml")
        self.assertEqual(spec.service, "go-dev")
        self.assertEqual(spec.image, "mistral-go-dev:1.26-bookworm")
        self.assertEqual(spec.cache_volume, "mistral_go_cache")

    def test_load_compose_spec_volume_key_fallback_and_quoted_values(self) -> None:
        with tempfile.TemporaryDirectory(prefix="compose-spec-") as tmp:
            root = pathlib.Path(tmp)
            (root / "compose.go-dev.yml").write_text(
                "services:\n"
                "  app:\n"
                "    image: 'example/go:1.26' # comment\n"
                "volumes:\n"
                "  shared_go_cache: {}\n",
                encoding="utf-8",
            )
            spec = docker_go.load_compose_spec(root)
            self.assertEqual(spec.service, "app")
            self.assertEqual(spec.image, "example/go:1.26")
            self.assertEqual(spec.cache_volume, "shared_go_cache")

    def test_load_compose_spec_rejects_invalid_configs(self) -> None:
        with tempfile.TemporaryDirectory(prefix="compose-spec-bad-") as tmp:
            root = pathlib.Path(tmp)
            with self.assertRaises(docker_go.DockerGoError):
                docker_go.load_compose_spec(root)

            (root / "compose.go-dev.yml").write_text(
                "services:\n  a:\n    image: x:1\n  b:\n    image: y:1\nvolumes:\n  v: {}\n",
                encoding="utf-8",
            )
            with self.assertRaises(docker_go.DockerGoError):
                docker_go.load_compose_spec(root)

            (root / "compose.go-dev.yml").write_text(
                "services:\n  a:\n    build: .\nvolumes:\n  v: {}\n",
                encoding="utf-8",
            )
            with self.assertRaises(docker_go.DockerGoError):
                docker_go.load_compose_spec(root)

            (root / "compose.go-dev.yml").write_text(
                "services:\n  a:\n    image: x:1\n",
                encoding="utf-8",
            )
            with self.assertRaises(docker_go.DockerGoError):
                docker_go.load_compose_spec(root)

            (root / "compose.go-dev.yml").write_text(
                "services:\n\ta:\n\t\timage: x:1\nvolumes:\n  v: {}\n",
                encoding="utf-8",
            )
            with self.assertRaises(docker_go.DockerGoError):
                docker_go.load_compose_spec(root)


class ModWarmTest(unittest.TestCase):
    def test_compute_mod_cache_stamp_stability_and_fallback(self) -> None:
        with tempfile.TemporaryDirectory(prefix="mod-stamp-") as tmp:
            root = pathlib.Path(tmp)
            with self.assertRaises(docker_go.DockerGoError):
                docker_go.compute_mod_cache_stamp(root)

            go_mod = root / "go.mod"
            go_mod.write_bytes(b"module demo\n\ngo 1.26.0\n")
            mod_hex = hashlib.sha256(go_mod.read_bytes()).hexdigest()[:16]
            self.assertEqual(docker_go.compute_mod_cache_stamp(root), f"/go-cache/.mod-warmed-{mod_hex}")

            go_sum = root / "go.sum"
            go_sum.write_bytes(b"example.com/pkg v1.0.0 h1:abc=\n")
            sum_hex = hashlib.sha256(go_sum.read_bytes()).hexdigest()[:16]
            stamp1 = docker_go.compute_mod_cache_stamp(root)
            stamp2 = docker_go.compute_mod_cache_stamp(root)
            self.assertEqual(stamp1, f"/go-cache/.mod-warmed-{sum_hex}")
            self.assertEqual(stamp1, stamp2)

            go_sum.write_bytes(b"example.com/pkg v1.0.1 h1:xyz=\n")
            self.assertNotEqual(docker_go.compute_mod_cache_stamp(root), stamp1)

    def test_build_mod_warm_wrapper_positional_args(self) -> None:
        inner = ["go", "test", "./a b", "-run", "Test$X"]
        stamp = "/go-cache/.mod-warmed-0123456789abcdef"
        wrapped = docker_go.build_mod_warm_wrapper(inner, stamp)
        self.assertEqual(wrapped[:2], ["sh", "-c"])
        self.assertIn('go mod download && touch "$1"', wrapped[2])
        self.assertIn('shift; exec "$@"', wrapped[2])
        self.assertEqual(wrapped[3], "--")
        self.assertEqual(wrapped[4], stamp)
        self.assertEqual(wrapped[5:], inner)

        with self.assertRaises(ValueError):
            docker_go.build_mod_warm_wrapper([], stamp)


class CommandAssemblyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.spec = docker_go.ComposeSpec(
            compose_file="compose.go-dev.yml",
            service="go-dev",
            image="example/go:test",
            cache_volume="example_cache",
        )
        self.stamp = "/go-cache/.mod-warmed-deadbeefdeadbeef"

    def test_test_command_defaults_without_count_one_and_uses_warm_wrapper(self) -> None:
        args, extra = docker_go.parse_cli(["test", "./..."])
        cmd = docker_go._build_run_command_for_args(args, extra, worktree=True, spec=self.spec, stamp_path=self.stamp)
        self.assertEqual(
            cmd,
            [
                "docker", "compose", "-f", "compose.go-dev.yml", "run", "--rm", "--no-deps",
                "-e", "GOTOOLCHAIN=local", "-e", "GOMEMLIMIT=8GiB", "go-dev",
                "sh", "-c", docker_go.MOD_WARM_SCRIPT, "--", self.stamp,
                "go", "test", "./...",
            ],
        )
        self.assertNotIn("-count=1", cmd)

    def test_test_command_with_flags_and_passthrough(self) -> None:
        args, extra = docker_go.parse_cli(
            ["test", "./internal/app", "--fresh", "--race", "--timeout", "120s", "--tags", "integration", "--", "-run", "TestFoo"]
        )
        cmd = docker_go._build_run_command_for_args(args, extra, worktree=False, spec=self.spec, stamp_path=self.stamp)
        self.assertEqual(
            cmd[-11:],
            ["go", "test", "-count=1", "-race", "-timeout", "120s", "-tags", "integration", "./internal/app", "-run", "TestFoo"],
        )

    def test_test_command_empty_targets_defaults_to_all(self) -> None:
        args, extra = docker_go.parse_cli(["test"])
        cmd = docker_go._build_run_command_for_args(args, extra, worktree=False, spec=self.spec, stamp_path=self.stamp)
        self.assertEqual(cmd[-3:], ["go", "test", "./..."])
        self.assertNotIn("-count=1", cmd)

    def test_vet_command_defaults_and_passthrough(self) -> None:
        args, extra = docker_go.parse_cli(["vet"])
        cmd = docker_go._build_run_command_for_args(args, extra, worktree=False, spec=self.spec, stamp_path=self.stamp)
        self.assertEqual(cmd[-3:], ["go", "vet", "./..."])
        self.assertIn(self.stamp, cmd)

        args2, extra2 = docker_go.parse_cli(["vet", "./cmd/berth-sidecar", "--", "-shadow"])
        cmd2 = docker_go._build_run_command_for_args(args2, extra2, worktree=False, spec=self.spec, stamp_path=self.stamp)
        self.assertEqual(cmd2[-4:], ["go", "vet", "-shadow", "./cmd/berth-sidecar"])

    def test_run_command_passthrough_variants(self) -> None:
        args, extra = docker_go.parse_cli(["run", "./scripts/gen_sidecar_contract.go", "--check"])
        cmd = docker_go._build_run_command_for_args(args, extra, worktree=False, spec=self.spec, stamp_path=self.stamp)
        self.assertEqual(cmd[-4:], ["go", "run", "./scripts/gen_sidecar_contract.go", "--check"])
        self.assertIn(self.stamp, cmd)

        args2, extra2 = docker_go.parse_cli(["run", "./scripts/gen_sidecar_contract.go"])
        cmd2 = docker_go._build_run_command_for_args(args2, extra2, worktree=False, spec=self.spec, stamp_path=self.stamp)
        self.assertEqual(cmd2[-3:], ["go", "run", "./scripts/gen_sidecar_contract.go"])

        args3, extra3 = docker_go.parse_cli(["--dry-run", "run", "./scripts/gen_sidecar_contract.go", "--check"])
        self.assertTrue(args3.dry_run)
        self.assertEqual(args3.run_args, ["./scripts/gen_sidecar_contract.go", "--check"])
        self.assertEqual(extra3, [])

        args4, _ = docker_go.parse_cli(["run", "--dry-run", "--", "./scripts/gen_sidecar_contract.go", "--check"])
        self.assertTrue(args4.dry_run)
        self.assertEqual(args4.run_args, ["./scripts/gen_sidecar_contract.go", "--check"])

        args5, extra5 = docker_go.parse_cli(["run"])
        with self.assertRaises(ValueError):
            docker_go._build_run_command_for_args(args5, extra5, worktree=False, spec=self.spec, stamp_path=self.stamp)

    def test_build_command_with_double_dash_cross_compile_and_worktree(self) -> None:
        args, extra = docker_go.parse_cli(["build", "--goos", "windows", "--goarch", "amd64", "--", "./cmd/berth-sidecar"])
        cmd = docker_go._build_run_command_for_args(args, extra, worktree=True, spec=self.spec, stamp_path=self.stamp)
        self.assertEqual(
            cmd,
            [
                "docker", "compose", "-f", "compose.go-dev.yml", "run", "--rm", "--no-deps",
                "-e", "GOTOOLCHAIN=local", "-e", "GOMEMLIMIT=8GiB",
                "-e", "GOOS=windows", "-e", "GOARCH=amd64", "-e", "CGO_ENABLED=0",
                "go-dev",
                "sh", "-c", docker_go.MOD_WARM_SCRIPT, "--", self.stamp,
                "go", "build", "-trimpath", "-buildvcs=false", "-o", "/dev/null", "./cmd/berth-sidecar",
            ],
        )

    def test_build_command_without_double_dash_and_cgo_override(self) -> None:
        args, extra = docker_go.parse_cli(["build", "--goos", "windows", "--goarch", "amd64", "--cgo", "1", "-o", "dist/sidecar.exe", "./cmd/berth-sidecar"])
        cmd = docker_go._build_run_command_for_args(args, extra, worktree=False, spec=self.spec, stamp_path=self.stamp)
        self.assertIn("CGO_ENABLED=1", cmd)
        self.assertNotIn("-buildvcs=false", cmd)
        self.assertEqual(cmd[-6:], ["go", "build", "-trimpath", "-o", "dist/sidecar.exe", "./cmd/berth-sidecar"])

    def test_build_command_respects_explicit_buildvcs_flag(self) -> None:
        args, extra = docker_go.parse_cli(["build", "--", "-buildvcs=true", "./cmd/berth-sidecar"])
        cmd = docker_go._build_run_command_for_args(args, extra, worktree=True, spec=self.spec, stamp_path=self.stamp)
        self.assertNotIn("-buildvcs=false", cmd)
        self.assertIn("-buildvcs=true", cmd)

    def test_shell_command_bypasses_mod_warm_wrapper(self) -> None:
        args, extra = docker_go.parse_cli(["shell"])
        cmd = docker_go._build_run_command_for_args(args, extra, worktree=False, spec=self.spec)
        self.assertEqual(cmd[-2:], ["go-dev", "bash"])
        self.assertNotIn(docker_go.MOD_WARM_SCRIPT, cmd)


class StatusDiagnosticsTest(unittest.TestCase):
    def _make_runner(self, du_result: subprocess.CompletedProcess[str]):
        def fake_runner(cmd: list[str], **_kw: object) -> subprocess.CompletedProcess[str]:
            if cmd[:2] == ["docker", "info"]:
                return subprocess.CompletedProcess(cmd, 0, stdout="29.0.0\n", stderr="")
            if cmd[:2] == ["docker", "version"]:
                return subprocess.CompletedProcess(cmd, 0, stdout="29.0.0\n", stderr="")
            if cmd[:3] == ["docker", "compose", "version"]:
                return subprocess.CompletedProcess(cmd, 0, stdout="5.7.0\n", stderr="")
            if cmd[:3] == ["docker", "image", "inspect"]:
                return subprocess.CompletedProcess(cmd, 0, stdout="{}\n", stderr="")
            if cmd[:3] == ["docker", "volume", "inspect"]:
                return subprocess.CompletedProcess(cmd, 0, stdout="{}\n", stderr="")
            if "version" in cmd and "--entrypoint" in cmd and "go" in cmd:
                return subprocess.CompletedProcess(cmd, 0, stdout="go version go1.26.0 linux/amd64\n", stderr="")
            if "sh" in cmd and docker_go.CACHE_USAGE_SCRIPT in cmd:
                return du_result
            raise AssertionError(f"unexpected command: {cmd}")
        return fake_runner

    def test_status_reports_not_created_with_exit_zero(self) -> None:
        spec = docker_go.ComposeSpec("compose.go-dev.yml", "go-dev", "example/go:test", "example_cache")
        du_proc = subprocess.CompletedProcess(
            ["docker"], 0,
            stdout="12M\t/go-cache\n<not created>\t/go-cache/build\n12M\t/go-cache/mod\n<not created>\t/go-cache/gopath\n",
            stderr="",
        )
        out, err = io.StringIO(), io.StringIO()
        with mock.patch("shutil.which", return_value="docker"), mock.patch("sys.stdout", out), mock.patch("sys.stderr", err):
            rc = docker_go._run_status(REPO_ROOT, spec=spec, runner=self._make_runner(du_proc))
        self.assertEqual(rc, 0)
        self.assertIn("<not created>\t/go-cache/build", out.getvalue())
        self.assertEqual(err.getvalue(), "")

    def test_status_surfaces_du_failure_and_exits_one(self) -> None:
        spec = docker_go.ComposeSpec("compose.go-dev.yml", "go-dev", "example/go:test", "example_cache")
        du_proc = subprocess.CompletedProcess(
            ["docker"], 1,
            stdout="4.0K\t/go-cache\n",
            stderr="du: cannot read directory '/go-cache/build': Permission denied\n",
        )
        out, err = io.StringIO(), io.StringIO()
        with mock.patch("shutil.which", return_value="docker"), mock.patch("sys.stdout", out), mock.patch("sys.stderr", err):
            rc = docker_go._run_status(REPO_ROOT, spec=spec, runner=self._make_runner(du_proc))
        self.assertEqual(rc, 1)
        self.assertIn("4.0K\t/go-cache", out.getvalue())
        self.assertIn("Permission denied", err.getvalue())


class RepoStaticConstraintsTest(unittest.TestCase):
    def test_docker_go_line_limit(self) -> None:
        lines = (SCRIPT_DIR / "docker_go.py").read_text(encoding="utf-8").splitlines()
        self.assertLessEqual(len(lines), 400, f"scripts/docker_go.py has {len(lines)} lines (> 400)")

    def test_docker_go_has_no_duplicate_constants_or_silenced_errors(self) -> None:
        src = (SCRIPT_DIR / "docker_go.py").read_text(encoding="utf-8")
        self.assertNotIn("mistral-go-dev:", src)
        self.assertNotIn("mistral_go_cache", src)
        self.assertNotIn("2>/dev/null", src)
        self.assertNotIn("|| true", src)

    def test_dockerfile_compose_and_dockerignore_constraints(self) -> None:
        dockerfile = (REPO_ROOT / "Dockerfile.go-dev").read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"(?im)^\s*EXPOSE\b", dockerfile), "Dockerfile.go-dev must not declare EXPOSE")
        self.assertIn("golang:1.26-bookworm", dockerfile)
        self.assertIn("GOTOOLCHAIN=local", dockerfile)

        compose = (REPO_ROOT / "compose.go-dev.yml").read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"(?im)^\s*ports\s*:", compose), "compose.go-dev.yml must not declare ports")
        self.assertIsNone(re.search(r"(?im)^\s*network_mode\s*:\s*['\"]?host\b", compose), "compose.go-dev.yml must not use host network")
        self.assertIn("name: mistral_go_cache", compose)
        self.assertIn("GOTOOLCHAIN: local", compose)

        dockerignore = (REPO_ROOT / ".dockerignore").read_text(encoding="utf-8")
        for entry in (".git", "berth/ui/node_modules/", "extension/node_modules/", "dist/", "*.p12", "*.key"):
            self.assertIn(entry, dockerignore)


if __name__ == "__main__":
    unittest.main()
