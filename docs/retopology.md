# Retopology

The `retopo` stage turns the dense mesh of the `shape` stage into a quad mesh within the profile's triangle budget. It runs [QuadWild-BiMDF](https://github.com/cgg-bern/quadwild-bimdf) on the CPU, in a container, and places in the `cpu` lane of the [workflow](steps.md#workflow).

```text
shape/model.glb ─▶ stage.ts ─▶ dense.obj ─▶ retopo.sh ─▶ container: quadwild, quad_from_patches ─▶ quads.obj
                      │                                                                              │
                      └──────────── checks ◀── model.glb (quads split in two triangles) ◀───────────┘
```

## The tool

- QuadWild-BiMDF v0.0.2, the latest release, tag commit `eef4fc390f071c4194196b0bea3b6fc243893adf`, read from the GitHub releases and tags on 18 December 2026. `main` is 23 commits ahead of the tag; the image builds the tag.
- [workers/quadwild/Dockerfile](../workers/quadwild/Dockerfile) builds it from source on Debian 13 (`trixie-20261123-slim`, pinned by digest), without Gurobi (`QUADRETOPOLOGY_WITH_GUROBI=0`) and without Blossom5 (`SATSUMA_ENABLE_BLOSSOM5=0`; its submodule is not fetched). The release's prebuilt binaries are not used.
- The build applies one upstream fix made after the tag, commit `a6b6b96d7c23`: it adds the missing `return 0` at the end of `main()`. Built with GCC 14 without it, `quad_from_patches` writes its output and then never exits.
- QuadWild-BiMDF is GPL-3.0. assetsmith only starts it as a separate process in its own container and reads the OBJ file it writes. No QuadWild code is linked into or imported by assetsmith.

Build the image once:

```sh
just quadwild-image
```

## The stage

`core/src/workers/quadwild/stage.ts` is a subprocess worker. `quadwildWorker()` declares it and `retopoStage({ triangles })` adds the stage to a batch. It:

1. Takes the one `.glb` input and welds its vertices.
2. Refuses an open mesh before the tool runs: a boundary or non-manifold edge fails the check `maxOpenInputEdges`, which opens a finding. The stage keeps the welded input as `dense.obj`, to find the hole in.
3. Writes `dense.obj`, runs the CLI on its folder and reads `quads.obj`. The CLI takes a scale, QuadWild's `scaleFact`: the quad count falls with its square. When the first quads at scale 1 are over the budget, the stage runs the CLI once more, at `sqrt(triangles / budget) × 1.1`. The CLI is `workers/quadwild/retopo.sh`, which runs the image with `podman` (`ASSETSMITH_CONTAINER` names another engine, `ASSETSMITH_QUADWILD_IMAGE` another image), with no network and with `--init`, so stopping the CLI stops QuadWild in the container.
4. Writes `quads.obj` and `model.glb`, and checks them.

| Param | Meaning |
| --- | --- |
| `triangles` | Required. The profile's triangle budget, `game.triangles` in its TOML (2000 in `generic`). |
| `min_quad_fraction` | The fraction of faces that must be quads. Default 0.9. |
| `timeout_seconds` | How long one CLI run may take before it is stopped and the job fails with `did not finish within N s`. Default 3600. |

The checks, each one a finding when it fails:

| Check | Limit |
| --- | --- |
| `maxNonManifoldEdges`, `maxBoundaryEdges`, `maxInconsistentEdges`, `maxDegenerateTriangles` | 0, from the [mesh check](quality-checks.md) |
| `maxTriangles` | `triangles` |
| `minQuadFraction` | `min_quad_fraction` |
| `manifold3d` | manifold-3d accepts the mesh |

## Tests

- `npm test` in `core` runs the stage through the runner with a stand-in CLI (`core/test/stages/fake-quadwild.ts`), on an icosphere of 5,120 triangles and on the same sphere with one triangle removed.
- `just quadwild` builds the image and runs `npm run test:quadwild`, the same two meshes through the real container.
