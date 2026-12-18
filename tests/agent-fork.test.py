"""Unit tests: the multiplexer CLIs, the record file, exec and spawn are fakes."""
import io
import json
import runpy
import unittest
from contextlib import redirect_stderr
from pathlib import Path

script = runpy.run_path(str(Path(__file__).parents[1] / "dot_local/bin/executable_agent-fork"))
ForkError = script["ForkError"]
Harness, Process, Plan = script["Harness"], script["Process"], script["Plan"]
Herdr, Rex = script["Herdr"], script["Rex"]
parse_source, parse_harnesses = script["parse_source"], script["parse_harnesses"]
match_harness, plan_fork = script["match_harness"], script["plan_fork"]
type_when_idle, main = script["type_when_idle"], script["main"]
launcher_config_path = script["launcher_config_path"]

JETSKI = Harness(
    name="jetski",
    command="jetski",
    fork_args=("--conversation", "{id}"),
    fork_input="/fork",
    session_record="~/.local/state/agents/{pane}.json",
)
CLAUDE = Harness(name="claude", command="claude", fork_args=("--continue", "--fork-session"))
PI = Harness(name="pi", command="pi")
SOURCE = Process(names=("bash", "jetski"), cwd="/work/project")
HOME = "/home/me"

CONFIG = """
[harnesses.claude]
command = "claude"
model_flag = "--model"
fork_args = ["--continue", "--fork-session"]
models = ["opus"]

[harnesses.jetski]
command = "jetski"
fork_args = ["--conversation", "{id}"]
fork_input = "/fork"
session_record = "~/.local/state/agents/{pane}.json"

[harnesses.pi]
command = "pi"
"""


def records(files):
    """A fake record reader over `files`, a dict of path to text."""
    def read(path):
        if path not in files:
            raise FileNotFoundError(path)
        return files[path]
    return read


class FakeRunner:
    """Replies to each argv prefix with canned stdout; records every call."""

    def __init__(self, replies):
        self.replies = replies
        self.calls = []

    def __call__(self, argv, env=None):
        self.calls.append((list(argv), env))
        for prefix, reply in self.replies.items():
            if tuple(argv[: len(prefix)]) == prefix:
                if isinstance(reply, Exception):
                    raise reply
                return reply
        return ""


class ParseSourceTest(unittest.TestCase):
    def test_herdr_source_gives_kind_and_terminal(self):
        self.assertEqual(parse_source("herdr:t3d"), ("herdr", "t3d"))

    def test_rex_source_keeps_the_colon_inside_the_block_id(self):
        self.assertEqual(parse_source("rex:block:01a2"), ("rex", "block:01a2"))

    def test_unknown_kind_is_rejected(self):
        with self.assertRaises(ForkError):
            parse_source("tmux:%1")

    def test_missing_pane_is_rejected(self):
        with self.assertRaises(ForkError):
            parse_source("herdr:")


class ParseHarnessesTest(unittest.TestCase):
    def test_reads_fork_settings_of_each_harness(self):
        by_name = {h.name: h for h in parse_harnesses(CONFIG)}

        self.assertEqual(by_name["jetski"], JETSKI)
        self.assertEqual(by_name["claude"], CLAUDE)
        self.assertEqual(by_name["pi"], PI)

    def test_id_placeholder_without_session_record_is_rejected(self):
        text = '[harnesses.x]\ncommand = "x"\nfork_args = ["--resume", "{id}"]\n'

        with self.assertRaisesRegex(ForkError, "session_record"):
            parse_harnesses(text)

    def test_fork_input_without_fork_args_is_rejected(self):
        text = '[harnesses.x]\ncommand = "x"\nfork_input = "/fork"\n'

        with self.assertRaisesRegex(ForkError, "fork_args"):
            parse_harnesses(text)


