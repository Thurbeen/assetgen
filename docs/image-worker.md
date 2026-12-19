# Image worker

Unit 4 of the [plan](plan.md#the-17-units). The FLUX.2 klein code of the concept and views stages now runs in `workers/klein/`, a worker behind the [runner](runner.md)'s job contract. Everything that is not inference is TypeScript in `core/`: prompts, view sets, quality tiers, the facing check with its redraw loop, and the mask, badge and palette steps. What belongs to one project (its style, side prompts, view sets, palette and mask settings) is read from files outside the repository.

The Python stages in `src/assetsmith` are unchanged. Nothing here writes to a store in use, and the cut-over is a later step.

```text
core (TypeScript)                              workers/klein (Python)
  kleinBatch ─► concept ──────────┐
                concept-final ────┤  POST /batches   one batch: encode every prompt,
                views-draw ───────┘ ───────────────► free the encoder, load the
                views (in-process)                   denoiser, draw, free it
                  left and right face  ── redraw ──►
                  the same way?          POST /batches
                  a finding after N
```

## Run it

```sh
cd workers/klein
uv sync --locked --group inference      # torch, diffusers, transformers, bitsandbytes, accelerate
uv run python worker.py --jobs-dir ~/assets/_pipeline/jobs    # listens on 127.0.0.1:8188
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--jobs-dir` | required | where the runner's job folders are, by job key |
| `--host`, `--port` | `127.0.0.1`, `8188` | `--port 0` takes a free port; the worker prints `listening on http://…` |
| `--model` | `flux2-klein-4b` | `stand-in` draws flat test pictures with Pillow and needs no GPU and no `inference` group |
| `--schemas` | `core/schemas` | the JSON Schema files messages are validated with |
| `--sample-seconds` | `1` | the time between two GPU samples |

The worker sets `HF_HUB_OFFLINE=1` unless the variable is already set, so the model must be in the Hugging Face cache.

```sh
cd workers/klein
uv sync --locked            # no torch: enough for the checks and the stand-in model
uv run ruff check && uv run ruff format --check && uv run mypy
./generate-contract.sh      # rewrite assetsmith_klein/contract/ from core/schemas/
cd ../../core
npm run test:klein          # the runner against the worker with the stand-in model
```

## The worker

It holds no pipeline logic and never opens the store. A job names its input files and the images to draw; the worker writes PNG files into the job's `output_dir` and answers a result.

| Request | Answer |
| --- | --- |
| `POST /batches` with `{"jobs": [job, …]}` | 202 and the job keys; 400 when a job breaks `job.schema.json`. When a job key is posted again, the earlier job is still drawn and only its result is dropped. |
| `POST /jobs` with one job | the same, for a batch of one |
| `GET /jobs/<job key>` | 404 unknown, 202 while it waits or is drawn, 200 with the result |
| `PUT /jobs/<job key>/inputs/<name>` | Keeps the body as the job's input `<name>`, at `inputs/<name>` in the job's folder, and answers 200 with its `sha256` and `bytes`; 400 for a job key that is not one or a name that leaves the job's folder. On a [rented instance](rental.md) the runner sends each input this way before it posts the job. |
| `GET /jobs/<job key>/outputs/<path>` | 200 with the bytes of an output the job's ok result names; 404 for anything else. A runner that cannot see the worker's job folder, on a [rented instance](rental.md), fetches the outputs this way. |
| `GET /variants` | the tool name and version, the model revision, and each variant's `min_vram_mib` |
| `GET /gpu` | `{"pids": […]}`: the worker's own processes while it draws nothing, and none while a batch waits or is drawn. The runner does not count the processes of a batch's HTTP workers as another user of the card. |
| `GET /status` | the batches drawn so far, each with its job keys and how often it loaded the encoder and the denoiser |

**One batch, one model load.** For a batch the worker validates every job, encodes all prompts with the text encoder loaded alone, frees the encoder, loads the denoiser once, draws the jobs in order and frees the denoiser. A job that is refused or fails gets a `failed` result and the others go on. Prompt embeddings are kept on the CPU between batches (the last 128), so a redraw of a prompt already encoded loads no encoder.

**Variants.** The worker declares them and the core registers the same values; a test compares the two.

| Variant | Minimum VRAM | Settings | Source of the figure |
| --- | --- | --- | --- |
| `default` | 7500 MiB | int8 text encoder, nf4 transformer, float16, tiled VAE | runs on an 8 GB card; the highest peak recorded on it is 6.4 GiB allocated, with the distilled klein 4B at 4 steps: base 4B is not measured yet |
| `full` | 13312 MiB | no quantisation, bfloat16 | the model card of the pinned revision: "fits in ~13GB VRAM". Not run here. |

A job's `params.model` picks one of two pinned models, both Apache-2.0:

| `model` | Repository and revision | Guidance | Used by |
| --- | --- | --- | --- |
| `klein-4b` | `black-forest-labs/FLUX.2-klein-4B` at `e7b7dc27f91deacad38e78976d1f2b499d76a294` | 1.0: distilled, made for 4 steps; the steps come from the draft tier | home previews, nf4 with the `default` variant |
| `klein-base-4b` | `black-forest-labs/FLUX.2-klein-base-4B` at `a3b4f4849157f664bdbc776fd7453c2783562f4d` | 4.0 against an empty prompt | the rented HQ redraw of batch A with `full`, any job that names no model, and the [turn adapter](turn-adapter.md)'s training |

The project config's `workflow.models` sets the model of the `previews` and `batch-a` lanes; those are the defaults. The model is in the params, so it is in the job key, and the result's `model_revision` names the repository and revision that drew. The worker caches prompt embeddings per model and reloads the transformer when a job asks for the other model. Both are 4B models of the same architecture, so an adapter trained on base 4B loads on either with `use_adapter`. The `inference` group pins the versions of torch, diffusers, transformers, bitsandbytes and accelerate that the repository's `uv.lock` holds, so the worker draws with the libraries the Python stage draws with.

**Params.** `core/schemas/klein-params.schema.json` is the schema of a job's params, written from `core/src/workers/klein/schema.ts`. The worker validates against it.

```json
{
  "variant": "default", "tier": "draft", "seed": 8, "width": 768, "height": 1024, "steps": 28,
  "draws": [{ "output": "concept_left.png", "prompt": "…", "references": ["concept/concept.png"] }]
}
```

A draw with no reference is text to image. A reference is the name of one of the job's inputs; the worker checks its sha256 before drawing.

**Result.** `outputs` with the sha256 of each PNG, `model_revision` (`<repo>@<revision>`), `tool_versions`, and `metrics`: `variant`, `draws`, `jobs_in_batch`, `model_load_seconds`, `draw_seconds`, `seconds`, `peak_vram_mib`. `gpu_samples` holds one sample per `--sample-seconds` with the utilisation and memory `nvidia-smi` reports and the phase (`load`, `compute`, `io`); each second of a batch belongs to exactly one job, so the samples of a batch add up to its duration. The runner validates the samples and does not keep them yet; the worker keeps the last 1024 results.

**Types.** `assetsmith_klein/contract/` is generated from `job`, `job-result` and `klein-params` schema files by `generate-contract.sh`, and CI fails when the committed files differ. Every message is validated with `jsonschema` against the same files. The Python is fully annotated and passes `mypy --strict`; torch, diffusers and transformers are opaque to the checker, in CI and locally alike.

## Stages

`kleinBatch` in `core/src/workers/klein/index.ts` builds a batch from a [project config](#the-project-config) and a list of assets (`id`, `kind`, `prompt`, `seed`, and optionally `style`, `editStyle`, `width`, `height`).

| Stage | Worker | Needs | Gate | What it does |
| --- | --- | --- | --- | --- |
| `concept` | `klein` (HTTP, up to 16 jobs sent together) | | owner | draws `concept.png` from `<prompt>. <style>` with the asset's seed, always as a draft |
| `concept-final` | `klein` | `concept` | owner | final tier only: redraws the approved draft with the same prompt and seed |
| `views-draw` | `klein` | the front | checks | draws `concept_<side>.png` for the view set of the asset's kind, with the seed after the concept's |
| `views` | `views` (in the runner's process) | the front, `views-draw` | owner | keeps the drawn views, checks left against right, asks for redraws |

Placement is `local` by default. `rented` needs a `rental` block on the worker: `kleinWorker({ rental })` adds one, and `batchA` below uses it. See [Rented GPUs](rental.md).

### Designs and gate 1

`previewBatch` in `core/src/workers/klein/designs.ts` builds a batch with one stage, `preview` (owner gate). It draws the project's `designs` per asset (3 by default) as `design-<n>.png`, design n with seed `seed + n - 1`. It runs at the draft tier, on the `default` variant (nf4), with the project's `canvas.steps`. Each asset keeps its `brief` in the batch, so batch A starts from the same prompt, seed and canvas.

`pickDesign` in `core/src/gate-1.ts` is gate 1. It takes the asset, the round, the design number and, optionally, a batch A template (`name`, `project`, `rental`, and optionally `image` and `cutout`), and:

- refuses a design the preview did not draw, and, when batch A is queued, a batch A that cannot be built, such as for a kind with no views; nothing is recorded then;
- records the approval of the preview with the comment `picked design <n>`, then queues batch A, named `<template name>-<asset>`, from the brief of the preview batch of that round (or, for a redo round such as `r1-2`, of its base round `r1`), with the picked design pinned by its sha256 as the `concept` input and `approved` naming the preview's round;
- with no template, or with `rentals.enabled` not true or no `rentals.ceiling` in the store's settings, records the pick and queues nothing: batch A waits for a rental, and the workflow shows the asset in the batch A lane with the status `waits-on-rental`. Pick again once both are there to queue it. Such a pick is refused while a batch A of an earlier pick of the same round is in the queue and not done, so the queue never holds an older design;
- replaces a queued batch A of the same name when another design is picked, unless a runner is working on the store.

A plain approval of a preview with more than one design is refused: gate 1 is passed by a pick only. A redo of the preview draws new designs and queues nothing. Changing any design file voids the approval, gate 1 waits again, and batch A waits until a new pick.

### Batch A

`batchA` in the same file builds rented batch A of the [workflow](steps.md#workflow) from the project config, the rental block and, per asset, the preview its owner picked at gate 1, pinned by path and sha256. The two klein stages are placed on the rental, so one instance draws every asset's stages back to back and is deleted when they are done, before the cutout runs at home and before anyone reviews them.

| Stage | Needs | Gate | What it does |
| --- | --- | --- | --- |
| `concept` | | checks | redraws the pinned preview at the final tier, once per seed: `seed-1.png` with the asset's seed, `seed-2.png` with the next one |
| `views` | `concept` | checks | draws each of the kind's views from each seed: `seed-1-back.png`, `seed-2-back.png` and so on, with the seed after the last HQ seed |
| `cutout` | `concept`, `views` | owner | placed at home: cuts out every HQ concept and view with the [cutout](cutout.md) stage, whose params `batchA` takes as `cutout`. Its owner gate is gate 2. |

- The preview is an input of the `concept` job, named `<stage>/<file>` after the stage folder it was drawn in (`preview/design-2.png` for `preview/r1/design-2.png`), and every draw redraws from it: the HQ concepts are edits of the picked design, not new text-to-image draws.
- A draw can name its own `seed`; without one it takes the job's. That is how one job draws both seeds with one model load.
- The facing check of the `views` stage is not part of batch A: its redraw loop asks a local worker. Gate 2 shows every view to the owner instead.

**Tiers.**

| Tier | Variant | Steps | Size |
| --- | --- | --- | --- |
| `draft` | `default` | the project's `canvas.steps` | the project's `canvas.width` and `canvas.height`, or `canvas.square_side` for a `square` kind |
| `final` | `full` | twice the draft's | 1.5 times the draft's |

A final batch adds `concept-final`, and its views are drawn from that stage's output. On a card no variant fits, the job fails before the worker is asked: `the worker klein variant full needs 13312 MiB of VRAM, the local card has 8192`.

## The project config

The klein stages read one project config: its kinds, the views of each, the pose of animated kinds, the style and the canvas sizes. [Project config](project-config.md) holds its schema, the view and pose rules, and how to add a project. `kleinBatch` takes it as `profile`.

- A kind's `views` are drawn after the front; an asset named in `assets` gets its own views instead. `kleinBatch` refuses an asset with no views in a batch with views, and asks for a batch of its own with stages `concept`.
- A concept's prompt is `<prompt>. <front rule> <pose rule> <framing> <style.concept>`; a redrawn one is `<style.edit> <prompt>. <front rule> <pose rule> <framing>`.
- A view's prompt is `<view rule> <pose rule> <consistency rule> <consistency> <framing> <prompt>`, with the `front_phrases` dropped from the prompt.

## The facing check

`core/src/workers/klein/facing.ts` is the check of the Python views stage: each view is made grey, resized to 96×128 with Pillow's bicubic filter, and thresholded 24 levels from the median of its border. Left and right face opposite ways when the left silhouette is closer to the mirrored right one than to the right one as drawn. A test compares the silhouette with the one Pillow and NumPy give for the same picture.

The `views` stage runs it on the pair named in `opposite`. While the two face the same way and fewer than the project's `facing_redraws` redraws were made, it asks the klein worker for the right view again with the seed one higher, in the same job folder. Its result carries `right_redraws`, `sides_face_opposite` and one check.

When the check does not pass after the last redraw, the runner opens a finding in `_pipeline/findings.json` and the stage stays `produced` ([how the runner treats checks](runner.md#stage-states)). The views are kept, later stages wait, and the next `run` draws nothing again.

## Mask, badge and palette steps

The image steps are in-process stages; each takes the input named `concept.png` and writes `concept.png`, with `changed` and the reason in its metrics. A step that does not apply passes the file through byte for byte. Every colour and size is a stage param, so a project's settings stay in its own batch.

| Stage or function | Params | What it does |
| --- | --- | --- |
| `hex-mask` | `radius_share`, `background` | keeps a square picture inside a pointy hexagon of that share of its side and paints the rest the background colour |
| `badge-mask` | `background` | for a round badge drawn on another background: finds the badge's circle and moves it onto the set background |
| `badge-scale` | `background`, `radius_share`, `small_radius_share`, `rim` | fits a circle to the rim of the set colour and, when the rim is smaller than `small_radius_share`, scales the badge to `radius_share` |
| `recolour`, `accentOf` in `core/src/stages/palette.ts` | a `Palette` | the accent colour an asset's id picks, written into its description, and the style of its kind |

`rim` is an object such as `{ "red_over_blue": 40, "darkest": 60, "lightest": 200 }`: a pixel is on the rim when its red exceeds its blue by more than the first and its mean lies between the other two. A `Palette` holds `accents`, the `replaced` phrases, the `accent_sentence`, and a style per kind; its schema is exported next to the functions. No stage calls them yet.

The masks differ from the ones Pillow draws for the same shape only in the shade of their antialiased edge pixels, because the polygon and ellipse are filled by a rule close to Pillow's and not Pillow's own code. A test holds the hexagon mask of a 16 pixel picture within 32 of 255 levels of Pillow's on those pixels.

Pictures are read and written with fast-png. Resizing uses a resampler that gives Pillow's pixels for its bilinear and bicubic filters; `core/src/stages/cutout/resample.ts` and its test are shared with the [cutout](cutout.md) stage.

## Rulings

| Question | Ruling | Why |
| --- | --- | --- |
| Where the redraw loop runs | In a stage of its own, `views`, after `views-draw`. | The decision to redraw depends on the drawn pictures, so it cannot be a param of the drawing job. As a stage it has a job key, inputs by sha256 and a round like any other. |
| Where a project's settings live | In its project config, outside the repository; only examples live in it. | The repository is public and serves any project; tests and docs use made-up examples. |
| What a failed check does | A finding, and the stage stays `produced`. | The [stage contract](architecture.md#the-stage-contract): a failed check opens a finding and stops the asset at this stage. Marking it `failed` would draw it again on every run. |
| How the worker's own GPU memory is told from another user's | The worker answers its process ids on `GET /gpu`. | After a batch its process still holds a CUDA context, which the probe would otherwise count as another user and hold the next batch. |
| What the final tier is | Variant `full`, twice the steps, 1.5 times the size. | The design asks for full precision, more steps and a higher resolution and names no number. Nothing measured them: no card here fits the variant. |
| `min_vram_mib` of `default` | 7500. | The smallest card it ran on has 8192 MiB, and its measured peak leaves room under 7500. |
| Models other than klein 4B | Not in the worker. | The design names klein 4B. `z-image-turbo` stays in the Python stage until unit 16 removes it. |
| The stand-in model | Shipped in the worker, chosen with `--model stand-in`. | The end-to-end tests then run the real server, validation and batch code without a GPU. |

## Not built in this unit

- The cut-over of a running generation, and anything that writes to a store in use.
- Views guided by a shape picture, and a concept redrawn from a picture from outside the store. A batch can now pin a file of the asset's own folder as an input; a file from outside the store still has no way in.
- The left view mirrored into the right one, a badge scale derived by hand, and a hexagon guide picture.
- A command that reads a project config and an asset list and queues the batch: `kleinBatch` and `readProject` are functions for now.
- A container image for the worker. `image` is `null` in the batches `kleinBatch` builds until one exists.
- The worker's process ids on `GET /gpu` are those of its own namespace: inside a container they are not the ones `nvidia-smi` shows on the host.
- Rules texts turned into descriptions of what to draw: their grammar belongs to one project.
- The utilisation record made from `gpu_samples`.
- A redraw is a batch of its own for the worker, so each one loads the denoiser again.
- The automatic palette-distance and text-in-image checks of the concept stage.
