# Steps

`core/src/steps.ts` turns a runner store into the steps of every run. The dashboard's Runs page, `/p/<project>/runs`, shows them. Nothing in the dashboard names a stage. Concept images, review-agent checks, owner approval, image-to-3D, mesh checks, cleanup, cutout, textures, LODs and training are all stages of a batch, so a stage gives steps as soon as a batch names it.

```text
queue entry (batch, its stages)   manifest records    reviews.json, findings.json   events.jsonl, logs/, jobs/<key>/progress.json
            │                            │                        │                               │
            └──────────────┬─────────────┴────────────────────────┴───────────────────────────────┘
                           ▼
              stepsReport(store)  ──►  per asset, per run (batch):  [stage, its gate] × each stage of the batch
                           │
                           ▼
              GET /p/<project>/api/steps  ──►  Runs page
```

## The contract

`stepsReport(store)` reads the store and writes nothing. A store with no `_pipeline/store.json` is not a runner store. When it holds version 1 manifests or batch manifests, it is a live store and its steps come from the [live adapter](#live-stores) (`live: true`). Otherwise the report says it is not a runner store and lists no asset. Rentals are read either way.

For each asset of each queued batch there is one run, and for each stage of the batch two steps, in the batch's order:

| Step | `id` | `label` by default | Done when |
| --- | --- | --- | --- |
| The stage | `<stage>` | the stage name | the stage's outputs are recorded |
| Its gate | `<stage>.gate` | `checks`, `QA review` or `owner approval`, from the stage's `gate` | the stage reached what its gate needs: `checked`, `qa-passed` or `approved` |

Every step has:

| Field | What it holds |
| --- | --- |
| `state` | `queued`, `running`, `stopped`, `done` or `failed`. `stopped` is a job a person stopped; its `detail` is `stopped: <reason>`. A gate is `failed` when a check did not pass or a redo was asked for, and `done` once a later round answers that redo. |
| `detail` | Why it is in that state: the stage state, the reason it waits (`concept is checked, its gate needs approved`, or for a gate `waits for the owner's approval`), `ready to run`, `approval void: <file> changed`, or for a redo a later round answered `redo answered by <round>` on the stage and `redo requested: <comment>; answered by <round>` on its gate. |
| `round`, `job_key`, `worker` | Where the outputs are and which job made them. |
| `started_at`, `ended_at` | From the runner's events: the last `running` event of the job, and the event that ended it. A gate that is done or failed has as `ended_at` its last decision, or its `checked` event; a gate that waits has none. |
| `inputs`, `outputs` | Files with `name`, `path` in the store, `sha256` and `media` (`image`, `model` or `other`, by extension). The dashboard adds a `url` that serves the file. |
| `metrics`, `checks` | As the stage record holds them. |
| `findings`, `decisions` | The findings and review entries about this stage of this round. |
| `error`, `log` | Why the job failed, and the last 16 KiB of its log. |
| `placement`, `rental` | `local`, `rented` or `auto`, and the rented instance the batch made for this stage. |
| `progress` | While the job runs, what its worker reports (below). |
| `ahead` | On a stage ready to run: how many jobs the runner starts before it. It is the runner's own order (`runOrder`, built on `nextJob`: redo first, then assets under way, then new ones, with the jobs `jobsToSendWith` sends together sharing one place) over the jobs ready now, each at the priority it has now. The runner plans again after every job, so two things can still go first: a job that a finishing stage unlocks later, and the other ready jobs of a new asset once its first job is produced, which then count as under way. Jobs left running, stopped or failed are not counted: a working runner does not start them again, though the next run retries a failed one. Rented jobs count where the runner would put them with no rental session live; a live session, which starts its own jobs first, and a deferred rented stage are not reflected. |
| `slots` | On a local stage: how many jobs its worker runs at once (`transport.batch`, else 1). |

## Plug in a new step

1. Add the stage to the batch, with the worker that runs it and its `gate`. Nothing else is needed for the step to show, with its state, times, files, checks and log.
2. To show progress while it runs, have the worker write `progress.json` in its job folder, beside `job.json`, as often as it likes. Write it to a temporary file and rename it, as for `result.json`.

   ```json
   {
     "step": 300, "total": 1000, "unit": "step", "message": "",
     "gpu_memory_mib": 7100,
     "series": { "loss": [[100, 0.9], [200, 0.6], [300, 0.45]] },
     "samples": ["checkpoints/step-300.png"]
   }
   ```

   Every key is optional. `series` holds named curves of `[x, y]` points, and `samples` holds paths inside the job folder to images worth seeing now. The dashboard draws a progress bar, one small chart per series and the samples.
3. To show more once it is done, put it in the result's `metrics`. A scalar shows as text. `series` takes the same shape as above. `verdict` is shown as the verdict. `evaluation` maps each measure to `{ "baseline": …, "candidate": … }` and shows as a table. `dataset.files` lists `{ "path", "sha256", "held_out" }` and shows with the held-out files marked.

A training stage (unit 17) uses all three: progress while it trains, then its dataset, its evaluation against the baseline, its verdict and the adapter as an output, whose `sha256` is the adapter's hash. The dashboard's test runs such a stage on a fake worker, with no GPU.

## Labels and order per project

A project of the dashboard config can rename steps and reorder them. Without this block, the defaults above apply:

```json
{ "id": "meadow", "store": "~/stores/meadow",
  "steps": { "labels": { "train": "Style training" }, "gates": { "owner": "Owner verdict" }, "order": ["concept", "views"] } }
```

`labels` renames a stage, `gates` renames a gate kind, and `order` puts the stages it names first, in its order; the others keep the batch's order after them.

## Workflow

`workflowReport` in `core/src/workflow.ts` reads the same steps and places each asset in a lane. A run's position is its first open step: a failed step first, then a stage done whose owner approval waits, then a running step, then the first queued one. A run with every step done, or a refused one, has no lane. An asset's position is that of a run whose owner approval waits, in any of its batches, else that of its latest run. An approval that waits at a stage no gate lists shows in its lane but counts at no gate. An approval that turns void, because the file it approved changed, opens the gate again, so the asset moves back to it. A waiting gate counts its candidates: the seeds among the stage's images when they are named `seed-<n>`, else its images.

The defaults:

| Lane | Place | Stages |
| --- | --- | --- |
| `previews`, Home previews | home | `preview` |
| `batch-a`, Rented batch A | rented | `concept`, `views` |
| `cutout`, Home cutout | home | `cutout` |
| `batch-b`, Rented batch B | rented | `shape`, `winner`, `texture` |
| `cpu`, CPU: retopo, bake, rig | cpu | `retopo`, `bake`, `rig`, `game` |
| `adapters`, Adapter loop | home | `train`, `evaluate`, `turn-dataset`, `turn-lora` |

| Gate | Stages |
| --- | --- |
| `gate-1`, Gate 1: pick a design | `preview` |
| `gate-2`, Gate 2: concept and views | `concept`, `views`, `cutout` |

A lane is planned until a batch in the queue runs one of its stages. A lane whose stages include those of an [adapter loop](adapters.md)'s round template also lists that loop's rounds. Its rounds are the batch rounds that run its stages; its pods are the rental records whose stages are its own. A project config's `workflow` replaces the lanes or the gates. Its `models` picks the [image model](image-worker.md) of the `previews` and `batch-a` lanes:

```json
{ "workflow": { "lanes": [{ "id": "draw", "label": "Drawing", "place": "home", "stages": ["concept"] }] } }
```

`workflowGraph` in `core/src/workflow-graph.ts` draws the same steps as the [dashboard's graph](dashboard.md): a node for each stage a run uses and for each gate of the spec, and an edge for each `needs` of a step. A stage step carries the `needs` of its stage definition in the batch; a run from a store with no runner has none, and its stages chain in order. A stage of the lanes that no run uses is a planned node after the stage before it in lane order, and a gate none of whose stages ran is a planned node in its place.

## Gate 2

Gate 2 is one approval for the HQ concepts and their views, made on their cutouts. The owner keeps one of the two seeds:

```sh
node core/src/cli.ts gate-2 approve scout r1 batch-b.json --seed 2 --store ~/assets
```

`approveGate2` in `core/src/gate-2.ts` does it:

- An approval that names no seed, or a seed with no cutout, is refused, and nothing is written.
- It records one `approved` review of every cutout output, so changing any of them voids it.
- It queues batch B from the template, a batch without `assets`, named `<template name>-<asset>`. Its asset pins the kept seed's cutouts (`seed-2.cutout.png`, `seed-2-back.cutout.png`, their mattes) as inputs of every stage of the template, and lists the cutout round under `approved`, so batch B waits while the approval is void.
- Approving again, with the other seed or after a redo of the cutout, replaces batch B. The try picked for the texture stays pinned: with the same seed the texture still uses it, and with another seed the shape and the winner run again and the texture waits for the new winner's approval. While a runner works on the store it is refused, because the runner holds the queued batch B in memory and would write it back.
- On the Runs page, the gate 2 card offers one choice per HQ seed of the cutout. Approve stays off until one is picked, and then calls `approveGate2` with the template the dashboard config names in `batch_b`. With no `batch_b`, the Approve button sends a plain stage review, which is refused on a cutout that holds more than one seed: approve with the command above instead.

## Shape tries and the winner

Batch B runs N shape tries per asset from the seed kept at gate 2, and textures one of them. `batchBTemplate` in `core/src/shape-tries.ts` builds its template, a batch without `assets`:

| Stage | Worker | Gate | Does |
| --- | --- | --- | --- |
| `shape` | the shape worker, rented | checks | writes `try-1.glb` to `try-<tries>.glb` from the kept seed's cutouts; `params.tries` is N |
| `winner` | in-process | owner | scores each try against the approved views and waits for the owner |
| `texture` | the texture worker, rented | checks | textures the one try the owner approved |

The `winner` stage (`core/src/stages/winner.ts`) draws each try's silhouette from the front, back, left and right, as the views see it (the asset faces +Z, its left is +X), and the kept seed's cutout of the same side. Both are cropped to their outline and fitted into the same square, 128 px by default (`params.size`), so a match does not depend on framing or scale. `checkSilhouette` gives the overlap of each pair. A try's score is the mean overlap over the views; the highest score is the automatic winner, the lowest try on a tie. It writes `scores.json` (`automatic`, and per try its `score` and the overlap of each view), every silhouette as `try-<n>-<side>.png`, and each view's as `view-<side>.png`.

The owner approves the winner, or picks another try:

```sh
node core/src/cli.ts winner approve scout r1 --try 3 --store ~/assets
```

`approveWinner` records one `approved` review of the winner, with `automatic try 2` or `picked try 3 over the automatic try 2` as its comment, and pins that try's mesh as an input of `texture` in the queued batch B. Exactly one texture job runs per asset: the pin is written before the review, so the texture never starts without a mesh; picking again replaces the pin while the texture has not run, and is refused once it has, and so is a new gate 2 approval. The runner holds a stage that needs `winner` until it pins exactly one `shape/try-<n>.glb` and that file is one of the winner's own inputs, so a pin left from another seed or a second batch B of the asset textures nothing. A redo the owner asks for on the texture runs it again, and the winner can then be approved again with another try. The texture stage also gets the winner's outputs and the kept cutouts as inputs. The plain stage approval is refused on the winner, because it names no try, and approving is refused while a runner works on the store. On the Runs page, the winner card shows each try's front silhouette and score, with the automatic winner picked; Approve sends the try picked.

## Review a stage

`POST /p/<project>/api/stage-reviews` with `{ "asset", "round", "stage", "decision": "approved" | "qa-passed" | "redo", "comment", "seed", "try" }` appends an entry to `_pipeline/reviews.json` through the core (`core/src/runner/reviews.ts`). The entry names every output of the stage with the sha256 the manifest holds, so changing a file afterwards voids the decision. A redo needs a comment. A store that is not a runner store is refused with 409, so this never writes a store the runner does not own. The Runs page offers Approve (or Pass QA) and Ask for a redo on every gate that waits for a person.

## Rented GPUs

`core/src/rentals-report.ts` reads the instance records of the rental unit, `_pipeline/rentals/instances/<name>.json`, and `rentals.ceiling` in `_pipeline/settings.json`. For each instance it gives the pod id, GPU type and count, state (`starting`, `running`, `deleted`), seconds, cost at its listed price, and `forgotten`: not deleted while no runner holds the store or its batch is not running, so a pod left by a killed runner is flagged too. Whether a runner holds the store is read from `/proc/net/unix`, so the dashboard must run in the runner's network namespace: in a container of its own it would see every pod as forgotten. A record that cannot be read counts with the forgotten ones, since it may be a pod still billing. The total spent is set against the ceiling. A forgotten instance raises an alert on the Runs page and a count on the Monitor link of every page. The dashboard only reads these records; it calls no provider.

## Live stores

`core/src/live-steps.ts` maps what a live store's scripts and the Python pipeline already write onto the same steps. It reads and never writes. The dashboard passes it the project's `qa.findings` and `qa.reviewed` files.

| Source | Gives |
| --- | --- |
| `_pipeline/manifests/<name>.json` | one run per asset and round, named after the batch; an asset not drawn yet is `queued` |
| `<asset>/work/<round>/asset.json` | each stage's state, `metrics`, and `error` when it failed |
| `<asset>/manifest.json` (version 1) | each stage's output files and their sha256 |
| `_pipeline/logs/` | the log of a running or failed stage: its own `<stage>.log` in the work folder, else the newest `batch-<round>-<stage>-*.log`, else `<batch>.log`. `<batch>.done` marks a batch that ended |
| `qa.findings`, `qa.reviewed` | the QA gate: `failed` while a finding about the round is open, `done` once the QA agent reviewed it. A finding whose `queued_as` names the round marks the run as its redraw |
| `_pipeline/approvals.json` | the owner gate: the latest entry for the asset and round. `approved` is `done`, a comment is `failed` |

Each run ends with two gates after its last stage: `<stage>.qa` and `<stage>.gate`. Approvals stay on the Review page: the Runs page links there and offers no runner review buttons for a live store.

A stage's times come from `started_at` and `ended_at`, which the Python pipeline writes in UTC into each stage record of `asset.json` (`assetsmith.stages.main`). A stage with a `started_at` and no later `ended_at` is running, unless its batch wrote `<batch>.done` after it started. A malformed manifest, work record or QA file drops only what it held. Older records have neither: `ended_at` is then `finished` read as local time, and `started_at` is `seconds` before it.

The dashboard keeps a live report, and its gzipped body, for 4 seconds. It sends `/api/steps` gzipped when the browser accepts it, since a large store gives several megabytes of steps.

## What the runner keeps for it

- `_pipeline/events.jsonl`: every event the runner publishes, with `at`, whether or not Fleet is on the `PATH`.
- `_pipeline/logs/<job key>.log`: the job's `worker.log`, kept when the job folder is removed. An in-process stage that fails writes its error there.
