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


def test_ui_serves_the_asset_list(tmp_path: Path):
    subprocess.run(
        [sys.executable, "-m", "assetgen.cli", "new", "lamp", "--prompt", "a lamp", "--root", str(tmp_path)],
        check=True,
        capture_output=True,
    )
    port = free_port()
    server = subprocess.Popen(
        [sys.executable, "-m", "assetgen.cli", "ui", "--root", str(tmp_path), "--port", str(port)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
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
        assert "Run from here" in config
    finally:
        server.terminate()
        server.wait(timeout=20)
