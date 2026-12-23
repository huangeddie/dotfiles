"""Unit tests for git sync and czsync; no network, Git, or Rex processes."""
import io
import json
import runpy
import subprocess
import tempfile
from contextlib import redirect_stderr, redirect_stdout
import unittest
from pathlib import Path

script = runpy.run_path(str(Path(__file__).parents[1] / "dot_local/bin/executable_git-sync"))


class ReceiverTest(unittest.TestCase):
    def test_update_keeps_path_and_branch_as_literal_arguments(self):
        sha = "a" * 40
        command = script["update_command"]("GitHub/My Repo", "feat/$test", sha)
        self.assertEqual(command[-3:], ["GitHub/My Repo", "feat/$test", sha])
        self.assertNotIn("feat/$test", command[2])

    def test_unknown_exit_is_reported_as_failure(self):
        self.assertIn("failed", script["result"](127))

    def test_receiver_finds_chezmoi_in_local_bin_when_path_omits_it(self):
        with tempfile.TemporaryDirectory() as home:
            fake = Path(home, ".local/bin/chezmoi")
            fake.parent.mkdir(parents=True)
            fake.write_text("#!/bin/sh\necho /missing-checkout\n")
            fake.chmod(0o755)
            command = script["update_command"]("", "main", "a" * 40, apply_args=["--no-tty"])
            proc = subprocess.run(command, env={"HOME": home, "PATH": "/usr/bin:/bin"},
                                  capture_output=True)
        # Getting as far as the checkout chezmoi named proves it was found.
        self.assertEqual(script["result"](proc.returncode), "skipped: missing checkout")


class FakeCommands:
    def __init__(self):
        self.root = "/home/me/GitHub/My Repo"
        # macOS resolves /home elsewhere, and git reports resolved roots.
        self.source = Path("/home/me/Configured Dotfiles").resolve()
        self.pushed_root = None
        self.discovery_status = 0
        self.dirty = False
        self.after_push = "a" * 40
        self.applies = []
        self.apply_status = 0
        self.outcomes = {}
        self.commands = {}
        self.branch = "main"
        self.push_status = 0
        self.pushes = 0
        self.jobs = []
        self.sessions_removed = []
        self.hosts = {"Mac Mini": "mini"}
        self.windows = []
        self.clients = [{"info": {"kind": "cli"}}]
        self.exit_code = 0
        self.close_status = 0

    def __call__(self, args, **options):
        def reply(data="", code=0):
            if code and options.get("check"):
                raise subprocess.CalledProcessError(code, args, stderr="unreachable")
            output = data if isinstance(data, str) else json.dumps(data)
            return subprocess.CompletedProcess(args, code, output, "")

        if args == ["chezmoi", "source-path"]:
            return reply(str(self.source) + "\n")
        if args[:2] == ["chezmoi", "apply"]:
            self.applies.append(args[2:])
            return reply(code=self.apply_status)
        if args[0] == "git":
            cwd = options.get("cwd") or self.root
            if args[1:] == ["push"]:
                self.pushes += 1
                self.pushed_root = Path(cwd)
                return reply(code=self.push_status)
            if args[1] == "status":
                return reply("?? uncommitted\n" if self.dirty else "")
            return reply({
                ("rev-parse", "--show-toplevel"): str(cwd),
                ("branch", "--show-current"): self.branch,
                ("rev-parse", "--verify", "HEAD"): self.after_push if self.pushes else "a" * 40,
            }[tuple(args[1:])] + "\n")
        if args == ["rex", "hosts", "--json"]:
            return reply({"hosts": [{"host": {"label": h}} for h in self.hosts]},
                         self.discovery_status)
        if args == ["rex", "whoami", "--json"]:
            return reply({"host_id": "local"})
        assert args[:2] == ["rex", "-S"]
        host, action = args[2:4]
        if action == "whoami":
            if self.hosts[host] is None:
                return reply(code=1)
            return reply({"host_id": self.hosts[host]})
        if action == "new":
            self.jobs.append(host)
            self.commands[host] = args[args.index("--") + 1:]
            self.path = args[-3]
            return reply({"session_id": "s", "initial_windows": [{"block_ids": ["b"]}]})
        if action == "wait" and "b" in args and "s" in args:
            code = self.outcomes.get(host, self.exit_code)
            if code is None:
                raise subprocess.TimeoutExpired(args, options["timeout"])
            return reply({"exit_code": code}, code)
        if args[3:] == ["block", "close", "-s", "s", "b"]:
            return reply(code=self.close_status)
        if args[3:] == ["session", "inspect", "s", "--json"]:
            return reply({"session_id": "s", "windows": self.windows, "clients": self.clients})
        if action == "kill":
            self.sessions_removed.append(args[4])
            return reply()
        raise AssertionError(args)