class LauncherConfigPathTest(unittest.TestCase):
    def test_explicit_config_wins_over_xdg_and_home(self):
        env = {"AGENT_LAUNCHER_CONFIG": "/tmp/c.toml", "XDG_CONFIG_HOME": "/xdg"}

        self.assertEqual(launcher_config_path(env, HOME), "/tmp/c.toml")

    def test_xdg_config_home_wins_over_home(self):
        self.assertEqual(
            launcher_config_path({"XDG_CONFIG_HOME": "/xdg"}, HOME),
            "/xdg/agent-launcher/config.toml",
        )

    def test_default_is_under_the_home_config_folder(self):
        self.assertEqual(launcher_config_path({}, HOME), "/home/me/.config/agent-launcher/config.toml")


class MatchHarnessTest(unittest.TestCase):
    def test_matches_the_harness_whose_command_is_a_process_name(self):
        self.assertEqual(match_harness([CLAUDE, JETSKI], ("bash", "jetski")), JETSKI)

    def test_plain_shell_matches_no_harness(self):
        self.assertIsNone(match_harness([CLAUDE, JETSKI], ("bash",)))


class PlanForkTest(unittest.TestCase):
    def test_flag_harness_starts_with_its_fork_args_in_the_source_folder(self):
        plan = plan_fork(CLAUDE, SOURCE, "t3d", records({}), HOME)

        self.assertEqual(plan, Plan(("claude", "--continue", "--fork-session"), "/work/project", None))

    def test_recorded_harness_resumes_the_source_conversation_then_types_its_input(self):
        files = {"/home/me/.local/state/agents/t3d.json": json.dumps({"conversation": "c-1"})}

        plan = plan_fork(JETSKI, SOURCE, "t3d", records(files), HOME)

        self.assertEqual(plan, Plan(("jetski", "--conversation", "c-1"), "/work/project", "/fork"))

    def test_harness_without_fork_args_cannot_fork(self):
        with self.assertRaisesRegex(ForkError, "pi cannot fork"):
            plan_fork(PI, SOURCE, "t3d", records({}), HOME)

    def test_missing_record_says_the_agent_has_not_finished_a_turn(self):
        with self.assertRaisesRegex(ForkError, "finishes a turn"):
            plan_fork(JETSKI, SOURCE, "t3d", records({}), HOME)

    def test_unreadable_record_is_reported_as_missing(self):
        files = {"/home/me/.local/state/agents/t3d.json": "not json"}

        with self.assertRaisesRegex(ForkError, "finishes a turn"):
            plan_fork(JETSKI, SOURCE, "t3d", records(files), HOME)


class TypeWhenIdleTest(unittest.TestCase):
    def run_typist(self, states, attempts=10):
        states, sent, sleeps = iter(states), [], []
        typed = type_when_idle(
            status=lambda: next(states),
            send=sent.append,
            sleep=sleeps.append,
            text="/fork",
            attempts=attempts,
            interval=0.5,
        )
        return typed, sent, sleeps

    def test_waits_until_the_program_reports_idle_then_sends_once(self):
        typed, sent, sleeps = self.run_typist([None, None, "idle"])

        self.assertTrue(typed)
        self.assertEqual(sent, ["/fork"])
        self.assertEqual(sleeps, [0.5, 0.5])

    def test_done_counts_as_idle(self):
        typed, sent, _ = self.run_typist(["done"])

        self.assertTrue(typed)
        self.assertEqual(sent, ["/fork"])

    def test_retries_when_the_pane_refuses_input_while_it_still_starts(self):
        refusals, sent, sleeps = [ForkError("still starting"), ForkError("still starting")], [], []

        def send(text):
            if refusals:
                raise refusals.pop()
            sent.append(text)

        typed = type_when_idle(
            status=lambda: "idle", send=send, sleep=sleeps.append, text="/fork", attempts=10, interval=0.5
        )

        self.assertTrue(typed)
        self.assertEqual(sent, ["/fork"])
        self.assertEqual(sleeps, [0.5, 0.5])

    def test_failed_status_lookup_counts_as_not_ready(self):
        lookups, sent = [ForkError("hc get failed")], []

        def status():
            if lookups:
                raise lookups.pop()
            return "idle"

        typed = type_when_idle(
            status=status, send=sent.append, sleep=lambda _: None, text="/fork", attempts=10, interval=0.5
        )

        self.assertTrue(typed)
        self.assertEqual(sent, ["/fork"])

    def test_gives_up_without_sending_when_the_program_never_settles(self):
        typed, sent, sleeps = self.run_typist(["working"] * 3, attempts=3)

        self.assertFalse(typed)
        self.assertEqual(sent, [])
        self.assertEqual(len(sleeps), 3)


