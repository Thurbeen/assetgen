import json
import subprocess
from pathlib import Path

from .errors import AssetError

CORE_CLI = Path(__file__).resolve().parents[2] / "core" / "src" / "cli.ts"


def prompts(state: dict) -> dict | None:
    if not state.get("project"):
        return None
    asked = [
        "node",
        str(CORE_CLI),
        "project",
        "prompts",
        state["project"],
        state.get("id", state["name"]),
        state["kind"],
        state["prompt"],
    ]
    try:
        built = subprocess.run(asked, capture_output=True, text=True, check=False)
    except FileNotFoundError as error:
        raise AssetError(f"building prompts from a project config needs node: {error}") from error
    if built.returncode != 0:
        raise AssetError(built.stderr.strip() or f"node exited with {built.returncode}")
    try:
        return json.loads(built.stdout)
    except json.JSONDecodeError as error:
        raise AssetError(f"the core printed no prompts: {built.stdout[:200]!r}") from error
