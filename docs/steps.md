# Steps

Part of unit 3 of the [plan](plan.md#the-17-units), the dashboard on the core. `core/src/steps.ts` turns a runner store into the steps of every run. The dashboard's Runs page, `/p/<project>/runs`, shows them. Nothing in the dashboard names a stage. Concept images, review-agent checks, owner approval, image-to-3D, mesh checks, cleanup, cutout, textures, LODs and training are all stages of a batch, so a stage gives steps as soon as a batch names it.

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

`stepsReport(store)` reads the store and writes nothing. A store with no `_pipeline/store.json` is not a runner store: the report says so and lists no asset, and its rentals are still read.

For each asset of each queued batch there is one run, and for each stage of the batch two steps, in the batch's order:

| Step | `id` | `label` by default | Done when |
| --- | --- | --- | --- |
| The stage | `<stage>` | the stage name | the stage's outputs are recorded |
| Its gate | `<stage>.gate` | `checks`, `QA review` or `owner approval`, from the stage's `gate` | the stage reached what its gate needs: `checked`, `qa-passed` or `approved` |

Every step has:

| Field | What it holds |
| --- | --- |
| `state` | `queued`, `running`, `done` or `failed`. A gate is `failed` when a check did not pass or a redo was asked for. |
| `detail` | Why it is in that state: the stage state, the reason it waits (`concept is checked, its gate needs approved`, or for a gate `waits for the owner's approval`), `ready to run`, or `approval void: <file> changed`. |
| `round`, `job_key`, `worker` | Where the outputs are and which job made them. |
| `started_at`, `ended_at` | From the runner's events: the last `running` event of the job, and the event that ended it. A gate that is done or failed has as `ended_at` its last decision, or its `checked` event; a gate that waits has none. |
| `inputs`, `outputs` | Files with `name`, `path` in the store, `sha256` and `media` (`image`, `model` or `other`, by extension). The dashboard adds a `url` that serves the file. |
| `metrics`, `checks` | As the stage record holds them. |
| `findings`, `decisions` | The findings and review entries about this stage of this round. |
| `error`, `log` | Why the job failed, and the last 16 KiB of its log. |
| `placement`, `rental` | `local`, `rented` or `auto`, and the rented instance the batch made for this stage. |
| `progress` | While the job runs, what its worker reports (below). |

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

## Review a stage

`POST /p/<project>/api/stage-reviews` with `{ "asset", "round", "stage", "decision": "approved" | "qa-passed" | "redo", "comment" }` appends an entry to `_pipeline/reviews.json` through the core (`core/src/runner/reviews.ts`). The entry names every output of the stage with the sha256 the manifest holds, so changing a file afterwards voids the decision. A redo needs a comment. A store that is not a runner store is refused with 409, so this never writes a store the runner does not own. The Runs page offers Approve (or Pass QA) and Ask for a redo on every gate that waits for a person.

## Rented GPUs

`core/src/rentals-report.ts` reads the instance records of the rental unit, `_pipeline/rentals/instances/<name>.json`, and `rentals.ceiling` in `_pipeline/settings.json`. For each instance it gives the pod id, GPU type and count, state (`starting`, `running`, `deleted`), seconds, cost at its listed price, and `forgotten`: not deleted while no runner holds the store or its batch is not running, so a pod left by a killed runner is flagged too. Whether a runner holds the store is read from `/proc/net/unix`, so the dashboard must run in the runner's network namespace: in a container of its own it would see every pod as forgotten. A record that cannot be read counts with the forgotten ones, since it may be a pod still billing. The total spent is set against the ceiling. A forgotten instance raises an alert on the Runs page and a count on the Monitor link of every page. The dashboard only reads these records; it calls no provider.

## What the runner keeps for it

- `_pipeline/events.jsonl`: every event the runner publishes, with `at`, whether or not Fleet is on the `PATH`.
- `_pipeline/logs/<job key>.log`: the job's `worker.log`, kept when the job folder is removed. An in-process stage that fails writes its error there.
