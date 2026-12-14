import pytest


@pytest.fixture(autouse=True)
def no_user_config(tmp_path_factory, monkeypatch):
    monkeypatch.setenv("ASSETGEN_CONFIG", str(tmp_path_factory.mktemp("config") / "absent.toml"))
