from mathutils import Vector

from assetsmith_blender import skeletons

MOUNT = Vector((0.8, 1.6, 1.0))
RIDER_HEIGHT = 0.9
skeletons.body("mount", skeletons.mount(), Vector((0, 0, 0)), MOUNT, girth=1.2)
skeletons.body(
    "rider",
    skeletons.humanoid("T"),
    Vector((0, 0, MOUNT.z * 0.75)),
    Vector((RIDER_HEIGHT, RIDER_HEIGHT, RIDER_HEIGHT)),
    girth=1.3,
)
skeletons.body("rider-pack", skeletons.mount()[:1], Vector((0, 0.2, 1.3)), Vector((0.2, 0.2, 0.2)))
