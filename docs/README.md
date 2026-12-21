# Docs

Use:

- [Local pipeline](local-pipeline.md): the `thurcast` command, the app commands it shares with the dashboard, its profiles and the model licences.
- [Dashboard](dashboard.md): its config and the files it shares, its access rules, and running it as a service.
- [Desktop app](desktop-app.md): the Tauri window around the dashboard.
- [Project config](project-config.md): a project's kinds, views, pose and style.

The production system in `core/`:

- [Store contract](store-contract.md): the files an asset store holds, and `verify`.
- [Runner](runner.md): batches, jobs, workers, the GPU lock and events.
- [Pipeline](pipeline.md): a project's stages, the board they draw and the editor that changes them.
- [Steps](steps.md): how a run becomes steps, the progress file a worker writes, and the gate 2 and winner rules.
- [Rented GPUs](rental.md): the rental settings, the budget guard and the watchdog.
- [Quality checks](quality-checks.md): the mesh, UV, texture and LOD measures.

Stages and workers:

- [Image worker](image-worker.md): FLUX.2 klein, the concept and views stages.
- [Cutout](cutout.md): BiRefNet through ONNX Runtime.
- [Retopology](retopology.md): QuadWild-BiMDF in a container.
- [Blender worker](blender-worker.md), [Bake](bake.md) and [Rig](rig.md).
- [Turn adapter](turn-adapter.md) and the [adapter loop](adapters.md) that trains it in rounds.

The repository:

- [CI and the gate](ci.md): the checks and how to add one.
- [Private content check](private-content.md): how a private project's names stay out.
- [Deprecations](deprecations.md): the former names still read, and when they go.
