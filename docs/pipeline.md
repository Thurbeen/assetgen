# Pipeline

A project's pipeline is its list of stages, left to right. The board shows every stage left to right, and the counts on every surface are counted per stage from the same list. An asset shows the steps of its own runs instead, each after the steps it needs, also a step no stage names. When a stage names the asset's last step, the step that follows it in the pipeline is one faint cell marked "next in the recipe". Nothing about a stage is fixed: its name, its kind, the batch stages it covers, where they run, its limits and where an asset goes next are all settings.

| What | Where |
| --- | --- |
| Fields and their meaning | `core/src/schema/pipeline.ts`, written to [`core/schemas/project.schema.json`](../core/schemas/project.schema.json) (`pipeline`) and [`pipeline-versions.schema.json`](../core/schemas/pipeline-versions.schema.json) |
| Checks, versions and the board | `core/src/pipeline.ts` |
| The editor | Settings › Pipeline, with its Stages tab and its All fields tab (one row per stage, one column per concern: kind, runs on, who decides, storage, limits and routing), and the stage panel on the Pipeline page. They share one draft, check and save, so each save is the next version. A store the runner does not own is read-only there. |

## A stage

```json
{
  "id": "batch-a",
  "label": "Batch A: concept and views",
  "kind": "run",
  "steps": ["concept", "views"],
  "place": "rented-gpu",
  "worker": "klein",
  "input": "chosen design",
  "output": "views",
  "tries": 2,
  "parallel": 4,
  "cost_cap": 2
}
```

