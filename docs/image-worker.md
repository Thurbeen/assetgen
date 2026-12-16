# Image worker

Unit 4 of the [plan](plan.md#the-17-units). The FLUX.2 klein code of the concept and views stages now runs in `workers/klein/`, a worker behind the [runner](runner.md)'s job contract. Everything that is not inference is TypeScript in `core/`: prompts, view sets, quality tiers, the facing check with its redraw loop, and the mask, badge and palette steps. What belongs to one project (its style, side prompts, view sets, palette and mask settings) is read from files outside the repository.

The Python stages in `src/assetgen` are unchanged. Nothing here writes to a store in use, and the cut-over is a later step.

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
./generate-contract.sh      # rewrite assetgen_klein/contract/ from core/schemas/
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
| `GET /variants` | the tool name and version, the model revision, and each variant's `min_vram_mib` |
| `GET /gpu` | `{"pids": […]}`: the worker's own processes while it draws nothing, and none while a batch waits or is drawn. The runner does not count the processes of a batch's HTTP workers as another user of the card. |
| `GET /status` | the batches drawn so far, each with its job keys and how often it loaded the encoder and the denoiser |

**One batch, one model load.** For a batch the worker validates every job, encodes all prompts with the text encoder loaded alone, frees the encoder, loads the denoiser once, draws the jobs in order and frees the denoiser. A job that is refused or fails gets a `failed` result and the others go on. Prompt embeddings are kept on the CPU between batches (the last 128), so a redraw of a prompt already encoded loads no encoder.

**Variants.** The worker declares them and the core registers the same values; a test compares the two.

| Variant | Minimum VRAM | Settings | Source of the figure |
| --- | --- | --- | --- |
| `default` | 7500 MiB | int8 text encoder, nf4 transformer, float16, tiled VAE | runs on an 8 GB card; the highest peak recorded on it is 6.4 GiB allocated |
| `full` | 13312 MiB | no quantisation, bfloat16 | the model card of the pinned revision: "fits in ~13GB VRAM". Not run here. |

The model is `black-forest-labs/FLUX.2-klein-4B` at revision `e7b7dc27f91deacad38e78976d1f2b499d76a294`, the one `src/assetgen/stages/concept.py` pins. The `inference` group pins the versions of torch, diffusers, transformers, bitsandbytes and accelerate that the repository's `uv.lock` holds, so the worker draws with the libraries the Python stage draws with.

**Params.** `core/schemas/klein-params.schema.json` is the schema of a job's params, written from `core/src/workers/klein/schema.ts`. The worker validates against it.

```json
{
  "variant": "default", "tier": "draft", "seed": 8, "width": 768, "height": 1024, "steps": 4,
  "draws": [{ "output": "concept_left.png", "prompt": "…", "references": ["concept/concept.png"] }]
}
```

A draw with no reference is text to image. A reference is the name of one of the job's inputs; the worker checks its sha256 before drawing.

**Result.** `outputs` with the sha256 of each PNG, `model_revision` (`<repo>@<revision>`), `tool_versions`, and `metrics`: `variant`, `draws`, `jobs_in_batch`, `model_load_seconds`, `draw_seconds`, `seconds`, `peak_vram_mib`. `gpu_samples` holds one sample per `--sample-seconds` with the utilisation and memory `nvidia-smi` reports and the phase (`load`, `compute`, `io`); each second of a batch belongs to exactly one job, so the samples of a batch add up to its duration. The runner validates the samples and does not keep them yet; the worker keeps the last 1024 results.

**Types.** `assetgen_klein/contract/` is generated from `job`, `job-result` and `klein-params` schema files by `generate-contract.sh`, and CI fails when the committed files differ. Every message is validated with `jsonschema` against the same files. The Python is fully annotated and passes `mypy --strict`; torch, diffusers and transformers are opaque to the checker, in CI and locally alike.

## Stages

`kleinBatch` in `core/src/workers/klein/index.ts` builds a batch from a [profile](#the-profile) and a list of assets (`id`, `kind`, `prompt`, `seed`, and optionally `style`, `editStyle`, `width`, `height`, `sides`).

| Stage | Worker | Needs | Gate | What it does |
| --- | --- | --- | --- | --- |
| `concept` | `klein` (HTTP, up to 16 jobs sent together) | | owner | draws `concept.png` from `<prompt>. <style>` with the asset's seed, always as a draft |
| `concept-final` | `klein` | `concept` | owner | final tier only: redraws the approved draft with the same prompt and seed |
| `views-draw` | `klein` | the front | checks | draws `concept_<side>.png` for the view set of the asset's kind, with the seed after the concept's |
| `views` | `views` (in the runner's process) | the front, `views-draw` | owner | keeps the drawn views, checks left against right, asks for redraws |

Placement is `local` by default. `rented` needs a `rental` block on the worker, which the klein worker does not have yet, so a rented klein stage is refused when the batch is queued. See [Rented GPUs](rental.md).

**Tiers.**

| Tier | Variant | Steps | Size |
| --- | --- | --- | --- |
| `draft` | `default` | the profile's | the profile's `width` and `height`, or `square_side` for its `square_kinds` |
| `final` | `full` | twice the profile's | 1.5 times the draft's |

A final batch adds `concept-final`, and its views are drawn from that stage's output. On a card no variant fits, the job fails before the worker is asked: `the worker klein variant full needs 13312 MiB of VRAM, the local card has 8192`.

## The profile

A profile is a JSON file with what one project wants from the klein stages. It is kept outside the repository and read by path with `readKleinProfile`; `core/src/workers/klein/profile.ts` holds its schema. A made-up one:

```json
{
  "width": 768, "height": 1024, "square_side": 1024, "square_kinds": ["crate"],
  "steps": 4,
  "style": "A painted game model on a plain background.",
  "edit_style": "Redraw this subject as a painted game model.",
  "consistency": "Same subject, same design.",
  "sides": {
    "back": "Show this subject from behind.",
    "left": "Show its left side, facing the left edge of the image.",
    "right": "Show its right side, facing the right edge of the image.",
    "top": "Show it from above."
  },
  "views_of_kind": { "hero": ["back", "left", "right"], "crate": ["back", "left", "right", "top"] },
  "front_phrases": ["facing the viewer", "seen from the front"],
  "facing_redraws": 2
}
```

- `views_of_kind` is the view set of each asset kind. A kind it does not name has no views, and `kleinBatch` asks for a batch of its own with stages `concept`.
- `viewsPrompt` drops the `front_phrases` from a prompt before the other sides are drawn. A side's prompt is `<side prompt> <consistency> <prompt>`.
- A concept's prompt is `<prompt>. <style>`; a redrawn one is `<edit_style> <prompt>`.

## The facing check

`core/src/workers/klein/facing.ts` is the check of the Python views stage: each view is made grey, resized to 96×128 with Pillow's bicubic filter, and thresholded 24 levels from the median of its border. Left and right face opposite ways when the left silhouette is closer to the mirrored right one than to the right one as drawn. A test compares the silhouette with the one Pillow and NumPy give for the same picture.

The `views` stage runs it on the pair named in `opposite`. While the two face the same way and fewer than the profile's `facing_redraws` redraws were made, it asks the klein worker for the right view again with the seed one higher, in the same job folder. Its result carries `right_redraws`, `sides_face_opposite` and one check.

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
| Where a project's settings live | In a profile file and in stage params, outside the repository. | The repository is public and serves any project; tests and docs use made-up examples. |
| What a failed check does | A finding, and the stage stays `produced`. | The [stage contract](architecture.md#the-stage-contract): a failed check opens a finding and stops the asset at this stage. Marking it `failed` would draw it again on every run. |
| How the worker's own GPU memory is told from another user's | The worker answers its process ids on `GET /gpu`. | After a batch its process still holds a CUDA context, which the probe would otherwise count as another user and hold the next batch. |
| What the final tier is | Variant `full`, twice the steps, 1.5 times the size. | The design asks for full precision, more steps and a higher resolution and names no number. Nothing measured them: no card here fits the variant. |
| `min_vram_mib` of `default` | 7500. | The smallest card it ran on has 8192 MiB, and its measured peak leaves room under 7500. |
| Models other than klein 4B | Not in the worker. | The design names klein 4B. `z-image-turbo` stays in the Python stage until unit 16 removes it. |
| The stand-in model | Shipped in the worker, chosen with `--model stand-in`. | The end-to-end tests then run the real server, validation and batch code without a GPU. |

## Not built in this unit

- The cut-over of a running generation, and anything that writes to a store in use.
- Views guided by a shape picture, and a concept redrawn from a source picture: both need a file from outside the store as a job input, which a batch cannot name yet.
- The left view mirrored into the right one, a badge scale derived by hand, and a hexagon guide picture.
- A command that reads a profile and an asset list and queues the batch: `kleinBatch` and `readKleinProfile` are functions for now.
- A container image for the worker. `image` is `null` in the batches `kleinBatch` builds until one exists.
- The worker's process ids on `GET /gpu` are those of its own namespace: inside a container they are not the ones `nvidia-smi` shows on the host.
- Rules texts turned into descriptions of what to draw: their grammar belongs to one project.
- The utilisation record made from `gpu_samples`.
- A redraw is a batch of its own for the worker, so each one loads the denoiser again.
- The automatic palette-distance and text-in-image checks of the concept stage.
