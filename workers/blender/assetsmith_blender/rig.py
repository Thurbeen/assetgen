import bpy
from mathutils import Vector

from . import scene, skeletons
from .contract.job_result import Check
from .jobs import Checked, JobFolder, Metrics, OperationFailure

RIGGED_FILE = "rigged.glb"
BODIES = ("humanoid", "rider")
POSES = ("A", "T")
SAMPLED_FRAMES = range(1, skeletons.CLIP_FRAMES, 3)


def bounds(part: bpy.types.Object) -> tuple[Vector, Vector]:
    points = [part.matrix_world @ vertex.co for vertex in scene.mesh_of(part).vertices]
    low = Vector(tuple(min(p[axis] for p in points) for axis in range(3)))
    high = Vector(tuple(max(p[axis] for p in points) for axis in range(3)))
    return low, high


def transfer_weights(reference: bpy.types.Object, part: bpy.types.Object) -> None:
    for group in reference.vertex_groups:
        part.vertex_groups.new(name=group.name)
    transfer = part.modifiers.new("weights", "DATA_TRANSFER")
    assert isinstance(transfer, bpy.types.DataTransferModifier)
    transfer.object = reference
    transfer.use_vert_data = True
    transfer.data_types_verts = {"VGROUP_WEIGHTS"}
    transfer.vert_mapping = "POLYINTERP_NEAREST"
    transfer.layers_vgroup_select_src = "ALL"
    transfer.layers_vgroup_select_dst = "NAME"
    scene.make_active(part)
    bpy.ops.object.modifier_apply(modifier=transfer.name)


def rig_part(part: bpy.types.Object, name: str, bones: list[skeletons.Bone], uniform: bool) -> bpy.types.Object:
    low, high = bounds(part)
    size = high - low
    scale = Vector((size.z, size.z, size.z)) if uniform else size
    origin = Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, low.z))
    rig = skeletons.armature(name, bones, origin, scale)
    reference = skeletons.body(f"{name}-reference", bones, origin, scale)
    bpy.ops.object.select_all(action="DESELECT")
    reference.select_set(True)
    rig.select_set(True)
    scene.make_active(rig)
    bpy.ops.object.parent_set(type="ARMATURE_AUTO")
    transfer_weights(reference, part)
    bpy.data.objects.remove(reference)
    part.parent = rig
    deform = part.modifiers.new("rig", "ARMATURE")
    assert isinstance(deform, bpy.types.ArmatureModifier)
    deform.object = rig
    return rig


def dominant_bones(part: bpy.types.Object, mesh: bpy.types.Mesh) -> list[str | None]:
    names = {group.index: group.name for group in part.vertex_groups}
    dominant: list[str | None] = []
    for triangle in mesh.loop_triangles:
        totals: dict[str, float] = {}
        for index in triangle.vertices:  # type: ignore[attr-defined]
            for weight in mesh.vertices[index].groups:
                totals[names[weight.group]] = totals.get(names[weight.group], 0.0) + weight.weight
        dominant.append(max(totals, key=lambda bone: totals[bone]) if totals else None)
    return dominant


def unweighted_vertices(part: bpy.types.Object) -> int:
    return sum(1 for vertex in scene.mesh_of(part).vertices if sum(g.weight for g in vertex.groups) <= 0)


def inverted_faces(part: bpy.types.Object, rig: bpy.types.Object, clips: list[str]) -> dict[str, int]:
    mesh = scene.mesh_of(part)
    mesh.calc_loop_triangles()
    to_world = part.matrix_world.to_3x3().inverted().transposed()
    rig_to_world = rig.matrix_world.to_3x3()
    rest = [to_world @ triangle.normal for triangle in mesh.loop_triangles]
    dominant = dominant_bones(part, mesh)
    animation = rig.animation_data
    pose = rig.pose
    assert animation is not None and pose is not None
    counted: dict[str, int] = {}
    for clip in clips:
        animation.action = bpy.data.actions[clip]
        inverted = 0
        for frame in SAMPLED_FRAMES:
            scene.current().frame_set(frame)
            evaluated = part.evaluated_get(bpy.context.evaluated_depsgraph_get())
            posed = evaluated.to_mesh()
            assert posed is not None
            posed.calc_loop_triangles()
            for triangle, normal, bone in zip(posed.loop_triangles, rest, dominant, strict=True):
                if bone is None:
                    continue
                moved = pose.bones[bone]
                turn = (
                    rig_to_world
                    @ (moved.matrix @ moved.bone.matrix_local.inverted()).to_3x3()
                    @ rig_to_world.inverted()
                )
                if (turn @ normal).dot(to_world @ triangle.normal) < 0:
                    inverted += 1
            evaluated.to_mesh_clear()
        counted[clip] = inverted
    animation.action = None
    scene.current().frame_set(1)
    return counted


