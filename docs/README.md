# Docs

Use:

- [Local pipeline](local-pipeline.md): install, the `thurcast` command, its profiles, VRAM and the model licences. `thurcast capabilities --json` lists every command, page and route.
- [Dashboard](dashboard.md): its config and the files it shares, its access rules, and running it as a service.
- [Desktop app](desktop-app.md): the Tauri window around the dashboard.
- [Regenerate an asset](regenerate.md): a new version of a whole asset from what is wrong with it.
- [Project config](project-config.md): a project's kinds, views, pose and style.
- [Ideas and artistic direction](direction.md): the reference library, the confirmed direction, and creating an asset from them.

The production system in `core/`:

- [Store contract](store-contract.md): the files an asset store holds, and `verify`.
- [Runner](runner.md): batches, jobs, workers, the GPU lock and events.
- [Pipeline](pipeline.md): why no pipeline is defined first, how a run becomes steps, and the versions of an asset.
- [Rented GPUs](rental.md): the rental settings, the budget guard and the watchdog.
- [Quality checks](quality-checks.md): the mesh, UV, texture and LOD measures.

Stages and workers:

- [Image worker](image-worker.md): FLUX.2 klein, the concept and views stages.
- [Final images](final-images.md): concept images with FLUX 3 on a rented GPU, the list format and the licence.
- [Dense shapes](dense-shapes.md): detailed meshes with TRELLIS.2 and, unless left out, Direct3D-V3 on a rented GPU, the list format and the licences.
- [Cutout](cutout.md): BiRefNet through ONNX Runtime.
- [Retopology](retopology.md): QuadWild-BiMDF in a container.
- [Blender worker](blender-worker.md), [Bake](bake.md) and [Rig](rig.md).
- [Turn adapter](turn-adapter.md) and the [adapter loop](adapters.md) that trains it in rounds.

The repository:

- [AGENTS.md](../AGENTS.md) holds the rules for agents that work on the code. [The skill](../.agents/skills/thurcast/SKILL.md) tells an agent how to run the pipeline. `just gate` runs every check that CI runs.
- [CI and the gate](ci.md): the checks and how to add one.
- [Private content check](private-content.md): how a private project's names stay out.
- [Deprecations](deprecations.md): the former names still read, and when they go.
