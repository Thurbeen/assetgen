# Blender worker

Built in `workers/blender/` (Python, run inside Blender) and `core/src/workers/blender/` (TypeScript): the worker the [runner](runner.md) starts for every job that needs Blender. Its operations are `model`, `render`, `still`, `unwrap`, `intersections`, [`bake`](bake.md) and [`rig`](rig.md).

```text
runner ──► _pipeline/jobs/<key>/job.json ──► blender --background … --python workers/blender/worker.py -- job.json
                                                   │ reads inputs/, runs one operation, writes out/
                                                   ▼
runner ◄── result.json: status, outputs with sha256, metrics, tool_versions {blender, python}
```

The worker reads files from the job folder and writes files into it. It never sees the store: the runner stages the inputs and copies the outputs into a round.

`just blender` runs its lint, type check and tests (see [ci.md](ci.md)). The tests need Blender 5.3.1 and Mesa, on the `PATH` or in `THURCAST_BLENDER`.

## Using it from a batch

`blenderWorker()` and `blenderStage(operation)` in `core/src/workers/blender/index.ts` give a batch its worker entry and its stages; `STAGE_OF_OPERATION` there maps each operation to its stage name. The worker needs no VRAM, so its jobs never take the GPU lock.

An operation that takes one `.glb` uses the job's only `.glb` input. When the job has several, the param `model` names one, as `<stage>/<file>`.

## The operations

### model

Runs a character's model code inside Blender, on an empty scene.

- The script finds the folder to write to in the environment variable `THURCAST_MODEL_OUT`. The param `out_env` names another variable, for a script written for one.
- A script that writes one or more `.glb` files there has exported its own model. A script that writes none leaves its scene to the worker, which exports it as `model.glb`: modifiers applied, +Y up, skins and actions, no cameras or lights.
- The script's own folder is on the import path, and the job folder is its working directory. It must write only there.
- The script runs in Blender's own process. Blender has no switch that stops a script's own sockets or disk access: `--offline-mode` and `--factory-startup` are all the worker sets, so review the model code.
- A script that raises, or exits non-zero, fails the job with the file and line. A glb with no mesh fails the job.

### render

Four orthographic views (front from −Y, back, left from +X, right) and a turntable of one glb, on a transparent background, in 8-bit RGBA PNG. Params: `size` (512), `turntable_frames` (12, 0 for none) and `engine` (`workbench` or `eevee`). A rigged model is shown in its rest pose.

Rendering runs on the CPU: `blenderWorker()` starts Blender through `/usr/bin/env` on Mesa's software driver with `--gpu-backend opengl --debug-gpu-backend-no-fallback`, so a render never overlaps a GPU job on the card. The worker fails the job when the renderer is not a software driver. It needs Mesa installed. EEVEE on the CPU is slow: allow minutes.

### still

One picture of a glb, `still.png`, for the [preview](dashboard.md#preview-of-a-3d-model) on a card: 8-bit RGBA on a transparent ground, `size` (640) pixels square, drawn on the CPU like `render`. The dashboard starts it, not a stage.

- The angle is the "Three-quarter" view of the 3D viewer, for every model. The frame is the model's own bounds seen from there, plus 6%.
- The lights are those of the viewer (`dashboard/web/turntable.ts`): its sky and ground light and its key light. A gamma of 1.6 then lifts the dark tones. A box of sRGB grey 48 has a mean brightness of 77 of 255, and a white one stays below 255.
- A material with a glow (emissive) texture shows, at each point, the brighter of its colour and its glow times the emissive strength, under the same lights. So a lamp that glows in one spot keeps its lit colour everywhere else, and a glow texture that repeats the colour changes nothing. A tint in the emissive factor is not applied, and a model with vertex colours but no colour texture shows grey under its glow. The two are combined at 2048 pixels a side at most. When either texture has its own UV set, transform or mixed wrapping, only the colour is shown.

### unwrap

Gives every mesh of a glb one shared UV atlas by minimum-stretch unwrapping (Blender's SLIM). A glb stores no seams, so the worker always cuts its own islands with a smart projection first. `margin` (default 0.004) is the space between islands, as a share of the atlas.

The glb goes through Blender's glTF import and export: morph targets and extras are dropped.

### intersections

Counts the self-intersections of each mesh of a glb, into `intersections.json` and the metrics.

- Parts are not tested against each other: a code-authored character is built from parts that overlap on purpose.
- Triangles that only touch or lie in one plane, and pairs that share a vertex, do not count.
- The weld and contact tolerance is one micrometre, absolute, on 32-bit floats. The count is reliable within about 8 units of the origin. Past about 16 units, faces that only touch can count as a few crossings.

## The contract in Python

`workers/blender/thurcast_blender/contract/` holds the `Job` and `JobResult` types, generated from `core/schemas/job.schema.json` and `job-result.schema.json` by `generate-contract.sh`. CI regenerates them and fails on a difference. Run it after a schema change.

The worker checks `job.json` and `result.json` against those types, but not string patterns such as a sha256; the runner checks those.

## Failures

Any error of an operation ends in a `result.json` with the status `failed` and an `error`. A job the worker cannot read ends the worker without a result, and the runner reports the end of `worker.log`.

## The Blender version

The worker runs on Blender **5.3.1**, held in `BLENDER_VERSION` and in the CI workflow. It matches the `bpy==5.3.*` the Python pipeline pins, so model scripts run the same in both.

- The official 5.3.1 build bundles Python 3.13, and the worker is type-checked for 3.13. A distribution's build can use another Python; `tool_versions` records the one that ran.
- The pinned version is part of every job key. The worker fails a job whose pinned version is not the version of the Blender that runs it.
- mypy checks against `fake-bpy-module-latest`, whose stubs miss a few enum values and assignments: each has a `type: ignore`.
