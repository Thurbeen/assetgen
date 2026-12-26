import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

from thurcast import cli
from thurcast.compat import NAME

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / ".agents" / "skills" / NAME / "SKILL.md"


def thurcast(*args: str, cwd: Path = ROOT) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-c", "from thurcast.cli import main; main()", *args],
        capture_output=True,
        check=False,
        text=True,
        cwd=cwd,
    )


def test_an_app_command_runs_through_the_same_entry_point(tmp_path):
    done = thurcast("project", "list", "--config", str(tmp_path / "missing.json"), "--json")
    assert done.returncode == 2, done.stderr
    assert "the dashboard config cannot be read" in json.loads(done.stderr)["error"]


def test_an_app_command_without_node_is_a_json_crash_on_stderr(monkeypatch, capsys):
    monkeypatch.setattr(cli.shutil, "which", lambda name: None)
    with pytest.raises(SystemExit) as exit:
        cli.main(["gate", "list", "--json"])
    assert exit.value.code == 3
    assert json.loads(capsys.readouterr().err) == {"error": "the app commands need Node on the path"}


def test_an_app_command_killed_by_a_signal_is_a_crash(monkeypatch):
    monkeypatch.setattr(cli.subprocess, "run", lambda *args, **kwargs: subprocess.CompletedProcess(args, -9))
    with pytest.raises(SystemExit) as exit:
        cli.main(["gate", "list"])
    assert exit.value.code == 3


def test_asset_commands_live_under_asset(tmp_path):
    folder = tmp_path / "work"
    done = thurcast("asset", "new", "kettle", "--prompt", "a copper kettle", "--work", str(folder))
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout)["dir"] == str(folder / "kettle")
    shown = thurcast("asset", "show", str(folder / "kettle"))
    assert json.loads(shown.stdout)["dir"] == str(folder / "kettle")


def test_the_old_asset_forms_still_work_and_say_they_moved(tmp_path):
    folder = tmp_path / "work"
    assert thurcast("asset", "new", "kettle", "--work", str(folder)).returncode == 0
    done = thurcast("show", str(folder / "kettle"))
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout)["dir"] == str(folder / "kettle")
    assert f"{NAME} show is deprecated, use {NAME} asset show" in done.stderr


def test_sheet_is_an_app_command():
    assert cli.app_command(["sheet", "previews", "lantern", "--round", "r1"])
    assert cli.app_command(["sheet", "--help"])


def test_run_list_is_the_app_command_and_run_dir_is_the_old_asset_run():
    assert cli.app_command(["run", "list"])
    assert cli.app_command(["run", "show", "kettle"])
    assert not cli.app_command(["run", "work/kettle"])
    assert cli.app_command(["gate", "pick", "kettle", "r1", "2"])
    assert not cli.app_command(["asset", "run", "work/kettle"])
    assert cli.app_command(["run", "--json", "list"])
    assert cli.app_command(["asset", "create", "kettle", "--kind", "prop"])
    assert cli.app_command(["idea", "add", "lamp.png"])
    assert cli.app_command(["reference", "add", "lamp.png"])
    assert cli.app_command(["direction", "show"])
    assert not cli.app_command(["asset", "new", "create"])
    assert cli.app_command(["run", "--help"])
    assert cli.app_command(["--check", "settings", "set", "store", "/new"])
    assert not cli.app_command(["asset", "run", "--help"])
    assert cli.app_command(["--json", "gate", "list"])
    assert cli.app_command(["--config", "run", "gate", "list"])
    assert cli.app_command(["--project=demo", "run", "show", "kettle"])


def commands_in_skill() -> list[list[str]]:
    text = "\n".join(path.read_text() for path in sorted(SKILL.parent.rglob("*.md")))
    found = re.findall(rf"`{NAME} ([a-z-]+(?: [a-z-]+)?)", text)
    return sorted({tuple(line.split()) for line in found})


