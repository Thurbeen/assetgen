import pytest

from thurcast import cli, compat


@pytest.fixture(autouse=True)
def fresh_warnings():
    compat.warned_variables.clear()
    compat.warned_roots.clear()


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    for name in ("XDG_CONFIG_HOME", "XDG_CACHE_HOME", "THURCAST_PROFILES", "ASSETSMITH_PROFILES"):
        monkeypatch.delenv(name, raising=False)
    return tmp_path


def test_the_new_variable_wins_and_says_nothing(monkeypatch, capsys):
    monkeypatch.setenv("THURCAST_WINS", "new")
    monkeypatch.setenv("ASSETSMITH_WINS", "old")
    assert compat.env_var("WINS") == "new"
    assert capsys.readouterr().err == ""


def test_the_old_variable_is_the_fallback_and_warns_once(monkeypatch, capsys):
    monkeypatch.delenv("THURCAST_FALLBACK", raising=False)
    monkeypatch.setenv("ASSETSMITH_FALLBACK", "old")
    assert compat.env_var("FALLBACK") == "old"
    assert compat.env_var("FALLBACK") == "old"
    assert capsys.readouterr().err == "thurcast: ASSETSMITH_FALLBACK is deprecated, use THURCAST_FALLBACK\n"


def test_a_variable_under_the_name_before_is_no_longer_read(monkeypatch):
    monkeypatch.setenv("ASSETGEN_GONE", "older")
    assert compat.env_var("GONE") is None
    assert compat.env_var("GONE", "fallback") == "fallback"


def test_a_missing_folder_falls_back_to_the_old_one_with_one_warning(home, capsys):
    old = home / ".config" / "assetsmith"
    old.mkdir(parents=True)
    assert compat.config_root() == old
    assert compat.config_root() == old
    assert capsys.readouterr().err.count("is deprecated, move it to") == 1
    assert not (home / ".config" / "thurcast").exists()


def test_the_current_folder_wins_and_a_fresh_machine_gets_it(home):
    (home / ".cache" / "assetsmith").mkdir(parents=True)
    (home / ".cache" / "thurcast").mkdir()
    assert compat.cache_root() == home / ".cache" / "thurcast"
    assert compat.config_root() == home / ".config" / "thurcast"


def test_the_old_command_warns_on_stderr_and_runs_the_same_cli(monkeypatch, capsys, home):
    monkeypatch.setattr("sys.argv", ["assetsmith", "profiles"])
    cli.legacy_main()
    captured = capsys.readouterr()
    assert "assetsmith is deprecated, use thurcast" in captured.err
    assert "generic" in captured.out
