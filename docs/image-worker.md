# Image worker

The concept and views stages draw with FLUX.2 klein in `workers/klein/`, a worker behind the [runner](runner.md)'s job contract. Everything that is not inference is TypeScript in `core/src/workers/klein/`: prompts, view sets, quality tiers, the facing check and its redraw loop. What belongs to one project is read from its [project config](project-config.md), outside the repository.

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
uv sync --locked --group inference
uv run python worker.py --jobs-dir ~/assets/_pipeline/jobs    # listens on 127.0.0.1:8188
```

`--model stand-in` draws flat test pictures with Pillow and needs no GPU and no `inference` group; `uv run python worker.py --help` lists the other options. The worker sets `HF_HUB_OFFLINE=1` unless the variable is already set, so the model must already be in the Hugging Face cache.

The HTTP routes are in `thurcast_klein/server.py`. `thurcast_klein/contract/` is generated from `core/schemas/` by `./generate-contract.sh`, and CI fails when the committed files differ. `npm run test:klein` in `core/` runs the runner against the stand-in worker.

## Models and VRAM

A batch loads each model once: the text encoder encodes every prompt alone and leaves the card, then the denoiser draws every job. This is how klein fits an 8 GB card.

| Variant | Minimum VRAM | Settings |
| --- | --- | --- |
| `default` | 7500 MiB | int8 text encoder, nf4 transformer, float16, tiled VAE. Runs on an 8 GB card. |
| `full` | 13312 MiB | no quantisation, bfloat16. The figure is the model card's; no card here fits it. |
| `large` | 45000 MiB | FLUX 3 Image Klein, bfloat16, for [final images](final-images.md) on a rented GPU. Its server runs with `--model flux-3-image-klein` and serves no other model. |
| `large-as-written` | 30000 MiB | `large` without the prompt rewriter. Measured at 24 GB for one image of 1152×1120; `final queue` asks for 45000 MiB above that size. |

On a card no variant fits, the job fails before the worker is asked.

A job of the worker's default server picks one of two pinned models with `params.model`, both Apache-2.0: `klein-4b` (distilled, 4 steps, guidance 1.0; home previews) and `klein-base-4b` (guidance 4.0; rented batch A, any job that names no model, and the [turn adapter](turn-adapter.md)). The repositories and revisions are in `thurcast_klein/flux.py`. The project config's `workflow.models` changes the model of the `previews`, `batch-a` and `final` stages. Both are 4B models of the same architecture, so an adapter trained on base 4B loads on either.

The params schema is `core/schemas/klein-params.schema.json`.

## Stages

| Stage | Gate | What it does |
| --- | --- | --- |
| `concept` | owner | draws `concept.png` from the asset's prompt and the project style, always as a draft |
| `concept-final` | owner | final tier only: redraws the approved draft with the same prompt and seed |
| `views-draw` | checks | draws `concept_<side>.png` for the view set of the asset's kind |
| `views` | owner | runs in the runner's process: keeps the drawn views, checks left against right, asks for redraws |

| Tier | Variant | Steps | Size |
| --- | --- | --- | --- |
| `draft` | `default` | the project's `canvas.steps` | `canvas.width` × `canvas.height`, or `canvas.square_side` for a `square` kind |
| `final` | `full` | twice the draft's | 1.5 times the draft's |

### Designs and gate 1

`previewBatch` (`core/src/workers/klein/designs.ts`) draws the project's `designs` per asset (3 by default) as `design-<n>.png` at the draft tier. Its `designs` option asks one run for 1 to 4 designs in place of the project's number. Gate 1 is passed only by picking one design; a plain approval of a preview with more than one design is refused. A design can be picked from any round of the asset, a round sent back for a redo included.

A pick records the approval and queues batch A from the picked design, pinned by its sha256. It queues nothing, and the asset shows `waits-on-rental`, while the dashboard has no batch A template or the store's settings lack `rentals.enabled: true` and a `rentals.ceiling`: pick again once both are there. Changing any design file voids the approval.

Picking again keeps the earlier pick: every pick is a review entry, and `picksOf` (`core/src/designs.ts`) lists them newest first, each with the later stages whose records take the picked design as an input. Restoring an earlier pick is picking it again. While the current pick has started a later stage, another pick is refused unless it is sent with `replace`; the stages it started and their outputs stay, and the runner draws the new pick in a free round. A pick replaces the asset's newest batch A only while that batch A has started nothing, and never while a runner is working on the store; otherwise that batch A is kept, stopped when it would still draw (`thurcast resume --batch <name>` starts it again), and the new one takes the next name no queued batch has, `<name>-<asset>-2` and up. A batch A written by hand that holds several assets is never replaced or stopped by a pick.

### Batch A

`batchA` places the klein stages on a [rented GPU](rental.md), so one instance draws every asset back to back and is deleted before the cutout runs at home. `concept` redraws the picked preview at the final tier with two seeds (`seed-1.png`, `seed-2.png`), `views` draws each view from each seed, and the home [cutout](cutout.md) stage's owner gate is gate 2. The facing check does not run in batch A: gate 2 shows every view to the owner instead.

## The facing check

`core/src/workers/klein/facing.ts` tells whether the left and right views face opposite ways by comparing their silhouettes. While they face the same way and fewer than the project's `facing_redraws` redraws were made, the `views` stage redraws the right view with the seed one higher. When the check still fails after the last redraw, the runner opens a finding and the stage stays `produced` ([stage states](runner.md#stage-states)): the views are kept and later stages wait.

## Mask, badge and palette steps

`hex-mask`, `badge-mask` and `badge-scale` are in-process stages in `core/src/stages/masks/`; each rewrites `concept.png` or passes it through unchanged. Every colour and size is a stage param, so a project's settings stay in its own batch. `recolour` and `accentOf` in `core/src/stages/palette.ts` are not called by any stage.
