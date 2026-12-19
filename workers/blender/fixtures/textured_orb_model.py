import bpy

NORTH = (0.816, 0.071, 0.071, 1.0)
SOUTH = (0.063, 0.188, 0.816, 1.0)
TEXTURE_SIDE = 16

bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=1.0)
orb = bpy.context.active_object
assert orb is not None
image = bpy.data.images.new("north-and-south", TEXTURE_SIDE, TEXTURE_SIDE, alpha=True)
pixels: list[float] = []
for row in range(TEXTURE_SIDE):
    pixels += (NORTH if row >= TEXTURE_SIDE // 2 else SOUTH) * TEXTURE_SIDE
image.pixels.foreach_set(pixels)
image.pack()
material = bpy.data.materials.new("north-and-south")
material.use_nodes = True
tree = material.node_tree
assert tree is not None
texture = tree.nodes.new("ShaderNodeTexImage")
assert isinstance(texture, bpy.types.ShaderNodeTexImage)
texture.image = image
texture.interpolation = "Closest"
shader = tree.nodes["Principled BSDF"]
tree.links.new(tree.nodes[texture.name].outputs["Color"], shader.inputs["Base Color"])
for socket, value in (("Roughness", 0.8), ("Metallic", 0.0)):
    shader.inputs[socket].default_value = value  # type: ignore[attr-defined]
assert isinstance(orb.data, bpy.types.Mesh)
orb.data.materials.append(material)
