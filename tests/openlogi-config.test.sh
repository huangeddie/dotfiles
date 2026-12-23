#!/usr/bin/env bash
# Contracts for the cross-platform (Linux + macOS) OpenLogi MX Master 4 modify_private_config.toml script.
set -euo pipefail

source_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
test_root=$(mktemp -d)
trap 'rm -rf "$test_root"' EXIT

python3 - "$source_dir" "$test_root" <<'PY'
import json
import pathlib
import subprocess
import sys
import tomllib

source, temp = map(pathlib.Path, sys.argv[1:])
empty_config = temp / "empty.toml"
empty_config.write_text("")

MODIFY_TMPL = "dot_config/openlogi/modify_private_config.toml"
IGNORE_FILE = ".chezmoiignore"


def render(rel_path: str, os_name: str = "linux", stdin_text: str | None = None) -> str:
    override = {"chezmoi": {"os": os_name}}
    cmd = [
        "chezmoi",
        "--config", str(empty_config),
        "--source", str(source),
        "--override-data", json.dumps(override),
        "execute-template",
    ]
    if stdin_text is not None:
        cmd.append("--with-stdin")
    cmd.extend(["-f", str(source / rel_path)])
    result = subprocess.run(
        cmd,
        input=stdin_text,
        text=True,
        capture_output=True,
    )
    assert result.returncode == 0, (rel_path, os_name, result.stderr)
    return result.stdout


def test_both_darwin_and_linux_manage_openlogi_config():
    for os_name in ("darwin", "linux"):
        ignored = render(IGNORE_FILE, os_name).splitlines()
        assert ".config/openlogi/config.toml" not in ignored, (os_name, ignored)


def test_empty_stdin_returns_empty_output():
    for os_name in ("darwin", "linux"):
        assert render(MODIFY_TMPL, os_name, "") == ""
        assert render(MODIFY_TMPL, os_name, "   \n") == ""


def test_config_without_mx_master_4_is_returned_verbatim():
    raw = (
        'schema_version = 7\n\n'
        '[devices."serial:other".identity]\n'
        'codename = "MX Anywhere 3S"\n'
        'display_name = "MX Anywhere 3S"\n'
    )
    for os_name in ("darwin", "linux"):
        assert render(MODIFY_TMPL, os_name, raw) == raw


def test_already_configured_mx_master_4_is_returned_verbatim():
    raw = (
        'schema_version = 7\n\n'
        '[app_settings]\n'
        'vertical_scroll_sensitivity = 14\n\n'
        '[devices."serial:2617apxdfrb8".identity]\n'
        'codename = "MX Master 4"\n'
        'display_name = "MX Master 4"\n\n'
        '[devices."serial:2617apxdfrb8".bindings.GestureButton]\n'
        'HoldShortcut = "F19"\n\n'
        '[devices."serial:2617apxdfrb8".bindings.HapticPanel]\n'
        'CustomShortcut = "Enter"\n'
    )
    for os_name in ("darwin", "linux"):
        assert render(MODIFY_TMPL, os_name, raw) == raw


def test_stale_mx_master_4_bindings_are_patched_and_gestures_preserved():
    raw = (
        'schema_version = 7\n\n'
        '[app_settings]\n'
        'vertical_scroll_sensitivity = 14\n'
        'update_prompt_seen = true\n\n'
        '[devices."serial:2617apxdfrb8".identity]\n'
        'codename = "MX Master 4"\n'
        'display_name = "MX Master 4"\n\n'
        '[devices."serial:2617apxdfrb8".links."receiver:702c276f85f44b1d:slot:2".capabilities]\n'
        'haptic_panel = true\n\n'
        '[devices."serial:2617apxdfrb8".bindings.GestureButton]\n'
        'HoldShortcut = "Alt+X"\n\n'
        '[devices."serial:2617apxdfrb8".bindings.HapticPanel]\n'
        'Up = "MissionControl"\n'
        'Down = "ShowDesktop"\n'
        'Left = "PrevTab"\n'
        'Right = "NextTab"\n'
        'Click = "ShowActionsRing"\n\n'
        '[devices."serial:2617apxdfrb8".smartshift]\n'
        'mode = "ratchet"\n'
        'tunable_torque = 75\n'
    )
    for os_name in ("darwin", "linux"):
        out = render(MODIFY_TMPL, os_name, raw)
        parsed = tomllib.loads(out)

        assert parsed["schema_version"] == 7
        assert parsed["app_settings"]["vertical_scroll_sensitivity"] == 14
        assert parsed["app_settings"]["update_prompt_seen"] is True

        dev = parsed["devices"]["serial:2617apxdfrb8"]
        assert dev["bindings"]["GestureButton"] == {"HoldShortcut": "F19"}
        assert dev["bindings"]["HapticPanel"] == {"CustomShortcut": "Enter"}
        assert dev["disabled_gestures"]["HapticPanel"] == {
            "Up": "MissionControl",
            "Down": "ShowDesktop",
            "Left": "PrevTab",
            "Right": "NextTab",
            "Click": "ShowActionsRing",
        }
        assert dev["links"]["receiver:702c276f85f44b1d:slot:2"]["capabilities"]["haptic_panel"] is True
        assert dev["smartshift"] == {"mode": "ratchet", "tunable_torque": 75}

        # Re-applying on the patched output is a byte-for-byte no-op.
        assert render(MODIFY_TMPL, os_name, out) == out


def test_apply_does_not_create_file_when_missing_in_destination():
    dest = temp / "dest_missing"
    dest.mkdir()
    state = temp / "missing-state.boltdb"
    result = subprocess.run(
        [
            "chezmoi",
            "--config", str(empty_config),
            "--source", str(source),
            "--destination", str(dest),
            "--persistent-state", str(state),
            "--no-tty",
            "apply",
            str(dest / ".config/openlogi/config.toml"),
        ],
        text=True,
        capture_output=True,
    )
    assert result.returncode == 0, result.stderr
    assert not (dest / ".config/openlogi/config.toml").exists()


test_both_darwin_and_linux_manage_openlogi_config()
test_empty_stdin_returns_empty_output()
test_config_without_mx_master_4_is_returned_verbatim()
test_already_configured_mx_master_4_is_returned_verbatim()
test_stale_mx_master_4_bindings_are_patched_and_gestures_preserved()
test_apply_does_not_create_file_when_missing_in_destination()
print("openlogi-config tests passed")
PY