| Field | Meaning |
| --- | --- |
| `id`, `label` | The stage's id and the name every surface shows. |
| `kind` | `run`: a worker does it. `gate`: someone decides before assets go on. `agent`: an agent does it. |
| `steps` | The batch stages it covers, in order. A gate lists the stages whose owner approval it is. A batch stage belongs to one run or agent stage only. |
| `step_kind` | What kind of step it is: `image-generator`, `3d-generator`, `texture-generator`, `cutout`, `retopology`, `bake`, `rig` or `review`. A gate is a `review`. Each kind has its own icon on every surface that shows the stage. |
| `place`, `gpu`, `worker`, `model` | Its compute: `local-gpu` (with `gpu`, the local GPU's name), `rented-gpu`, `local-cpu` or `any`; and what runs it. Choosing `rented-gpu` rents nothing until renting is set up. |
| `storage` | The storage root its outputs go to: `store` (the project's store) or `bulk` (its bulk folder), as Settings edits them. |
| `decides`, `reviews` | A gate's decider: `owner` or `editor` is a human gate, `agent` is not. `reviews` says what the decider looks at. |
| `input`, `output` | What it takes in and hands on. `asset list` is what the first stage gets. |
| `tries`, `keep`, `parallel`, `timeout_min`, `cost_cap` | Tries per asset, how many it keeps, jobs at once, minutes per job, dollars per asset. |
| `on_pass`, `on_fail` | Where an asset goes after it: `next`, `done` or a stage id; and `retry-once`, `retry-3`, `back`, `block` or `skip`. |
| `board`, `optional` | `false` hides the stage on the board; `true` lets an asset skip it. |

The board and the counts follow `id`, `label`, `kind`, `steps` and `board`. `tries`, `keep`, `on_pass`, `on_fail`, `cost_cap`, `optional`, `worker` and `model` are recorded with each version and not read by the runner yet.

## The pipeline decides where a batch runs

When the runner plans a batch, each batch stage takes the run settings of the pipeline stage whose `steps` cover it, from the newest version saved in the store (`core/src/runner/stage-settings.ts`):

| Pipeline stage | Batch stage | What the runner does |
| --- | --- | --- |
| `place: local-gpu`, `gpu` | `placement: local`, `gpu` | Runs on the local GPU under the GPU lock. |
| `place: local-cpu` | `placement: cpu` | Runs without the GPU lock and without a VRAM check; a subprocess worker gets an empty `CUDA_VISIBLE_DEVICES`. An http worker whose variant needs VRAM fails the job, since nothing keeps it off the GPU. |
| `place: rented-gpu` | `placement: rented` | Rents through the worker's `rental`; refused while renting is not set up, so nothing is rented or spent. |
| `place: any` | `placement: auto` | Runs locally; `auto` does not rent. |
| `storage: store` or `bulk` | `storage` | Writes new outputs to the store or the bulk folder. `bulk` with no bulk folder set refuses the batch. Without `storage`, outputs go to the bulk folder when one is set, else the store. |
| `parallel` | `parallel` | The most jobs of the stage sent together. |
| `timeout_min` | `timeout_min` | A subprocess or http job still running after that many minutes fails, and a subprocess worker is stopped. In-process stages do not time out. |

A setting the batch file writes itself wins, and the run log warns: `batch <name>: stage <stage> keeps its own placement local; the pipeline stage <id> says cpu`. The batches the app builds today write `placement`, so they keep running where they did. None of these settings is part of the job key, so saving a pipeline never makes a produced stage run again. Without a saved pipeline, every batch runs as its file says, and a stage with no `placement` runs locally.

Each runnable job of a plan carries `executor` (`place`, and `gpu` when named) and `writes_to`, the folder its outputs go to; the steps report and `run --dry-run` plan from the same settings.

## Icons

The step kinds and the gate map to their icons in one table, `STAGE_ICONS` in `dashboard/web/icons.ts`; a new kind needs one line there and one in `STEP_KINDS`. The icons come from [Lucide](https://lucide.dev) (`lucide-static`, ISC licence, copied to `dist/icons.LICENSE.txt`). The build inlines only the icons it uses, and they draw in `currentColor`, so they take the state colour of what holds them.

## Which pipeline is in use

1. The newest version saved in the store, `_pipeline/pipeline.json`.
2. Else the project config's `pipeline`.
3. Else one made from the project config's `workflow`: each of its run groups becomes a run stage, and each gate follows the last stage it guards.
4. Else the default: Previews, Gate 1: pick a design, Batch A: concept and views, Cutout, Gate 2: approve views, Batch B: shape and texture, Finish: retopology, bake, rig. Adapter training is not a stage.

## Checks

A pipeline is refused when it has no stage, an id is used twice, a stage runs no step, a batch stage is run by two stages, a gate guards a step no stage before it runs, a stage keeps more tries than it makes, or `on_pass` names no stage. A stage that needs an `input` no earlier stage hands on, or a gate given run settings, is a warning: the editor shows it on the stage and saves anyway.

## Versions

Each save appends a version to `_pipeline/pipeline.json` and never edits an earlier one. Assets keep the results they already have; the board places them on the new stages at once. Only a runner store is written: a store the runner does not own is read-only here, and its pipeline comes from the project config.

A save names its base, the version it was built on. When another tab, the stage panel or the CLI saved a newer version first, the save is refused with the newest version, and the editor says the pipeline changed elsewhere and offers to reload it. Nobody's change is overwritten without being seen.

## From the command line and the API

`thurcast pipeline show` and `thurcast pipeline save FILE --base N` do what the editor does; `thurcast capabilities` gives each one's route and file. A save whose base is not the newest version answers 409 with `current`.

### What the commands print

| Command | Prints |
| --- | --- |
| `thurcast board show` | One block per [path](#paths): its label, `no approval asked` when none of its steps has an owner gate, its steps with their counts and where they run, its batches in the words of `thurcast status`, and the step the pipeline suggests next. |
| `thurcast gate list` | Each gate of the pipeline, then each other step that waits for a decision, under the step's own name. It lists the assets and the pictures their batch made, and the same decisions as `thurcast status`: both list a decision that waits in an older batch too, as the Review queue counts it. |
| `thurcast status` | `no approval asked` on the line of a batch when none of its steps has an owner gate (`"approval": "none asked"` in the JSON). |

```console
$ thurcast board show --text
weave, dye
  steps
    weave  1 waiting for you, 2 done, local
    dye  2 queued, 1 blocked, rented
  batches
    rugs-1  waiting for you, 3 of 6 jobs done, $0.40
```

### Paths

`pathsOf` in `core/src/paths.ts` reads the steps report, and `GET /p/<project>/api/paths` serves its answer. A path is the set of batches that share a step name, directly or through another batch. Its steps come from the batches, in the order of their `needs`. The pipeline only gives a path the label of the stage that covers its first step, the step to suggest next, and which gates an agent decides; it never hides a batch.

A step counts each asset once, at the latest batch that has the step, so a job done again is not counted twice. Its counts follow the states of the graph: a QA gate that waits counts as queued, an owner gate that an agent decides counts as waiting for you, a job whose runner ended counts as running until the next run, and a job that failed stays failed when its batch is stopped, as in `thurcast status`. The line of the batch says who it really waits for.

The line of a batch covers its own jobs, also those that a later batch has too, and says how many those are: `1 taken over by a later batch`. So a batch can show a failure there, or be ready to start, when `thurcast status`, which reads the latest job, no longer lists it. A refused batch has no steps, so it is a path of its own with no word on approval.

`shown` of a step names its first three assets, the ones that need attention first, `percent` is how far its running jobs are, `blocked` gives the reasons of its blocked jobs, and `silent_since` is when a rented machine last answered, once that is too long ago. `where` is the place its jobs ran, from the record of each run (the place asked for, when an old record has none), and the place asked for while none ran; `ran` says whether any did. `failure` of a batch names its first failed job, the error and how many others failed.

`answers` sums it up: what runs and where, how many assets wait for the person (the Review queue's number), what failed, how many assets are blocked, how many finished (done at every last step they have, one per branch of the path), the first batch that waits, and the spend against the ceiling. The dashboard's answer also has a picture of each asset it names.

## Steps

`stepsReport(store)` in `core/src/steps.ts` turns a store into the steps of every run, read-only, and `GET /p/<project>/api/steps` serves them to the Activity page. Nothing in the dashboard names a stage: any stage a batch names gives steps.

```text
queue entry (batch, its stages)   manifest records    reviews.json, findings.json   events.jsonl, logs/, jobs/<key>/progress.json
            │                            │                        │                               │
            └──────────────┬─────────────┴────────────────────────┴───────────────────────────────┘
                           ▼
              stepsReport(store)  ──►  per asset, per run (batch):  [stage, its gate] × each stage of the batch
                           │
                           ▼
              GET /p/<project>/api/steps  ──►  Activity page, Review; Pipeline asks for one gate
```

Each stage of a run gives two steps: `<stage>`, done once its outputs are recorded, and `<stage>.gate`, done once the stage reached what its gate needs (`checked`, `qa-passed` or `approved`). A store with no `_pipeline/store.json` is not a runner store; if it holds version 1 or batch manifests it is a [live store](#live-stores).

A ready step's `ahead` counts the jobs the runner starts before it, from the runner's own `runOrder`. The runner plans again after every job, so a job a finishing stage unlocks can still go first, and a live rental session, which starts its own jobs first, is not reflected.

### Versions of an asset

An asset is the steps that were really run for it, read from its manifest alone: no saved pipeline and no list of stages orders or names them. `core/src/versions.ts` groups them in versions and orders the steps of each one by their needs, joined by the sha256 of their inputs and outputs, then by the time they started.

- The first steps are Version 1. A redo, or a rerun of a step that its starting version already has, starts the next version. Any other step joins the version that made its inputs, or the newest version when nothing in the asset made them. The steps of one batch that run again together are one version.
- A step made from an earlier version's result keeps the steps before it: the new version lists them as kept, and they point at the records of the earlier one.
- A version carries the redo comment that led to it. Its time and cost count its own steps only, with the number of steps that recorded none.
- A round written before versions gets its number by the same rule each time it is read, step by step: a step made after a redo could then land in the first round.

`thurcast asset steps ASSET [--version N]` prints the versions and the steps of one, each with its model and revision, place and GPU, time and cost; a missing fact reads `not recorded`. `thurcast asset compare ASSET [N] [M]` puts two versions step under step, by default the two newest, and draws one sheet of the pictures of the steps that ran again; `--sheet` draws the preview of each version instead. `GET /p/<project>/api/asset-steps?asset=ID&version=N` and `GET /p/<project>/api/asset-compare?asset=ID&a=N&b=M` serve the same answers to a page, without the sheet and without absolute paths.

### The line of versions

`thurcast asset versions ASSET` and `GET /p/<project>/api/asset-versions?asset=ID` give every version of an asset at once, oldest first. `core/src/version-line.ts` makes the line from one manifest, and nothing is written.

| Field | What it holds |
| --- | --- |
| `state` | `queued`, `running`, `failed`, `stopped`, `redo asked`, `checked` or `approved`. A step whose check did not pass makes the version `failed`, and a QA pass reads `checked`. |
| `results` | A list with a `kind` for each: today `picture` and `model`, and `furthest` marks the one that stands for the version. Each has its `tries`, such as two seeds, with the path of the file and of its preview; at most 8 are listed, and `try_count` counts all. Models that one program made in one batch by several steps are tries of one result, except a model that another step used. |
| `kept` | The steps taken from an earlier version, which lists their results. |
| `why` | The comment of a regenerate, else the redo comment this version answers, with where it was said. `null` when neither is recorded. |
| `changed` | What differs from the version it started from: settings, inputs, model, place, program, steps. An input that the version made again itself under the same name is not listed; under another name, such as that of another seed, it is. An empty `list` says that nothing recorded differs; `recorded: false` says that a record holds no settings. At most 8 changes are listed, and `more` counts the rest. |
| `fault` | Why it failed or was stopped. It is shown on that version only. |
| `made_with` | The program or model, its short revision, the place and the GPU, with the time and the cost of the version's own steps. A fact that is not recorded is `null`. |
| `current` | For now the newest version that has a result, from `currentVersion`. |

A batch that is queued shows as a version as soon as it would start one, dated when it was queued but never before a recorded run. A step that needs the result of another queued step shows once that one has run. The line trusts the hashes in the manifest and opens no picture or model, so an approval of a file that changed on disk still reads `approved` here, and a queued batch whose pinned file changed still reads `queued`; `asset steps` and `store verify` hash the files. Each preview has the `address` of its 160 px picture and the `tag` the server answers with, so a page asks again only for a preview whose tag changed. The route compresses its answer for a client that accepts gzip, as a browser does.

### Batch titles

People read a batch by its title: the one given with `--title`, else one made from its steps and assets each time it is read, such as `Picture for 28 assets` or `Shape, Reduce for lantern`. Equal titles are told apart by the date, then by a number (`core/src/runner/titles.ts`). The JSON of the reports has `title` beside `name`, and every command that takes a batch accepts either.

### Plug in a new step

A step that one asset needs takes no batch file and no stage definition. `thurcast step run` runs any program as a step and records it:

```sh
thurcast step run lantern "Reduce to 6 000 triangles" --tool mesh-reduce@0.3.1 --from shape --set triangles=6000 -- mesh-reduce {in} {out}
```

It queues a batch of one stage and runs it, or leaves it queued while another run works on the store. The stage id is a slug of the name, here `reduce-to-6-000-triangles`, and `thurcast run show` shows the name; the asset page shows the id. `ownStepBatch` in `core/src/own-step.ts` writes the batch, and the in-process stage `own-step` runs the command.

| In the record | From |
| --- | --- |
| `tool` | `--tool` |
| `params` | `command`, the words as typed, and each `--set` value, which the command reads as `THURCAST_SET_<KEY>` |
| `inputs` | the outputs of the newest result of `--from`, as `<step>/<file>`, and each `--input` file, by its name |
| `outputs` | every file the command left in `{out}` |

A command that ends with another exit code than 0 fails the step: the end of its output is the error, and the log is kept. The result waits for the owner's approval. `thurcast batch rerun ASSET STEP --set KEY=VALUE` replays the recorded command with the changed value. The step runs on the CPU, or with `--gpu` on the local GPU, and never on a rented one.

For a step that many assets share, write a worker. Add the stage to a batch with its worker and its `gate`; the step then shows with its state, times, files, checks and log.

To show progress while it runs, the worker writes `progress.json` in its job folder, beside `job.json`, as often as it likes, to a temporary file then renamed, as for `result.json`. Every key is optional:

```json
{
  "step": 300, "total": 1000, "unit": "step", "message": "",
  "gpu_memory_mib": 7100,
  "series": { "loss": [[100, 0.9], [200, 0.6], [300, 0.45]] },
  "samples": ["checkpoints/step-300.png"]
}
```

`series` holds named curves of `[x, y]` points; `samples` holds paths inside the job folder. For a job on a rented machine the runner writes the file; `silent_since` in it is the time of the last answer, there only while the machine gives none. `last_sign_at` is the time the worker's step last moved, when the worker reports it.

To show more once it is done, put it in the result's `metrics`: a scalar shows as text, `series` as above, `verdict` as the verdict, `evaluation` maps each measure to `{ "baseline": …, "candidate": … }`, and `dataset.files` lists `{ "path", "sha256", "held_out" }`.

A project of the dashboard config can rename and reorder steps: `"steps": { "labels": { "train": "Style training" }, "gates": { "owner": "Owner verdict" }, "order": ["concept", "views"] }`.

### Where an asset stands

`workflowReport` in `core/src/workflow.ts` places each asset in a stage of `DEFAULT_WORKFLOW`, or of the project config's `workflow`, which replaces its stages or its gates. A run's position is its first open step: a failed step first, then a done stage whose owner approval waits, then a running step, then the first queued one. An asset sits where a run of it waits on an approval, in any batch, else where its latest run is. An approval turns void when the file it approved changes, and the asset moves back to the gate.

`workflowGraph` in `core/src/workflow-graph.ts` draws the same steps: a node per stage a run uses and per gate, an edge per `needs`. Before a batch exists the spec gives no `needs`, so a stage no run used yet is a planned node after the stage before it in pipeline order. That is why the graph of an empty store still has every stage and gate in order.

### Gate 2

Gate 2 approves the HQ concepts and their views on their cutouts, and keeps one seed (`gate-2 approve` in `node core/src/cli.ts --help`, or the gate 2 card when the dashboard config names `batch_b`). `approveGate2` in `core/src/gate-2.ts`:

- records one `approved` review of every cutout output, so changing any of them voids it and batch B waits;
- queues batch B from the template, named `<template name>-<asset>`, with the kept seed's cutouts pinned as inputs;
- replaces batch B when approved again, and is refused while a runner works on the store, because the runner holds the queued batch B in memory and would write it back.

### Shape tries and the winner

Batch B (`batchBTemplate` in `core/src/shape-tries.ts`) runs N `shape` tries from the kept seed, a `winner` stage that scores each try's silhouette against the approved views, and one `texture` of the try the owner approves (`winner approve`).

Exactly one texture job runs per asset. `approveWinner` writes the mesh pin before the review, so the texture never starts without a mesh, and refuses a new pick once the texture ran. The runner holds a stage that needs `winner` until exactly one `shape/try-<n>.glb` is pinned and it is one of the winner's own inputs, so a pin left from another seed textures nothing. The plain stage approval is refused on the winner, since it names no try.

### Review a stage

A stage review appends to `_pipeline/reviews.json`. The entry names every output of the stage with the sha256 the manifest holds, so changing a file afterwards voids the decision. A store that is not a runner store is refused with 409, so the dashboard never writes a store the runner does not own.

### Live stores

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

The dashboard keeps one report per project, and the answers made from it, until a file of the store, its bulk folder or a file the project's config names changes, or the runner starts or stops. Before each answer it compares the size and times of those files. It follows a linked folder too, so a link from the store to a large folder or a slow disk slows down that project's reports. While a step runs or a rented machine is up, the report is also read again after 4 seconds, because its costs and times move with the clock. Each project's reports are computed in a thread of their own (`dashboard/src/report-worker.ts`), so small answers and other projects do not wait for them. Each answer has an `ETag`; asked again with `If-None-Match`, an answer that did not change comes back as 304 with no body.

### What the runner keeps for it

- `_pipeline/events.jsonl`: every event the runner publishes, with `at`, whether or not Fleet is on the `PATH`.
- `_pipeline/logs/<job key>.log`: the job's `worker.log`, kept when the job folder is removed. An in-process stage that fails writes its error there.
