# Rig

The `rig` stage gives the game mesh a skeleton and the shared clips. It is a Blender worker operation that runs on the CPU, and the stage places in the `cpu` lane of the [workflow](steps.md#workflow).

```text
bake/baked.glb ─▶ fit the shared skeleton to each part's bounds ─▶ reference body (Skin modifier) ─▶ automatic weights
                                                                                                            │
rigged.glb + checks ◀── shared clips, inverted faces counted per clip ◀── weights transferred to the part ◀──┘
```

## Body plans

`rigParams(project, asset)` in [core/src/workers/blender/index.ts](../core/src/workers/blender/index.ts) reads the asset's body and the project's `pose.humanoid` from the [project config](project-config.md), and `rigStage` builds the stage.

| Body | Skeletons | Clips |
| --- | --- | --- |
| `humanoid` | the shared humanoid, 17 bones, in the project pose (`A` or `T`) | the shared clips |
| `rider` | two parts: the part named `rider*` on the shared humanoid in the project pose, the part named `mount*` on the shared mount, 13 bones, at rest | the shared clips on the rider; none on the mount |
| `creature` | refused: see below | none |
| `object`, or a kind that is not animated | refused: it gets no skeleton | none |

The mesh comes from the rig-pose images where the project has them: the cutout and the later stages build from them instead of the concept (`assetsmith rig-pose`). So the mesh stands in the pose the skeleton is built in.

The shared clips are `idle` and `walk`, 25 frames each, in [skeletons.py](../workers/blender/assetsmith_blender/skeletons.py). Each is an action and a muted NLA track of its rig, so a file with two skeletons still exports every clip.

## The check

`maxInvertedFaces` must be 0. Every third frame of every clip, each triangle's posed normal is compared, in world space, with its rest normal turned by its dominant bone. A triangle that faces the other way counts as inverted.

`maxUnweightedVertices` must be 0: a vertex with no bone weight stays still while the clips play, which would also hide it from the first check.

A rider model holds only parts named `rider*` and `mount*` (any case; the params `rider_part` and `mount_part` change the prefixes). Any other part fails the job and is named.

## What riders and creatures still need

- A seated rider: the fit places standing legs. A rider whose legs straddle the mount needs a seated leg layout, or a fit from landmarks instead of the bounding box.
- Mount clips: the mount stays at rest. Riding needs mount clips that move in step with the rider's, and a seat bone that carries the rider.
- Creatures: a skeleton per body plan (four legs, six legs, wings, tail), a fit from landmarks, and clips per skeleton (plan unit 13).
- Weights on thin or touching limbs: the weights come from a reference body built from the skeleton, so limbs closer than the skin radius share weights.

## Tests

`core/test-blender/rig.test.ts` runs Blender on the [example project](../examples/tabletop/README.md). A T-pose humanoid and a rider on a mount, both built from the shared skeletons, play the shared clips with no inverted face. The rider file has two skins. A creature and a still kind are refused, and so is a rider with a third part. A rider thinner at the hips folds triangles in `walk` and fails `maxInvertedFaces`. The tests also check that the clips drive only the rider's joints, and that a rider with two rider parts rigs after `uvs` and `bake`, the order the workflow runs.
