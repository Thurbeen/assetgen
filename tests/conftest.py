import pytest


@pytest.fixture(autouse=True)
def private_profiles(tmp_path_factory, monkeypatch):
    folder = tmp_path_factory.mktemp("private-profiles")
    monkeypatch.setenv("ASSETSMITH_PROFILES", str(folder))
    return folder