def test_every_command_the_skill_names_exists():
    named = commands_in_skill()
    assert len(named) >= 30
    for words in named:
        done = thurcast(*words, "--help")
        assert done.returncode == 0, f"{' '.join(words)} --help: {done.stderr}"


@pytest.mark.parametrize("words", [["gate", "fly"], ["asset", "fly"]])
def test_an_unknown_command_is_wrong_usage(words):
    assert thurcast(*words, "--help").returncode == 2


def test_capabilities_is_the_app_command_an_agent_runs_first():
    assert cli.app_command(["capabilities", "--json"])


def app_commands() -> list[str]:
    folder = ROOT / "dashboard" / "src"
    source = (folder / "cli.ts").read_text()
    tables = source[source.index("export const COMMANDS") :] + "".join(
        (folder / name).read_text()
        for name in (
            "asset-commands.ts",
            "asset-current.ts",
            "asset-attach.ts",
            "core-commands.ts",
            "person-commands.ts",
            "link-commands.ts",
            "step-commands.ts",
            "regenerate-commands.ts",
            "dismiss-command.ts",
            "chat-decisions.ts",
            "missing-files.ts",
        )
    )
    commands = re.findall(r'^  "?([a-z]+(?: [a-z-]+)?)"?: \{', tables, re.MULTILINE)
    commands += re.findall(r'^COMMANDS\["([a-z -]+)"\]', source, re.MULTILINE)
    assert {"asset create", "final queue"} <= set(commands)
    return commands


def test_every_command_of_the_app_command_line_is_forwarded_to_it():
    assert [command for command in app_commands() if not cli.app_command(command.split())] == []


def test_a_removed_command_reaches_the_app_which_says_what_replaced_it():
    done = thurcast("pipeline", "show", "--text")
    assert done.returncode == 2
    assert done.stderr.startswith("thurcast: the saved pipeline is gone")
    assert done.stderr.count("\n") == 1


def test_the_python_table_holds_the_nouns_and_verbs_of_the_app_and_no_other():
    verbs: dict[str, tuple[str, ...]] = {}
    for noun, *verb in map(str.split, app_commands()):
        verbs[noun] = (*verbs.get(noun, ()), *verb)
    listed = {**cli.APP_COMMANDS, "asset": cli.APP_ASSET_VERBS, "run": cli.APP_RUN_VERBS}
    assert {noun: set(found) for noun, found in listed.items()} == {noun: set(found) for noun, found in verbs.items()}


def test_the_top_help_lists_every_noun_with_its_verbs():
    listed = " ".join(thurcast("--help").stdout.split())
    asset = (*cli.ASSET_COMMANDS, *cli.APP_ASSET_VERBS)
    for noun, verbs in {**cli.APP_COMMANDS, "run": cli.APP_RUN_VERBS, "asset": asset}.items():
        assert f" {noun} {', '.join(verbs)}" in listed, noun


@pytest.mark.parametrize("words", [["--", "status"], ["asset", "--", "create"], ["--", "run"]])
def test_an_app_command_that_is_not_forwarded_is_wrong_usage(words):
    assert thurcast(*words).returncode == 2


def test_the_asset_help_lists_the_verbs_of_the_pipeline_and_of_the_app():
    done = thurcast("asset", "--help")
    assert done.returncode == 0
    for verb in ("new", "stage", *(name.split()[1] for name in app_commands() if name.startswith("asset "))):
        assert re.search(rf"^    {verb}( |$)", done.stdout, re.MULTILINE), verb


@pytest.mark.parametrize("words", [["idea", "list"], ["reference", "list"]])
def test_ideas_answer_to_their_name_and_to_the_former_one(words, tmp_path):
    config = tmp_path / "dashboard.json"
    config.write_text(json.dumps({"projects": [{"id": "demo", "name": "Demo", "store": str(tmp_path)}]}))
    done = thurcast(*words, "--config", str(config), "--text")
    assert (done.returncode, done.stdout) == (0, "no idea yet\n"), done.stderr
    assert done.stderr.count("is deprecated, use thurcast idea") == (words[0] == "reference")
