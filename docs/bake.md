# Bake

The `bake` stage moves the look of the dense textured mesh onto the game mesh. Blender's Cycles bakes it, on the CPU, onto the UVs of the low mesh. It places in the `cpu` lane of the [workflow](steps.md#workflow). `bakeStage` and `bakeWorker` in [core/src/workers/blender/index.ts](../core/src/workers/blender/index.ts) add it to a batch.

The low mesh is the `retopo` output after the `uvs` stage: QuadWild writes no UVs. A low mesh with no UV set fails the job.

## The maps

| Map | Bake | Colour space |
| --- | --- | --- |
| `base_color.png` | the high material's Base Color | sRGB |
| `roughness.png` | its Roughness | Non-Color |
| `metallic.png` | its Metallic | Non-Color |
| `normal.png` | Cycles `NORMAL`, tangent space | Non-Color |

`baked.glb` is the low mesh with one material that uses the four maps. Each low part keeps its name: the rig stage finds a rider's `rider*` and `mount*` parts by name.

Each high material must have a Principled BSDF on its output. The glTF importer builds one for every material but an unlit one.

## Params

| Param | Default | Meaning |
| --- | --- | --- |
| `high` | required | the input that holds the textured dense mesh, for example `texture/textured.glb` |
| `low` | required | the input that holds the unwrapped game mesh, for example `uvs/unwrapped.glb` |
| `size` | 1024 | side of each map, in pixels |
| `margin_pixels` | 8 | how far each UV island is bled out |
| `cage_extrusion` | 2 % of the low mesh's bounding box diagonal | how far rays start outside the low surface |
| `palette` | none | hex colours the base colour map is compared with |
| `texture_checks` | none | more [texture thresholds](quality-checks.md#textures) |

The stage always checks the map size, one material, and that the bake covered at least a quarter of the base colour map (`minBakedShare`): rays that miss the high mesh leave the map transparent.
