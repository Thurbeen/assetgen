import json
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "klein"))

from PIL import Image

from thurcast_dense.activity import Activity
from thurcast_dense.comfy import Comfy, ComfyFailed, Folders, comfyui, fetch_source, started
from thurcast_dense.graph import Asked, Workflow, workflow_of
from thurcast_dense.interface import SNAPSHOT
from thurcast_dense.patience import FIRST_SECONDS
from thurcast_dense.pins import files_of
from thurcast_dense.stand_in import glb

NO_WEIGHTS = "header too small"
KEPT = ("input", "output", "output_name", "output_node")


def every_workflow() -> list[tuple[Asked, Workflow]]:
    asked = [
        Asked(model, 1, resolution, 200_000, cut_out)
        for model in ("trellis-2", "direct3d-v3")
        for resolution in (1024, 1536)
        for cut_out in (True, False)
    ]
    return [(each, workflow_of(each)) for each in asked]


def lay_out(folders: Folders) -> None:
    folders.prepare()
    for file in [*files_of("trellis-2", 1536), *files_of("direct3d-v3", 1536)]:
        path = folders.models / file.path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    Image.new("RGBA", (64, 64), (200, 80, 40, 255)).save(folders.picture)
    folders.coarse.write_bytes(glb(1))


def check(comfy: Comfy, folders: Folders, asked: Asked, flow: Workflow) -> None:
    try:
        comfy.run(flow, Activity("check", folders.log), FIRST_SECONDS)
    except ComfyFailed as stopped:
        if NO_WEIGHTS not in str(stopped):
            raise
    print(f"accepted {asked}", flush=True)


def without_words(value: object) -> object:
    if isinstance(value, dict):
        return {key: without_words(each) for key, each in value.items() if key not in ("tooltip", "display_name")}
    return [without_words(each) for each in value] if isinstance(value, list) else value


def main() -> None:
    began = time.monotonic()
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        folders = Folders(root / "run")
        lay_out(folders)
        source = Path(sys.argv[1]) if len(sys.argv) > 1 else fetch_source(root / "source")
        with started(comfyui(source, "--cpu"), folders) as comfy:
            workflows = every_workflow()
            for asked, flow in workflows:
                check(comfy, folders, asked, flow)
            nodes = comfy.ask("/object_info")
    used = sorted({node["class_type"] for _, flow in workflows for node in flow.graph.values()})
    kept = {name: {key: without_words(nodes[name][key]) for key in KEPT} for name in used}
    SNAPSHOT.write_text(json.dumps(kept, indent=1) + "\n")
    print(f"wrote {SNAPSHOT.name}: {len(used)} nodes, {time.monotonic() - began:.0f} s")


if __name__ == "__main__":
    main()
