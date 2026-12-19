# Retopology

The `retopo` stage turns the dense mesh of the `shape` stage into a quad mesh within the profile's triangle budget. It runs [QuadWild-BiMDF](https://github.com/cgg-bern/quadwild-bimdf) on the CPU, in a container, and places in the `cpu` lane of the [workflow](steps.md#workflow). `retopoStage({ triangles })` and `quadwildWorker()` in `core/src/workers/quadwild/index.ts` add it to a batch.

Build the image once:

```sh
just quadwild-image
```

`workers/quadwild/retopo.sh` runs the image with `podman`, with no network. `ASSETSMITH_CONTAINER` names another engine and `ASSETSMITH_QUADWILD_IMAGE` another image.

## The tool

- [workers/quadwild/Dockerfile](../workers/quadwild/Dockerfile) builds the v0.0.2 tag from source, without Gurobi and without Blossom5. The release's prebuilt binaries are not used.
- The build applies one upstream fix made after the tag: without it, `quad_from_patches` built with GCC 14 writes its output and never exits.
- QuadWild-BiMDF is GPL-3.0. assetsmith only starts it as a separate process in its own container and reads the OBJ file it writes. No QuadWild code is linked into or imported by assetsmith; keep it that way.

## The stage

- An open mesh is refused before the tool runs (`maxOpenInputEdges`). The welded input is kept as `dense.obj`, to find the hole in.
- QuadWild's quad count falls with the square of its scale. When the first run is over the budget, the stage runs it once more at `sqrt(triangles / budget) × 1.1`.
- The output `model.glb` must be closed, oriented and accepted by manifold-3d (see [quality checks](quality-checks.md#mesh)), within `triangles`, with at least `min_quad_fraction` quads (default 0.9).

| Param | Meaning |
| --- | --- |
| `triangles` | Required. The profile's triangle budget, `game.triangles` in its TOML. |
| `min_quad_fraction` | The fraction of faces that must be quads. Default 0.9. |
| `timeout_seconds` | How long one run may take before the job fails. Default 3600. |
