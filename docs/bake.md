# Bake

The `bake` stage moves the look of the dense textured mesh onto the game mesh. Blender's Cycles bakes it, on the CPU, onto the UVs of the low mesh. The stage places in the `cpu` lane of the [workflow](steps.md#workflow).

```text
texture/…glb (high, textured) ─┐
                               ├─▶ bake-stage.ts ─▶ Blender worker, operation bake ─▶ baked.glb + 4 PNG maps
uvs/unwrapped.glb (low, UVs) ──┘          │                                                   │
                                          └────────── texture checks ◀────────────────────────┘
```

The low mesh is the `retopo` output after the `uvs` stage: QuadWild writes no UVs. A low mesh with no UV set fails the job, with an error that names the parts without UVs.

## The maps

| Map | Bake | Colour space |
| --- | --- | --- |
| `base_color.png` | the high material's Base Color, through an emission shader | sRGB |
| `roughness.png` | its Roughness, through an emission shader | Non-Color |
| `metallic.png` | its Metallic, through an emission shader | Non-Color |
| `normal.png` | Cycles `NORMAL`, tangent space | Non-Color |

`baked.glb` is the low mesh with one material that uses the four maps. The high parts are left out of it. The low parts are joined for the bake and split again after it, so each keeps its name: the rig stage finds a rider's `rider*` and `mount*` parts by name.

## Params

| Param | Default | Meaning |
| --- | --- | --- |
| `high` | required | the input that holds the textured dense mesh, for example `texture/textured.glb` |
| `low` | required | the input that holds the unwrapped game mesh, for example `uvs/unwrapped.glb` |
| `size` | 1024 | side of each map, in pixels |
| `margin_pixels` | 8 | how far each UV island is bled out |
| `cage_extrusion` | 2 % of the low mesh's bounding box diagonal | how far rays start outside the low surface |
| `palette` | none | hex colours the base colour map is compared with |
| `texture_checks` | none | more [texture thresholds](quality-checks.md), on top of the ones the stage always sets |

The stage always checks the base colour map's side against `size` (`minAtlasSize`, `maxAtlasSize`), that `baked.glb` has one material (`maxMaterials`), and that the bake reached at least a quarter of the base colour map (`minBakedShare`): a bake whose rays miss the high mesh leaves the map transparent. Each high material must have a Principled BSDF on its output, which the glTF importer builds for every material but an unlit one.

`bakeStage` in [core/src/workers/blender/index.ts](../core/src/workers/blender/index.ts) builds the stage, and `bakeWorker` the worker.

## Tests

`core/test-blender/bake.test.ts` runs Blender. A UV sphere with a red north half and a blue south half bakes onto an icosphere unwrapped by the `uvs` stage. The test checks that the texture checks pass, that each colour covers at least 30 % of the base colour map, and that at least 90 % of the normal map faces out. The same icosphere without its `uvs` stage fails the job, and a high orb moved out of reach fails `minBakedShare`. `dashboard/test/bake.test.ts` shows the failed step on the dashboard and the bake in the CPU lane, with a stand-in for Blender.
