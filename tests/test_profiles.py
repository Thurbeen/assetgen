import json
from pathlib import Path

import pytest

from assetsmith import cli, profiles
from assetsmith.errors import AssetError

MOON_BASE = """
[concept]
style = "pale lunar concrete, one subject alone"

[game]
height = 3.0
"""


def test_a_private_profile_is_listed_and_merged_over_generic(private_profiles: Path):
    (private_profiles / "moon-base.toml").write_text(MOON_BASE)

    params = profiles.load("moon-base")

    assert "moon-base" in profiles.names()
    assert params["concept"]["style"] == "pale lunar concrete, one subject alone"
    assert params["game"]["height"] == 3.0
    assert params["game"]["triangles"] == profiles.load("generic")["game"]["triangles"]


def test_the_profiles_command_prints_a_private_profile(private_profiles: Path, monkeypatch, capsys):
    (private_profiles / "moon-base.toml").write_text(MOON_BASE)
    monkeypatch.setattr("sys.argv", ["assetsmith", "profiles"])

    cli.main()

    assert json.loads(capsys.readouterr().out)["moon-base"]["game"]["height"] == 3.0


def test_a_private_profile_wins_over_a_bundled_one_of_the_same_name(private_profiles: Path):
    (private_profiles / "detailed.toml").write_text("[game]\ntriangles = 123\n")

    assert profiles.load("detailed")["game"]["triangles"] == 123
    assert profiles.names().count("detailed") == 1


def test_the_private_folder_defaults_to_the_user_config_directory(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("ASSETSMITH_PROFILES")
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    folder = tmp_path / "assetsmith" / "profiles"
    folder.mkdir(parents=True)
    (folder / "moon-base.toml").write_text(MOON_BASE)

    assert "moon-base" in profiles.names()


def test_a_missing_private_folder_leaves_the_bundled_profiles(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("ASSETSMITH_PROFILES", str(tmp_path / "absent"))

    assert profiles.names() == ["chibi", "detailed", "generic", "subject"]


def test_an_unknown_profile_names_the_known_ones():
    with pytest.raises(AssetError, match="unknown profile 'moon-base'; profiles: chibi, detailed, generic, subject"):
        profiles.load("moon-base")
