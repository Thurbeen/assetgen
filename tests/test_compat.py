import os
import stat

import pytest

from assetsmith import cli, compat


@pytest.fixture(autouse=True)
def fresh_warnings():
    compat.warned_variables.clear()


def test_the_new_variable_wins_and_says_nothing(monkeypatch, capsys):
    monkeypatch.setenv("ASSETSMITH_WINS", "new")
    monkeypatch.setenv("ASSETGEN_WINS", "old")
    assert compat.env_var("WINS") == "new"
    assert capsys.readouterr().err == ""


def test_the_old_variable_is_the_fallback_and_warns_once_per_variable(monkeypatch, capsys):
    monkeypatch.delenv("ASSETSMITH_FALLBACK", raising=False)
    monkeypatch.setenv("ASSETGEN_FALLBACK", "old")
    assert compat.env_var("FALLBACK") == "old"
    assert compat.env_var("FALLBACK") == "old"
    assert capsys.readouterr().err.splitlines() == [
        "assetsmith: ASSETGEN_FALLBACK is deprecated, use ASSETSMITH_FALLBACK"
    ]


def test_no_variable_gives_the_default(monkeypatch):
    monkeypatch.delenv("ASSETSMITH_NOTHING", raising=False)
    monkeypatch.delenv("ASSETGEN_NOTHING", raising=False)
    assert compat.env_var("NOTHING") is None
    assert compat.env_var("NOTHING", "fallback") == "fallback"


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / ".config"))
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / ".local" / "state"))
    return tmp_path


def old_config(home):
    old = home / ".config" / "assetgen"
    (old / "profiles").mkdir(parents=True)
    (old / "dashboard.json").write_text('{"title": "x"}')
    (old / "dashboard.json").chmod(0o600)
    (old / "profiles" / "p.toml").write_text("a = 1")
    (old / "link").symlink_to("/somewhere/else")
    return old


def test_an_old_config_root_is_copied_once_with_modes_and_symlinks_and_the_old_one_is_untouched(home, capsys):
    old = old_config(home)
    compat.migrate_legacy_roots()
    created = home / ".config" / "assetsmith"
    assert (created / "dashboard.json").read_text() == '{"title": "x"}'
    assert (created / "profiles" / "p.toml").read_text() == "a = 1"
    assert stat.S_IMODE(os.stat(created / "dashboard.json").st_mode) == 0o600
    assert (created / "link").is_symlink()
    assert os.readlink(created / "link") == "/somewhere/else"
    assert (created / ".migrated-from-assetgen").exists()
    assert (old / "dashboard.json").exists()
    assert not (old / ".migrated-from-assetgen").exists()
    assert len(capsys.readouterr().err.splitlines()) == 1


def test_a_new_config_root_that_exists_is_used_as_it_is(home):
    old_config(home)
    created = home / ".config" / "assetsmith"
    created.mkdir(parents=True)
    (created / "dashboard.json").write_text("new")
    compat.migrate_legacy_roots()
    assert (created / "dashboard.json").read_text() == "new"
    assert not (created / ".migrated-from-assetgen").exists()


def test_the_state_root_is_migrated_and_the_data_root_never_copied(home):
    (home / ".local" / "state" / "assetgen").mkdir(parents=True)
    (home / ".local" / "state" / "assetgen" / "s.json").write_text("{}")
    (home / ".local" / "share" / "assetgen").mkdir(parents=True)
    compat.migrate_legacy_roots()
    assert (home / ".local" / "state" / "assetsmith" / "s.json").exists()
    assert not (home / ".local" / "share" / "assetsmith").exists()


def test_no_old_root_creates_nothing(home):
    compat.migrate_legacy_roots()
    assert not (home / ".config" / "assetsmith").exists()


def test_a_folder_that_only_the_old_name_holds_is_used_with_a_warning(tmp_path, capsys):
    old = tmp_path / "assetgen"
    old.mkdir()
    assert compat.usable_root(tmp_path / "assetsmith") == old
    assert "deprecated" in capsys.readouterr().err
    (tmp_path / "assetsmith").mkdir()
    assert compat.usable_root(tmp_path / "assetsmith") == tmp_path / "assetsmith"
    assert compat.usable_root(tmp_path / "none" / "assetsmith") == tmp_path / "none" / "assetsmith"


def test_the_old_command_warns_on_stderr_and_runs_the_same_cli(monkeypatch, capsys, home):
    monkeypatch.setattr("sys.argv", ["assetgen", "profiles"])
    cli.legacy_main()
    captured = capsys.readouterr()
    assert "assetgen is deprecated, use assetsmith" in captured.err
    assert "generic" in captured.out


DEAD_PID = 2**22 + 12345


def test_a_staging_folder_of_a_process_that_is_gone_is_removed_and_one_of_a_live_process_is_kept(home):
    config = home / ".config"
    config.mkdir()
    dead, alive = config / f".assetsmith.migrating-{DEAD_PID}", config / f".assetsmith.migrating-{os.getpid()}"
    dead.mkdir()
    alive.mkdir()
    compat.migrate_legacy_roots()
    assert not dead.exists()
    assert alive.exists()


def test_a_staging_entry_that_vanishes_while_the_folder_is_listed_does_not_stop_the_start(home, monkeypatch):
    config = home / ".config"
    config.mkdir()
    (config / ".assetsmith.migrating-notapid").mkdir()
    gone = config / f".assetsmith.migrating-{DEAD_PID + 1}"
    monkeypatch.setattr(compat.Path, "glob", lambda self, pattern: [gone])
    compat.migrate_legacy_roots()
    assert not gone.exists()
    assert (config / ".assetsmith.migrating-notapid").exists()


@pytest.mark.parametrize("suffix", ["9" * 400, "\u00b2", "1e3", "0x10", "-5", "0", "4194305", "\u0663"])
def test_a_staging_name_that_is_not_a_pid_is_skipped_without_a_crash(home, suffix):
    config = home / ".config"
    config.mkdir()
    odd = config / f".assetsmith.migrating-{suffix}"
    odd.mkdir()
    compat.migrate_legacy_roots()
    assert odd.exists()


def test_an_old_root_that_is_a_symlink_is_copied_as_a_link_and_never_followed(home):
    elsewhere = home / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "big.bin").write_text("data")
    (home / ".config").mkdir()
    (home / ".config" / "assetgen").symlink_to(elsewhere)
    compat.migrate_legacy_roots()
    created = home / ".config" / "assetsmith"
    assert created.is_symlink()
    assert os.readlink(created) == str(elsewhere)
    assert not (elsewhere / ".migrated-from-assetgen").exists()