HC_VIEW = json.dumps({
    "argv": ["/bin/bash"],
    "cwd": "/home/me",
    "foreground": {
        "argv": ["bash", "/home/me/.local/bin/jetski", "--model", "X"],
        "cwd": "/work/project",
    },
    "status": {"app": "jetski", "state": "idle"},
})


class HerdrTest(unittest.TestCase):
    def test_process_reads_names_and_folder_of_the_foreground_program(self):
        runner = FakeRunner({("hc", "get"): HC_VIEW})

        process = Herdr(runner, {}).process("t3d")

        self.assertEqual(process, Process(("bash", "jetski"), "/work/project"))
        self.assertEqual(runner.calls[0][0], ["hc", "get", "t3d"])

    def test_process_of_an_idle_shell_has_only_the_shell_name(self):
        view = json.dumps({"argv": ["/bin/bash"], "cwd": "/home/me", "foreground": None, "status": None})

        process = Herdr(FakeRunner({("hc", "get"): view}), {}).process("t3d")

        self.assertEqual(process, Process(("bash",), "/home/me"))

    def test_status_is_the_reported_state_or_none(self):
        self.assertEqual(Herdr(FakeRunner({("hc", "get"): HC_VIEW}), {}).status("t3d"), "idle")
        self.assertIsNone(Herdr(FakeRunner({("hc", "get"): "{}"}), {}).status("t3d"))

    def test_send_types_as_a_person_not_as_the_sending_terminal(self):
        runner = FakeRunner({})
        env = {"HC_TERMINAL_ID": "t9", "HC_SCOPE": "s", "PATH": "/bin"}

        Herdr(runner, env).send("t9", "/fork")

        self.assertEqual(runner.calls, [(["hc", "send", "t9", "/fork"], {"PATH": "/bin"})])

    def test_own_pane_is_the_terminal_this_process_runs_in(self):
        self.assertEqual(Herdr(FakeRunner({}), {"HC_TERMINAL_ID": "t9"}).own_pane(), "t9")


REX_ENV = {"REX_SESSION": "session:1", "REX_BLOCK": "block:9"}
REX_DO = ("rex", "--autostart=false", "do", "-s", "session:1", "-b", "block:2")
REX_PROCESS = json.dumps({
    "foreground": {"name": "cli", "invoked_path": "/home/me/.cache/jetski/agy", "argv0": "agy", "cwd": "/work/project"},
})
REX_STATUS = json.dumps({"records": [{"state": "idle", "app": "jetski"}]})


class RexTest(unittest.TestCase):
    def rex(self):
        runner = FakeRunner({
            REX_DO + ("com.superlogical.terminal.process",): REX_PROCESS,
            REX_DO + ("com.superlogical.terminal.program_status",): REX_STATUS,
        })
        return Rex(runner, REX_ENV), runner

    def test_process_names_include_the_app_the_program_reports(self):
        rex, _ = self.rex()

        self.assertEqual(rex.process("block:2"), Process(("cli", "agy", "jetski"), "/work/project"))

    def test_login_shell_name_drops_its_leading_dash(self):
        view = json.dumps({"foreground": {"name": "bash", "invoked_path": "/bin/bash", "argv0": "-bash", "cwd": "/x"}})
        runner = FakeRunner({
            REX_DO + ("com.superlogical.terminal.process",): view,
            REX_DO + ("com.superlogical.terminal.program_status",): '{"records":[]}',
        })

        self.assertEqual(Rex(runner, REX_ENV).process("block:2"), Process(("bash",), "/x"))

    def test_status_is_the_first_reported_state_or_none(self):
        rex, _ = self.rex()
        self.assertEqual(rex.status("block:2"), "idle")

        empty = FakeRunner({REX_DO + ("com.superlogical.terminal.program_status",): '{"records":[]}'})
        self.assertIsNone(Rex(empty, REX_ENV).status("block:2"))

    def test_send_types_the_text_and_presses_enter(self):
        rex, runner = self.rex()

        rex.send("block:2", "/fork")

        self.assertEqual(
            runner.calls[-1][0],
            ["rex", "--autostart=false", "send", "-s", "session:1", "-b", "block:2", "/fork\r"],
        )

    def test_own_pane_is_the_block_this_process_runs_in(self):
        self.assertEqual(Rex(FakeRunner({}), REX_ENV).own_pane(), "block:9")


