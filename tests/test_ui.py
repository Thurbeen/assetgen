import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_ui_serves_the_asset_list_from_the_data_root_and_project_roots(tmp_path: Path):
    config = tmp_path / "config.toml"
    config.write_text(f'[projects.peon-dark]\nroot = "{tmp_path / "peon assets"}"\n')
    env = {**os.environ, "ASSETGEN_CONFIG": str(config), "ASSETGEN_DATA": str(tmp_path / "ui root")}
    for args in (["lamp", "--prompt", "a lamp"], ["imp", "--project", "peon-dark"]):
        subprocess.run([sys.executable, "-m", "assetgen.cli", "new", *args], check=True, capture_output=True, env=env)
    port = free_port()
    server = subprocess.Popen(
        [sys.executable, "-m", "assetgen.cli", "ui", "--port", str(port)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=env,
    )
    try:
        for _ in range(120):
            try:
                config = urllib.request.urlopen(f"http://127.0.0.1:{port}/config", timeout=2).read().decode()
                break
            except OSError:
                time.sleep(0.5)
        else:
            raise AssertionError("the UI never answered")
        assert '"default/lamp"' in config
        assert '"peon-dark/imp"' in config
        assert "Run from here" in config
    finally:
        server.terminate()
        server.wait(timeout=20)
