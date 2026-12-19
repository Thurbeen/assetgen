# Architecture

One TypeScript core owns the store and sends jobs to workers. Python exists only inside the Blender and model workers.

![The dashboard and the Fleet agents go through the TypeScript core, which owns the store and sends jobs to workers](architecture.svg)

The core is the only writer of the store. The dashboard, the agents and the workers all go through it, so every output gets a checksum, a provenance record and a gate, whoever produced it.

## The stage contract

Every stage, whether a model, Blender, Godot or plain TypeScript, is the same thing to the runner: a job with inputs named by sha256, parameters and a pinned tool, that writes output files and a metrics object. The job key is the hash of the stage, the asset and those three ([the exact fields](runner.md#the-job-and-its-key)). So a job that already ran is skipped, a killed batch resumes where it stopped, and an interrupted cloud instance costs only the job it was on.

| State | Set by | Meaning |
| --- | --- | --- |
| `queued → running → produced` | runner | Outputs written to a new immutable round, with sha256 and provenance (worker image digest, model revision, tool versions, seed, assetsmith commit). |
| `failed` | runner | The job failed. Its error is recorded, the later stages of that asset wait, and the other assets go on. |
| `stopped` | a person, with `stop` | The job was stopped by hand. Its reason is recorded, its folder is kept, and no run starts it until `resume` ([stopping a batch](runner.md#stopping-a-batch)). |
| `checked` | runner | The stage's automatic checks passed. A failed check opens a finding and stops the asset at this stage. |
| `qa-passed` | QA agent | The agent looked at the outputs against the approved concept and has no open finding. |
| `approved` or `redo` | the owner, or the gate policy | Approval is tied to the output hashes, as it is today for concepts. A redo is a new round with the owner's comment as input; a fixer or coder agent picks it up. |

Downstream stages start only from approved inputs. An approval is void if the hash changes, which the current dashboard already enforces for images.

## Batches and agents on Fleet

- **Batches** are queue entries in the store, executed by the runner as a user service. Fleet 3.45 has no command or job kind (a Task is always an agent session), so wrapping a batch in a Task would add a session that does nothing. A `CronTask` or an agent can still launch one with `assetsmith run`.
- **Events.** The runner publishes `assetsmith.stage.*` and `assetsmith.batch.*` events to a Fleet Board. Agents subscribe to it; the dashboard gets the same events over its existing server-sent stream.
- **Agents** are Fleet Tasks started from templates: QA (per stage, read-only, writes findings), fixer (answers a finding or a redo comment by changing parameters or prompts and re-queuing), coder (writes or edits a character's model code). A `Workflow` chains them where a stage needs several.
- **Fleet stores no content.** Its Artifact kind is a declaration without storage or checksums, so assetsmith keeps its own store. The dashboard reads Fleet through `fleet … --json` and `fleet watch`; there is no HTTP API to call.

## Language: TypeScript, not Go

The design rules for TypeScript. The dashboard is already TypeScript running directly on Node 26. glTF-Transform 4.5.1, meshoptimizer 1.3, manifold-3d 4.0.0, the Khronos glTF validator and ONNX Runtime 1.31 all ship as npm packages; from Go each would be a cgo binding or a subprocess. One language keeps one toolchain and one test runner. Go would give a single static binary, which this system does not need.

### Typed everywhere, compiled where it pays

The aim behind "Go or TypeScript" is typed, and where possible compiled, code. The design applies that to every language left in the system, including the parts that must stay Python.

| Code | Language | How types are enforced |
| --- | --- | --- |
| Store, runner, mesh checks, dashboard, CLI | TypeScript | Strict compiler settings, no `any`, type check in the gate and CI. The dashboard already type-checks with TypeScript 7. |
| Everything that crosses a boundary: manifests, job files, worker requests and replies, events | One schema per message | TypeScript types and the workers' Python types are generated from the same schema, and every message is validated when it is read. A worker and the runner cannot disagree about a field without a failing check. |
| Model workers and Blender scripts | Python, fully annotated | A strict type checker in CI, with Blender's API stubs for the `bpy` scripts. Untyped Python does not merge. |
| Character model code written by agents | Python on a typed parts library | Same checker; a model file that does not type-check is rejected before Blender runs it. |
| Godot import and preview scripts | GDScript with static types | Untyped declarations treated as errors in the project settings. |
| Heavy numeric work: simplification, unwrapping, manifold checks, inference | C++ libraries, compiled | Called as WebAssembly or native code; none of it is rewritten in a scripting language. |

### Where Go would still earn a place

One component is a candidate for a compiled binary: the small agent that runs on a rented instance to fetch jobs, sample the GPU every second and move files. As a static Go binary it needs no Node runtime in the GPU images. The design keeps it in TypeScript to hold one language and one toolchain, and the job contract means it can be rewritten in Go later without touching anything else. Whether to write it in Go from the start is [still open with the owner](decisions.md#still-open-with-the-owner).

## The Python boundary

### Where Python cannot reasonably go

| Place | Why it stays | How it is contained |
| --- | --- | --- |
| Model inference: FLUX.2 klein, image-to-3D, texture, optional rigging and motion models | The models are published as PyTorch code. klein has no official ONNX export, and its 8 GB setup depends on bitsandbytes quantisation. | One container per model with a pinned image digest. Each exposes the same small HTTP job endpoint. |
| Blender | Python is Blender's only scripting interface. | `blender -b -P worker.py -- job.json` as a subprocess with no network. Thin, versioned scripts per operation. |
| Character model code | A code-authored character is Blender Python by definition. The 52 character generators already are. | It is content, stored and reviewed like an image, executed only by the Blender worker. |

Leaving Python: the CLI, manifest and store code, the stage runner, profiles, provenance, the silhouette check, the mask and palette scripts in `_pipeline/`, cutout (BiRefNet has official ONNX files), mesh metrics (trimesh, pymeshlab) and the Gradio UI.

### Three ways to draw the boundary

| Option | Gains | Costs |
| --- | --- | --- |
| **A. One job contract, a thin wrapper per model** (recommended) | Keeps the speed-optimised klein code (292 images per hour on 8 GB; optimised for throughput, not trained). Each model is isolated with its own dependencies. A worker can be swapped without touching the pipeline. | About a hundred lines of Python per model remain in the repo under `workers/`. |
| B. ComfyUI as the only inference server | No Python of ours at all for inference: workflows are JSON. TRELLIS.2 and Pixal3D are native nodes; model loading and low-VRAM handling are built in. | The klein batching optimisations would have to be redone as nodes. Custom nodes are a supply-chain and version-drift risk. ComfyUI 0.49.0 is GPL-3, fine as a separate process. |
| C. ONNX or TensorRT called from Node | No Python process at run time. | Only BiRefNet has usable exports today. Exporting the 3D models is a research project per model. |

A is the recommendation because the contract makes B a per-model choice: a ComfyUI container can sit behind the same endpoint where a native node exists, and C is used where it already works (cutout).

### Training fits the same contract

Nothing is trained today. Option A leaves room for it: a training run is one more job, with a dataset named by hash going in and a weights file with provenance coming out, which later image jobs pin like any other model revision. The natural first use is a style adapter (LoRA) for FLUX.2 klein 4B, whose Apache-2.0 licence allows it, trained only on concepts the owner approved, so new concepts land closer to the approved look and need fewer redraws.

Two limits. With 3 concepts approved so far the dataset is too thin, so this waits on concept review. And the memory a klein training run needs was not checked, so assume a rented GPU. It is listed as optional [unit 17](plan.md#the-17-units).

### The acceptance check for the boundary

No `.py` file outside `workers/`, every one of those files passes the strict type check, and no worker opens the store.
