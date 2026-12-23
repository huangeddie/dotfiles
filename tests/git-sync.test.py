"""Unit tests for git sync; no network, Git, or Rex processes."""
import io
import json
import runpy
import subprocess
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


class FakeCommands:
    def __init__(self):
        self.root = "/home/me/GitHub/My Repo"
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

        if args[0] == "git":
            if args[1:] == ["push"]:
                self.pushes += 1
                return reply(code=self.push_status)
            return reply({
                ("rev-parse", "--show-toplevel"): self.root,
                ("branch", "--show-current"): self.branch,
                ("rev-parse", "--verify", "HEAD"): "a" * 40,
            }[tuple(args[1:])] + "\n")
        if args == ["rex", "hosts", "--json"]:
            return reply({"hosts": [{"host": {"label": h}} for h in self.hosts]})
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
            self.path = args[-3]
            return reply({"session_id": "s", "initial_windows": [{"block_ids": ["b"]}]})
        if action == "wait" and "b" in args and "s" in args:
            return reply({"exit_code": self.exit_code}, self.exit_code)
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
        self.output = io.StringIO()
        with redirect_stdout(self.output), redirect_stderr(self.output):
            return script["sync"](fake, Path("/home/me"), map)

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
