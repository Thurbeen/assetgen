from pathlib import Path

import torch
from PIL import Image

from .. import asset
from . import main

BIREFNET = ("ZhengPeng7/BiRefNet", "e2bf8e4460fc8fa32bba5ea4d94b3233d367b0e4")


def sources(folder: Path, state: dict) -> list[tuple[str, str]]:
    marks = asset.concept_marks(folder)
    brought_in = state.get("rig_pose", {})

    def source(rig_pose: str) -> str:
        current = (folder / rig_pose).exists() and brought_in.get(rig_pose) == marks[rig_pose]
        return rig_pose if current else asset.RIG_POSE_OF[rig_pose]

    return [
        (source(rig_pose), "cutout.png" if rig_pose == "rig_pose.png" else rig_pose.replace("rig_pose", "cutout"))
        for rig_pose in asset.RIG_POSE_OF
    ]


def run(folder: Path, state: dict, params: dict) -> dict:
    from torchvision import transforms
    from torchvision.transforms import functional
    from transformers import AutoModelForImageSegmentation

    repo, revision = BIREFNET
    net = AutoModelForImageSegmentation.from_pretrained(repo, revision=revision, trust_remote_code=True)
    net.to("cuda").eval().half()
    prepare = transforms.Compose(
        [
            transforms.Resize((1024, 1024)),
            transforms.ToTensor(),
            transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
        ]
    )
    boxes = {}
    pairs = sources(folder, state)
    for source, target in pairs:
        if not (folder / source).exists():
            (folder / target).unlink(missing_ok=True)
            continue
        rgb = Image.open(folder / source).convert("RGB")
        with torch.no_grad():
            mask = net(prepare(rgb).unsqueeze(0).to("cuda").half())[-1].sigmoid()[0, 0]
        alpha = functional.to_pil_image(mask.float().cpu()).resize(rgb.size)
        rgba = rgb.copy()
        rgba.putalpha(alpha)
        rgba.save(folder / target)
        boxes[target] = alpha.point(lambda a: 255 if a > 127 else 0).getbbox()
    return {
        "model": f"{repo}@{revision[:8]}",
        "subject_box": boxes,
        "sources": {target: source for source, target in pairs if (folder / source).exists()},
        "outdated_rig_poses": [
            rig_pose
            for rig_pose in asset.RIG_POSE_OF
            if (folder / rig_pose).exists() and rig_pose not in {source for source, _ in pairs}
        ],
    }


if __name__ == "__main__":
    main("cutout", run)
