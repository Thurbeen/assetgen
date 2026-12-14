from pathlib import Path

import bpy


def export(path: str | Path) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(path),
        export_format="GLB",
        export_animations=bool(bpy.data.actions),
        export_animation_mode="NLA_TRACKS",
        export_apply=False,
    )
    return path
