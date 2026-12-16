import bmesh
import bpy
from mathutils import Matrix, Quaternion
from walker_parts import BODY, HEAD_TO_ITS_LEFT_AND_FRONT


def rig() -> bpy.types.Object:
    armature = bpy.data.objects.new("rig", bpy.data.armatures.new("rig"))
    bpy.data.scenes[0].collection.objects.link(armature)
    bpy.data.scenes[0].view_layers[0].objects.active = armature
    bpy.ops.object.mode_set(mode="EDIT")
    if not isinstance(armature.data, bpy.types.Armature):
        raise TypeError("the rig is not an armature")
    root = armature.data.edit_bones.new("root")
    root.head, root.tail = (0.0, 0.0, 0.0), (0.0, 0.0, 1.0)
    head = armature.data.edit_bones.new("head")
    head.head, head.tail = (0.0, 0.0, 1.1), (0.0, 0.0, 1.4)
    head.parent = root
    bpy.ops.object.mode_set(mode="OBJECT")
    return armature


def part(
    name: str,
    size: tuple[float, float, float],
    centre: tuple[float, float, float],
    bone: str,
    armature: bpy.types.Object,
) -> None:
    soup = bmesh.new()
    bmesh.ops.create_cube(soup, size=1.0, matrix=Matrix.Translation(centre) @ Matrix.Diagonal((*size, 1.0)))
    mesh = bpy.data.meshes.new(name)
    soup.to_mesh(mesh)
    soup.free()
    material = bpy.data.materials.new(name)
    mesh.materials.append(material)
    shape = bpy.data.objects.new(name, mesh)
    bpy.data.scenes[0].collection.objects.link(shape)
    shape.vertex_groups.new(name=bone).add(range(len(mesh.vertices)), 1.0, "REPLACE")
    shape.parent = armature
    modifier = shape.modifiers.new("rig", "ARMATURE")
    if not isinstance(modifier, bpy.types.ArmatureModifier):
        raise TypeError("the modifier is not an armature modifier")
    modifier.object = armature


def nod(armature: bpy.types.Object) -> None:
    if armature.pose is None:
        raise TypeError("the rig has no pose")
    bone = armature.pose.bones["head"]
    bone.rotation_mode = "QUATERNION"
    for frame, angle in ((1, 0.0), (12, 0.4), (24, 0.0)):
        bone.rotation_quaternion = Quaternion((1.0, 0.0, 0.0), angle)
        bone.keyframe_insert("rotation_quaternion", frame=frame)
    if armature.animation_data is None or armature.animation_data.action is None:
        raise TypeError("keying the head made no action")
    armature.animation_data.action.name = "nod"


walker = rig()
for name, size, centre, bone in (BODY, HEAD_TO_ITS_LEFT_AND_FRONT):
    part(name, size, centre, bone, walker)
nod(walker)
