# Blender worker

Unit 6 of the [plan](plan.md#the-17-units), built in `workers/blender/` (Python, run inside Blender) and `core/src/workers/blender/` (TypeScript): the worker the [runner](runner.md) starts for every job that needs Blender. This unit brings four operations: `model`, `render`, `unwrap` and `intersections`. Baking and rigging come with later units.

```text
runner ──► _pipeline/jobs/<key>/job.json ──► env <software driver> blender --background --factory-startup --gpu-backend opengl … --offline-mode
                                              --python-exit-code 1 --python workers/blender/worker.py -- job.json
                                                   │ reads inputs/, runs one operation, writes out/
                                                   ▼
runner ◄── result.json: status, outputs with sha256, metrics, tool_versions {blender, python}
```

The worker reads files from the job folder and writes files into it. It opens no socket and never sees the store: the runner stages the inputs and copies the outputs into a round.

```sh
cd workers/blender
uv sync --locked
uv run ruff check && uv run ruff format --check
uv run mypy                    # strict, against the Blender API stubs
./generate-contract.sh         # rewrite the Python contract types after a schema change

cd ../../core
npm run test:blender           # the worker behind the runner; needs Blender 5.3.1 on the PATH or in ASSETSMITH_BLENDER
```

## Using it from a batch

`core/src/workers/blender/index.ts` gives a batch its worker entry and its stages:

```ts
import { blenderStage, blenderWorker } from "./src/workers/blender/index.ts";

const batch = {
  workers: { blender: blenderWorker() },
  stages: [
    blenderStage("model", { needs: ["code"] }),
    blenderStage("render", { needs: ["model"], params: { size: 512 } }),
    blenderStage("unwrap", { needs: ["model"] }),
    blenderStage("intersections", { needs: ["model"] }),
  ],
};
```

- `blenderWorker()` is a subprocess worker with the tool `blender` pinned to `BLENDER_VERSION`, no image and one variant that needs no VRAM, so its jobs never take the GPU lock. It finds the binary in `ASSETSMITH_BLENDER`, else on the `PATH`.
- `blenderStage(operation)` gives the stage the name in the table below and puts the operation in the stage's params, where the worker reads it.

| Operation | Stage | Inputs | Outputs |
| --- | --- | --- | --- |
| `model` | `model` | the model script, and every file it imports | every `.glb` the script wrote, or `model.glb` |
| `render` | `review` | one `.glb` | `view_front.png`, `view_back.png`, `view_left.png`, `view_right.png`, `turntable_000.png` and on |
| `unwrap` | `uvs` | one `.glb` | `unwrapped.glb` |
| `intersections` | `intersections` | one `.glb` | `intersections.json` |

An operation that takes one `.glb` uses the job's only `.glb` input. When the job has several, the param `model` names one, as `<stage>/<file>`.

## The operations

### model

Runs a character's model code inside Blender, on an empty scene, and returns the glb with its counts.

| Param | Default | Meaning |
| --- | --- | --- |
| `script` | the job's only `.py` input | the input to run, as `<stage>/<file>` |
| `out_env` | `ASSETSMITH_MODEL_OUT` | the environment variable that tells the script where to write |

- A script that writes one or more `.glb` files into the folder `out_env` names has exported its own model: those files are the outputs. A script written for another variable keeps working with `out_env` set to that variable's name.
- A script that writes none leaves its scene to the worker, which exports it as `model.glb`: modifiers applied, +Y up, skins and actions, no cameras or lights.
- Each glb is read back into an empty scene and counted. The metrics hold `models.<file>` with `triangles`, `parts` (mesh objects), `materials`, `bones` and `clips` (actions).
- The script's own folder is on the import path, so it can import the files staged beside it.
- A script that raises fails the job with `the model script <input> raised <Error>: <message> (<file> line <n>)`, naming where the error was raised, or the line of a syntax error. A non-zero `sys.exit` fails the job too.
- A glb that holds no mesh fails the job.
- The script runs with the job folder as working directory. It must write only there.

### render

Four orthographic views and a turntable of one glb, on a transparent background.

| Param | Default | Meaning |
| --- | --- | --- |
| `size` | 512 | width and height in pixels |
| `turntable_frames` | 12 | frames of one full turn, starting at the front; 0 for none |
| `engine` | `workbench` | `workbench` or `eevee` |

- The camera is level with the middle of the model and looks at it from the front (from −Y), the back, the model's left (from +X) and its right. Every picture uses the same frame, sized to the model's height or its widest horizontal diagonal, plus 10%.
- A rigged model is shown in its rest pose.
- Pictures are 8-bit RGBA PNG. The metrics hold `coverage`: for each view, the share of pixels the model covers.
- Workbench shows a material's texture when it has one, else its colour, under the studio light. EEVEE lights the model evenly with a white world.
- Workbench and EEVEE draw through OpenGL, and `blenderWorker()` starts Blender on Mesa's software driver, so a render runs on the CPU. Before the first picture the worker asks which renderer will draw, and fails the job when it is not a software driver; the metrics hold that `renderer`. Blender is also told not to fall back to another backend. EEVEE on the CPU is slow: allow minutes.

### unwrap

Gives every mesh of a glb one shared UV atlas by minimum-stretch unwrapping (Blender's `MINIMUM_STRETCH`, the SLIM method).

- Seams are not stored in a glb, so the worker first cuts islands with a smart projection (66° angle limit), marks their borders as seams, unwraps each island for minimum stretch and packs all islands of all meshes into one atlas.
- `margin` (default 0.004) is the space between islands, as a share of the atlas.
- The result is read back and counted. A result whose triangles, parts, materials, bones or clips differ from the input fails the job.
- The glb goes through Blender's glTF import and export, so it keeps what those keep. Morph targets and extras are dropped.

### intersections

Counts the self-intersections of each mesh of a glb.

- Per mesh: vertices closer than a micrometre are welded, the faces are triangulated, and a BVH tree of the triangles is overlapped with itself. A pair counts when the two triangles share no vertex, each has corners on both sides of the other's plane, and the two stretches they cut on the planes' common line overlap. Distances under a micrometre count as zero.
- The micrometre is absolute and a glb stores 32-bit floats. The count is reliable for a model within about 8 units of the origin, which covers a character modelled in metres. Past about 16 units, rotated faces that only touch can count as a few crossings.
- Not counted: triangles that only touch or lie in the same plane (a box that rests on another has none), pairs that share a vertex, a surface whose vertices lie exactly on the surface it cuts, and duplicate geometry, which the weld merges.
- Parts are not tested against each other: a code-authored character is built from parts that overlap on purpose.
- `intersections.json` and the metrics hold `self_intersections` and the count per part.

## The contract in Python

`workers/blender/assetsmith_blender/contract/` holds the `Job` and `JobResult` types, generated from `core/schemas/job.schema.json` and `job-result.schema.json` by `generate-contract.sh` (datamodel-code-generator). CI regenerates them and fails on a difference, so the Python types cannot drift from the schemas.

The worker checks `job.json` against the generated type when it reads it and `result.json` before it writes it: required fields, unknown fields and the type of every value. It does not check string patterns such as the shape of a sha256; the runner checks those on both documents.

## Failures

A failure the worker foresees (a bad param, a script that raises, a pinned version that differs) and any other error of an operation both end in a `result.json` with the status `failed` and an `error`; the second kind reads `the <operation> operation broke: <Error>: <message>`. A job the worker cannot read (wrong arguments, a `job.json` that is not JSON or breaks the contract) ends the worker without a result, and the runner then reports the end of `worker.log`.

## The Blender version

The worker runs on Blender **5.3.1**, held in `BLENDER_VERSION` and in the CI workflow.

- The official 5.3.1 build, which CI downloads, bundles Python 3.13; the worker is type-checked for 3.13. A distribution's build can use another Python, and `tool_versions` records the one that ran.
- Every job carries the pinned version as its tool, so it is part of the job key and of the stage's record.
- The worker fails a job whose pinned version is not the version of the Blender that runs it, and reports `blender` and `python` in `tool_versions`, which the runner stores in the stage's provenance.

## Rulings

| Question | Ruling | Why |
| --- | --- | --- |
| Blender 5.2 LTS, as the design proposed, or 5.3 | 5.3.1 | It is the latest stable release and the version installed on the machine that runs the worker, and the Python pipeline already pins `bpy==5.3.*`. Model scripts written on 5.3 run under it unchanged. |
| How the worker learns the operation | From the param `operation`. | A stage name stays free to change, and the operation is part of the job key. |
| What "registers the worker" means | A function that returns the batch's worker entry. | Unit 2 ruled that workers are defined inside the batch. |
| Running the model script | In Blender's own process, with `runpy`. | A model script is written to run inside Blender. A script cannot be kept from the network or the disk by the worker; review of the code and the container of a later unit are the guard. |
| Who exports the glb | The script when it writes one, else the worker. | A script that already exports keeps its own settings; a new script should not need export code. |
| The four views | Front, back, left and right. | They are the views the concept stage draws, so a later check can compare silhouettes view by view. |
| Self-intersection across parts | Not counted. | Parts of a code-authored character overlap by design. |
| No network | `--offline-mode`, `--factory-startup`, and a worker that imports no network module. | Blender has no switch that forbids a script's own sockets. |
| Drawing on the CPU | The worker's command sets `LIBGL_ALWAYS_SOFTWARE=1` and Mesa as the GLX and EGL vendor through `/usr/bin/env`, and passes `--gpu-backend opengl --debug-gpu-backend-no-fallback`. | The worker declares that it needs no VRAM, so its jobs run outside the GPU lock; a render on the card would overlap a GPU job. It needs Mesa installed. |
| Type checker | mypy 2.4.1 in strict mode with `fake-bpy-module-latest` as the Blender stubs. | The stubs miss two enum values and one colour assignment; each has a `type: ignore` that mypy reports once the stubs are fixed. |
| Python outside `workers/` | A test in `core/test/` fails on any `.py` file outside `workers/`, `src/assetsmith/`, `tests/` and `scripts/`. | `src/assetsmith/` and `tests/` are the Python pipeline, which unit 16 removes; `scripts/` holds the repository's own checks. |

## Not built in this unit

- Baking, rigging and clips.
- A typed parts library for model code, and the type check of a model script before Blender runs it.
- A container for the worker, with the network switched off from outside.
- Seams chosen by the model code: `unwrap` always cuts its own islands.
