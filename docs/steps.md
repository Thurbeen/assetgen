# Steps

`stepsReport(store)` in `core/src/steps.ts` turns a store into the steps of every run, read-only, and `GET /p/<project>/api/steps` serves them to the Activity page. Nothing in the dashboard names a stage: any stage a batch names gives steps.

```text
queue entry (batch, its stages)   manifest records    reviews.json, findings.json   events.jsonl, logs/, jobs/<key>/progress.json
            │                            │                        │                               │
            └──────────────┬─────────────┴────────────────────────┴───────────────────────────────┘
                           ▼
              stepsReport(store)  ──►  per asset, per run (batch):  [stage, its gate] × each stage of the batch
                           │
                           ▼
              GET /p/<project>/api/steps  ──►  Activity page, Pipeline, graph
```

Each stage of a run gives two steps: `<stage>`, done once its outputs are recorded, and `<stage>.gate`, done once the stage reached what its gate needs (`checked`, `qa-passed` or `approved`). A store with no `_pipeline/store.json` is not a runner store; if it holds version 1 or batch manifests it is a [live store](#live-stores).

A ready step's `ahead` counts the jobs the runner starts before it, from the runner's own `runOrder`. The runner plans again after every job, so a job a finishing stage unlocks can still go first, and a live rental session, which starts its own jobs first, is not reflected.

## Plug in a new step

Add the stage to a batch with its worker and its `gate`; the step then shows with its state, times, files, checks and log.

To show progress while it runs, the worker writes `progress.json` in its job folder, beside `job.json`, as often as it likes, to a temporary file then renamed, as for `result.json`. Every key is optional:

```json
{
  "step": 300, "total": 1000, "unit": "step", "message": "",
  "gpu_memory_mib": 7100,
  "series": { "loss": [[100, 0.9], [200, 0.6], [300, 0.45]] },
  "samples": ["checkpoints/step-300.png"]
}
```

`series` holds named curves of `[x, y]` points; `samples` holds paths inside the job folder.

To show more once it is done, put it in the result's `metrics`: a scalar shows as text, `series` as above, `verdict` as the verdict, `evaluation` maps each measure to `{ "baseline": …, "candidate": … }`, and `dataset.files` lists `{ "path", "sha256", "held_out" }`.

A project of the dashboard config can rename and reorder steps: `"steps": { "labels": { "train": "Style training" }, "gates": { "owner": "Owner verdict" }, "order": ["concept", "views"] }`.

## Stages

The board's stages and the Pipeline page's rows and step graph come from the project's [pipeline](pipeline.md): a saved pipeline, else the config's `pipeline`, else one made from the config's `workflow`, else the default. The dashboard adds the adapter-training stage of `DEFAULT_WORKFLOW` to the graph, because training runs outside the asset pipeline.

`workflowReport` in `core/src/workflow.ts` places each asset in a stage of `DEFAULT_WORKFLOW`, or of the project config's `workflow`, which replaces its stages or its gates. A run's position is its first open step: a failed step first, then a done stage whose owner approval waits, then a running step, then the first queued one. An asset sits where a run of it waits on an approval, in any batch, else where its latest run is. An approval turns void when the file it approved changes, and the asset moves back to the gate.

`workflowGraph` in `core/src/workflow-graph.ts` draws the same steps: a node per stage a run uses and per gate, an edge per `needs`. Before a batch exists the spec gives no `needs`, so a stage no run used yet is a planned node after the stage before it in pipeline order. That is why an empty store still shows every stage and gate in order.

## Gate 2

Gate 2 approves the HQ concepts and their views on their cutouts, and keeps one seed (`gate-2 approve` in `node core/src/cli.ts --help`, or the gate 2 card when the dashboard config names `batch_b`). `approveGate2` in `core/src/gate-2.ts`:

- records one `approved` review of every cutout output, so changing any of them voids it and batch B waits;
- queues batch B from the template, named `<template name>-<asset>`, with the kept seed's cutouts pinned as inputs;
- replaces batch B when approved again, and is refused while a runner works on the store, because the runner holds the queued batch B in memory and would write it back.

## Shape tries and the winner

Batch B (`batchBTemplate` in `core/src/shape-tries.ts`) runs N `shape` tries from the kept seed, a `winner` stage that scores each try's silhouette against the approved views, and one `texture` of the try the owner approves (`winner approve`).

Exactly one texture job runs per asset. `approveWinner` writes the mesh pin before the review, so the texture never starts without a mesh, and refuses a new pick once the texture ran. The runner holds a stage that needs `winner` until exactly one `shape/try-<n>.glb` is pinned and it is one of the winner's own inputs, so a pin left from another seed textures nothing. The plain stage approval is refused on the winner, since it names no try.

## Review a stage

`POST /p/<project>/api/stage-reviews` with `{ "asset", "round", "stage", "decision": "approved" | "qa-passed" | "redo", "comment", "seed", "try" }` appends to `_pipeline/reviews.json`. The entry names every output of the stage with the sha256 the manifest holds, so changing a file afterwards voids the decision. A store that is not a runner store is refused with 409, so the dashboard never writes a store the runner does not own.

## Rented GPUs

`core/src/rentals-report.ts` reads `_pipeline/rentals/instances/<name>.json` and only reads: it calls no provider. An instance is `forgotten` when it is not deleted while no runner holds the store or its batch is not running. Whether a runner holds the store is read from `/proc/net/unix`, so the dashboard must run in the runner's network namespace: in a container of its own it would see every pod as forgotten. A record that cannot be read counts as forgotten, since it may be a pod still billing. Its `accounts` list each rental account of the store settings in order, with what its instances cost; an instance with no `account` counts for the first RunPod account. The Activity page shows that list when there are two accounts or more; reading it touches no keychain.

## Live stores

`core/src/live-steps.ts` maps what a live store's scripts and the Python pipeline write onto the same steps, read-only.

| Source | Gives |
| --- | --- |
| `_pipeline/manifests/<name>.json` | one run per asset and round, named after the batch |
| `<asset>/work/<round>/asset.json` | each stage's state, `metrics`, `error`, and `started_at`/`ended_at` in UTC |
| `<asset>/manifest.json` (version 1) | each stage's output files and their sha256 |
| `_pipeline/logs/` | the stage's `<stage>.log` in the work folder, else the newest `batch-<round>-<stage>-*.log`, else `<batch>.log`; `<batch>.done` marks a batch that ended |
| `qa.findings`, `qa.reviewed` | the QA gate; a finding whose `queued_as` names the round marks the run as its redraw |
| `_pipeline/approvals.json` | the owner gate: the latest entry for the asset and round |

Approvals of a live store stay on the Review page. A stage with a `started_at` and no later `ended_at` is running unless `<batch>.done` was written after it started. Older records have neither: `ended_at` is then `finished` read as local time.

The dashboard caches a live report and its gzipped body for 4 seconds, since a large store gives several megabytes of steps.

## What the runner keeps for it

- `_pipeline/events.jsonl`: every event the runner publishes, with `at`, whether or not Fleet is on the `PATH`.
- `_pipeline/logs/<job key>.log`: the job's `worker.log`, kept when the job folder is removed. An in-process stage that fails writes its error there.
