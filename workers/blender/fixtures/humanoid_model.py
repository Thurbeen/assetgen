from mathutils import Vector

from assetsmith_blender import skeletons

HEIGHT = 1.8
skeletons.body("figure", skeletons.humanoid("T"), Vector((0, 0, 0)), Vector((HEIGHT, HEIGHT, HEIGHT)), girth=1.3)
