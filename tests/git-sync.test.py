"""Unit tests for git sync; no network, Git, or Rex processes."""
import runpy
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


if __name__ == "__main__":
    unittest.main()
