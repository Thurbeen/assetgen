# Rig

The `rig` stage gives the game mesh a skeleton and the shared clips. It is a [Blender worker](blender-worker.md) operation that runs on the CPU, in the `cpu` lane of the [workflow](steps.md#workflow). `rigParams(project, asset)` in [core/src/workers/blender/index.ts](../core/src/workers/blender/index.ts) reads the asset's body and the project's `pose.humanoid` from the [project config](project-config.md), and `rigStage` builds the stage.

The stage fits a shared skeleton to each part's bounds, builds a reference body from the skeleton, computes automatic weights on it and transfers them to the part.

## Body plans

| Body | Skeletons | Clips |
| --- | --- | --- |
| `humanoid` | the shared humanoid in the project pose (`A` or `T`) | the shared clips |
| `rider` | the part named `rider*` on the shared humanoid; the part named `mount*` on the shared mount, at rest | the shared clips on the rider; none on the mount |
| `creature` | refused | none |
| `object`, or a kind that is not animated | refused | none |

Build the mesh from the rig-pose images (`assetsmith asset rig-pose`), so it stands in the pose the skeleton is built in.

A rider model holds only parts named `rider*` and `mount*`, in any case; `rider_part` and `mount_part` change the prefixes. Any other part fails the job.

The shared skeletons and the `idle` and `walk` clips are in [skeletons.py](../workers/blender/assetsmith_blender/skeletons.py).

## Why a creature is refused

The shared skeletons are a biped and a mount. A creature needs a skeleton of its own per body plan (four legs, six legs, wings, tail), fitted from landmarks rather than bounds, and clips made for that skeleton. None of that exists yet, so the stage refuses a creature instead of rigging it wrong.

## Limits

- A rider is fitted with standing legs. A rider whose legs straddle the mount needs a seated layout.
- The mount stays at rest, with no seat bone that carries the rider.
- Weights come from a reference body built from the skeleton, so limbs closer than its skin radius share weights.

## The checks

- `maxInvertedFaces` must be 0: on every third frame of every clip, a triangle whose posed normal faces away from its rest normal, turned by its dominant bone, counts as inverted.
- `maxUnweightedVertices` must be 0: a vertex with no bone weight stays still while the clips play.
