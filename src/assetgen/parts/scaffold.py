import sys
from pathlib import Path

from assetgen import parts

HEIGHT = 1.8
PALETTE = {
    "skin": "#e8b48a",
    "shirt": "#3f7fbf",
    "trousers": "#4a4038",
    "boots": "#2e2622",
    "eyes": "#1a1411",
}


def build() -> None:
    parts.reset()
    rig = parts.humanoid_armature(HEIGHT)
    skin, shirt, trousers, boots = (parts.toon(PALETTE[k]) for k in ("skin", "shirt", "trousers", "boots"))
    h = HEIGHT

    parts.bind(parts.box("hips", (0, 0, 0.53 * h), (0.3 * h, 0.17 * h, 0.12 * h), trousers, bevel=0.02), rig, "hips")
    parts.bind(parts.blob("chest", (0, 0, 0.71 * h), (0.17 * h, 0.11 * h, 0.14 * h), shirt), rig, "chest")
    parts.bind(parts.blob("head", (0, 0, 0.92 * h), (0.1 * h, 0.1 * h, 0.1 * h), skin), rig, "head")

    eye = parts.blob("eye.L", (0.04 * h, -0.09 * h, 0.93 * h), (0.015 * h,) * 3, parts.toon(PALETTE["eyes"]))
    upper_arm = parts.cylinder("upper_arm.L", (0.17 * h, 0, 0.8 * h), (0.23 * h, 0, 0.6 * h), 0.04 * h, shirt, 0.85)
    forearm = parts.cylinder("forearm.L", (0.23 * h, 0, 0.6 * h), (0.27 * h, 0, 0.43 * h), 0.034 * h, skin, 0.85)
    hand = parts.blob("hand.L", (0.275 * h, 0, 0.4 * h), (0.035 * h, 0.03 * h, 0.045 * h), skin)
    thigh = parts.cylinder("thigh.L", (0.09 * h, 0, 0.52 * h), (0.09 * h, 0, 0.27 * h), 0.06 * h, trousers, 0.8)
    shin = parts.cylinder("shin.L", (0.09 * h, 0, 0.28 * h), (0.09 * h, 0, 0.06 * h), 0.045 * h, trousers, 0.8)
    boot = parts.box("boot.L", (0.09 * h, -0.025 * h, 0.03 * h), (0.08 * h, 0.15 * h, 0.06 * h), boots, bevel=0.01)
    left = {eye: "head", upper_arm: "shoulder.L", forearm: "elbow.L", hand: "hand.L", thigh: "thigh.L", shin: "knee.L"}
    for piece, bone in {**left, boot: "foot.L"}.items():
        parts.mirror(parts.bind(piece, rig, bone))

    parts.humanoid_clips(rig)


if __name__ == "__main__":
    build()
    parts.export(Path(sys.argv[1] if len(sys.argv) > 1 else ".") / "model" / "model.glb")