def claims(part: bpy.types.Object, prefix: str) -> bool:
    return part.name.lower().startswith(prefix.lower())


def refuse_unclaimed(name: str, parts: list[bpy.types.Object], prefixes: tuple[str, str]) -> None:
    unclaimed = [part.name for part in parts if not any(claims(part, prefix) for prefix in prefixes)]
    if unclaimed:
        raise OperationFailure(
            f"a rider model holds only rider and mount parts; {name} also holds {', '.join(unclaimed)}: name each part {prefixes[0]}* or {prefixes[1]}*"
        )


def named_parts(name: str, parts: list[bpy.types.Object], wanted: str) -> list[bpy.types.Object]:
    found = [part for part in parts if claims(part, wanted)]
    if not found:
        raise OperationFailure(
            f"a rider model holds a rider part and a mount part; {name} has no part named {wanted}*: {', '.join(p.name for p in parts)}"
        )
    return found


def run(job: JobFolder) -> Checked:
    name, model = job.only_input(".glb", "model")
    body = job.text("body", "humanoid")
    if body not in BODIES:
        raise OperationFailure(
            f"the rig stage rigs a humanoid or a rider, not a {body}: a creature needs a skeleton of its own (docs/rig.md)"
        )
    named = job.text("pose", "A")
    if named not in POSES:
        raise OperationFailure(f"the param pose is {named!r}; poses: {', '.join(POSES)}")
    pose: skeletons.Pose = "A" if named == "A" else "T"
    scene.reset()
    scene.load_glb(model)
    parts = scene.mesh_objects()
    if not parts:
        raise OperationFailure(f"{name} holds no mesh")
    humanoid_bones = skeletons.humanoid(pose)
    if body == "rider":
        prefixes = (job.text("rider_part", "rider"), job.text("mount_part", "mount"))
        refuse_unclaimed(name, parts, prefixes)
        riders, mounts = (named_parts(name, parts, prefix) for prefix in prefixes)
        rider, mount = scene.join(riders), scene.join(mounts)
        skinned = [rider, mount]
        animated, rig = rider, rig_part(rider, "rider-rig", humanoid_bones, uniform=True)
        mount_bones = skeletons.mount()
        rig_part(mount, "mount-rig", mount_bones, uniform=False)
        skeleton_sizes = {"rider-rig": len(humanoid_bones), "mount-rig": len(mount_bones)}
    else:
        animated = scene.join(parts)
        rig = rig_part(animated, "rig", humanoid_bones, uniform=True)
        skinned = [animated]
        skeleton_sizes = {"rig": len(humanoid_bones)}
    clips = skeletons.add_shared_clips(rig)
    inverted = inverted_faces(animated, rig, clips)
    unweighted = sum(unweighted_vertices(part) for part in skinned)
    scene.export_glb(job.out / RIGGED_FILE)
    total = sum(inverted.values())
    checks: list[Check] = [
        {
            "name": "maxInvertedFaces",
            "passed": total == 0,
            "value": float(total),
            "limit": 0.0,
            "message": f"{total} faces turn inside out while the shared clips play: {inverted}",
        },
        {
            "name": "maxUnweightedVertices",
            "passed": unweighted == 0,
            "value": float(unweighted),
            "limit": 0.0,
            "message": f"{unweighted} vertices follow no bone",
        },
    ]
    metrics: Metrics = {
        "model": name,
        "body": body,
        "pose": pose,
        "skeletons": skeleton_sizes,
        "clips": clips,
        "inverted_faces": inverted,
        "unweighted_vertices": unweighted,
        "rigged": scene.measure(job.out / RIGGED_FILE),
    }
    return Checked(metrics, checks)