class SyncTest(unittest.TestCase):
    def run_sync(self, fake):
        return self.run_cli(fake, "git-sync")

    def run_cli(self, fake, *argv):
        self.output = io.StringIO()
        with redirect_stdout(self.output), redirect_stderr(self.output):
            return script["main"](list(argv), fake, Path("/home/me"), map)

    def test_czsync_pushes_configured_source_from_unrelated_repo(self):
        fake = FakeCommands()
        self.assertEqual(self.run_cli(fake, "czsync"), 0)
        self.assertEqual(fake.pushed_root, fake.source)
        self.assertEqual(fake.pushes, 1)

    def test_dirty_source_or_failed_push_prevents_apply_even_with_force(self):
        for dirty, push_status in [(True, 0), (False, 1)]:
            fake = FakeCommands()
            fake.dirty, fake.push_status = dirty, push_status
            self.assertNotEqual(self.run_cli(fake, "czsync", "--force"), 0)
            self.assertEqual((fake.applies, fake.jobs), ([], []))
            self.assertEqual(fake.pushes, 0 if dirty else 1)

    def test_plain_git_sync_never_applies(self):
        fake = FakeCommands()
        self.assertEqual(self.run_cli(fake, "git-sync"), 0)
        self.assertEqual(fake.applies, [])
        self.assertNotIn("--no-tty", fake.commands["Mac Mini"])

    def test_only_explicit_force_overrides_conflicts(self):
        for args, flags in [
            ([], ["--no-tty", "--error-on-conflict"]),
            (["--force"], ["--no-tty", "--force", "--keep-going"]),
        ]:
            fake = FakeCommands()
            self.assertEqual(self.run_cli(fake, "czsync", *args), 0)
            self.assertEqual(fake.applies, [flags])
            self.assertEqual(fake.commands["Mac Mini"][-len(flags):], flags)

    def test_unknown_options_and_force_on_git_sync_never_push(self):
        for argv in [("czsync", "--for"), ("git-sync", "--force")]:
            fake = FakeCommands()
            self.assertEqual(self.run_cli(fake, *argv), 2)
            self.assertEqual(fake.pushes, 0)

    def test_local_head_change_after_push_prevents_local_apply(self):
        fake = FakeCommands()
        fake.after_push = "b" * 40
        self.assertNotEqual(self.run_cli(fake, "czsync"), 0)
        self.assertEqual(fake.applies, [])
        self.assertEqual(fake.jobs, ["Mac Mini"])

    def test_invalid_source_does_not_fall_back_to_callers_repo(self):
        fake = FakeCommands()
        fake.source = ""
        self.assertNotEqual(self.run_cli(fake, "czsync"), 0)
        self.assertIn("czsync: invalid chezmoi source", self.output.getvalue())
        self.assertEqual(fake.pushes, 0)

    def test_rex_discovery_failure_still_applies_locally_and_returns_failure(self):
        fake = FakeCommands()
        fake.discovery_status = 1
        self.assertNotEqual(self.run_cli(fake, "czsync"), 0)
        self.assertEqual(len(fake.applies), 1)
        self.assertEqual(fake.jobs, [])

    def test_current_peer_reports_apply_result(self):
        fake = FakeCommands()
        fake.exit_code = 10
        self.assertEqual(self.run_cli(fake, "czsync"), 0)
        self.assertIn("Mac Mini: already current; applied", self.output.getvalue())

    def test_apply_failure_or_timeout_does_not_stop_other_hosts(self):
        fake = FakeCommands()
        fake.apply_status = 1
        fake.hosts = {"Conflict": "one", "Slow": "two", "Laptop": "three"}
        fake.outcomes = {"Conflict": 40, "Slow": None}
        self.assertNotEqual(self.run_cli(fake, "czsync"), 0)
        output = self.output.getvalue()
        self.assertIn("local: apply failed", output)
        self.assertIn("Conflict: updated; apply failed", output)
        self.assertIn("Slow: timed out", output)
        self.assertIn("Laptop: updated; applied", output)

    def test_failed_push_starts_no_jobs(self):
        fake = FakeCommands()
        fake.push_status = 1
        self.assertNotEqual(self.run_sync(fake), 0)
        self.assertEqual(fake.jobs, [])

    def test_nested_invocation_uses_repo_root(self):
        fake = FakeCommands()
        self.assertEqual(self.run_sync(fake), 0)
        self.assertEqual(fake.path, "GitHub/My Repo")
        self.assertEqual(fake.pushes, 1)

    def test_aliases_start_one_job_per_remote_host_under_its_first_label(self):
        for program in ("czsync", "git-sync"):
            with self.subTest(program=program):
                fake = FakeCommands()
                fake.hosts = {"Mini PC": "pc", "Desktop": "desktop", "minipc.example.net": "pc"}
                self.assertEqual(self.run_cli(fake, program), 0)
                self.assertEqual(fake.jobs, ["Mini PC", "Desktop"])
                self.assertNotIn("minipc.example.net", self.output.getvalue())

    def test_self_is_excluded_and_offline_peer_does_not_block_others(self):
        fake = FakeCommands()
        fake.hosts = {"Desktop": "local", "Down": None, "Mac Mini": "mini", "Laptop": "book"}
        self.assertNotEqual(self.run_sync(fake), 0)
        self.assertEqual(set(fake.jobs), {"Mac Mini", "Laptop"})
        self.assertIn("Down", self.output.getvalue())

    def test_detached_head_or_unsafe_path_stops_before_push(self):
        for root, branch in [("/home/me/app", ""), ("/tmp/app", "main"), ("/home/me", "main")]:
            fake = FakeCommands()
            fake.root, fake.branch = root, branch
            self.assertNotEqual(self.run_sync(fake), 0)
            self.assertEqual(fake.pushes, 0)

    def test_skipped_job_reports_reason_and_removes_empty_session(self):
        fake = FakeCommands()
        fake.exit_code = 22
        self.assertNotEqual(self.run_sync(fake), 0)
        self.assertIn("uncommitted", self.output.getvalue())
        self.assertEqual(fake.sessions_removed, ["s"])

    def test_cleanup_failure_preserves_successful_git_result(self):
        fake = FakeCommands()
        fake.close_status = 1
        self.assertNotEqual(self.run_sync(fake), 0)
        self.assertIn("updated", self.output.getvalue())
        self.assertIn("cleanup", self.output.getvalue())
        self.assertEqual(fake.sessions_removed, [])

    def test_empty_session_is_removed_even_with_rex_app_attached(self):
        fake = FakeCommands()
        fake.clients.append({"info": {"kind": "app"}})
        self.assertEqual(self.run_sync(fake), 0)
        self.assertEqual(fake.sessions_removed, ["s"])

    def test_new_window_in_job_session_is_preserved(self):
        fake = FakeCommands()
        fake.windows = [{"window_id": "other"}]
        self.assertEqual(self.run_sync(fake), 0)
        self.assertEqual(fake.sessions_removed, [])


if __name__ == "__main__":
    unittest.main()