class FakeMux:
    def __init__(self, process=SOURCE, own="t9", states=("idle",)):
        self._process, self._own, self._states = process, own, iter(states)
        self.sent = []

    def process(self, pane):
        if isinstance(self._process, Exception):
            raise self._process
        return self._process

    def status(self, pane):
        return next(self._states)

    def send(self, pane, text):
        self.sent.append((pane, text))

    def own_pane(self):
        return self._own


class MainTest(unittest.TestCase):
    def run_main(self, argv, mux=None, files=None, config=CONFIG):
        mux = mux or FakeMux()
        self.executed, self.spawned, self.paused, self.cwd = [], [], [], []
        stderr = io.StringIO()
        with redirect_stderr(stderr):
            code = main(
                argv,
                muxes={"herdr": mux, "rex": mux},
                read_config=lambda: config,
                read_record=records(files or {}),
                home=HOME,
                chdir=self.cwd.append,
                execute=lambda file, args: self.executed.append((file, list(args))),
                spawn=self.spawned.append,
                pause=lambda: self.paused.append(True),
            )
        return code, stderr.getvalue(), mux

    def test_flag_harness_is_started_in_the_source_folder_with_nothing_typed(self):
        mux = FakeMux(process=Process(("claude",), "/work/project"))

        code, _, _ = self.run_main(["--from", "herdr:t3d"], mux=mux)

        self.assertEqual(code, 0)
        self.assertEqual(self.cwd, ["/work/project"])
        self.assertEqual(self.executed, [("claude", ["claude", "--continue", "--fork-session"])])
        self.assertEqual(self.spawned, [])

    def test_typed_fork_goes_to_this_pane_not_the_source_pane(self):
        files = {"/home/me/.local/state/agents/t3d.json": json.dumps({"conversation": "c-1"})}

        code, _, mux = self.run_main(["--from", "herdr:t3d"], files=files)
        self.assertEqual(self.executed, [("jetski", ["jetski", "--conversation", "c-1"])])
        self.assertEqual(len(self.spawned), 1)
        self.spawned[0]()  # what the detached typist does

        self.assertEqual(code, 0)
        self.assertEqual(mux.sent, [("t9", "/fork")])

    def test_source_that_runs_no_known_harness_explains_and_waits_for_a_key(self):
        mux = FakeMux(process=Process(("bash",), "/x"))

        code, stderr, _ = self.run_main(["--from", "herdr:t3d"], mux=mux)

        self.assertEqual(code, 1)
        self.assertIn("no agent to fork", stderr)
        self.assertEqual(self.paused, [True])
        self.assertEqual(self.executed, [])

    def test_failed_lookup_explains_and_waits_for_a_key(self):
        code, stderr, _ = self.run_main(["--from", "herdr:t3d"], mux=FakeMux(process=ForkError("hc get failed")))

        self.assertEqual(code, 1)
        self.assertIn("hc get failed", stderr)
        self.assertEqual(self.paused, [True])

    def test_missing_from_is_a_usage_error_without_a_pause(self):
        code, stderr, _ = self.run_main([])

        self.assertEqual(code, 2)
        self.assertIn("Usage: agent-fork --from", stderr)
        self.assertEqual(self.paused, [])


if __name__ == "__main__":
    unittest.main()
