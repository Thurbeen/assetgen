import bmesh
import bpy

soup = bmesh.new()
bmesh.ops.create_icosphere(soup, subdivisions=3, radius=1.0)
mesh = bpy.data.meshes.new("orb")
soup.to_mesh(mesh)
soup.free()
bpy.data.scenes[0].collection.objects.link(bpy.data.objects.new("orb", mesh))
