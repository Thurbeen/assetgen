# Runner

Unit 2 of the [plan](plan.md#the-17-units), built in `core/src/runner/`: the queue, the stage contract, the two worker transports, the GPU lock, the events and the commands `init`, `run`, `status`, `queue`, `stop` and `resume` of `core/src/cli.ts`. It builds on the [store contract](store-contract.md).

The runner does not write to the production store yet. It writes only to a store that holds `_pipeline/store.json`, which the `init` command creates and only in an empty folder; the file also holds the store's own random id. It also refuses a batch that names an asset whose manifest is version 1. Every test runs on a store in a temporary folder.

```sh
cd core
npm ci
npm test               # the runner against fake workers, on temporary stores
npm run test:python    # the Python game stage behind the contract; needs `uv sync --locked` in the repository
npm run test:klein     # the image worker with its stand-in model; needs `uv sync --locked` in workers/klein
```

## Commands

```sh
node src/cli.ts init --store ~/assets                   # mark an empty folder as a runner store
node src/cli.ts queue add batch.json --store ~/assets   # check a batch and queue it
node src/cli.ts queue --store ~/assets                  # the batches and their states
node src/cli.ts run --store ~/assets [--batch NAME]     # run every job that can start
node src/cli.ts run --dry-run --store ~/assets          # what a run would rent and its projected cost; creates nothing
node src/cli.ts rentals --store ~/assets                # what rented instances have cost against the ceiling
node src/cli.ts rentals watchdog --store ~/assets       # delete rented instances that outlived their batch
node src/cli.ts status --store ~/assets                 # every stage of every asset
node src/cli.ts stop --batch NAME --reason TEXT --store ~/assets   # record that a person stopped a batch
node src/cli.ts resume --batch NAME --store ~/assets    # clear the stop: the next run starts its jobs again
```

Each takes `--json`. `--store` defaults to `ASSETSMITH_STORE`.

| Exit code | Meaning |
| --- | --- |
| 0 | no job failed; jobs may still wait on an approval or on the GPU, and `run` lists them under `waiting` |
| 1 | a job failed, a batch was refused, a rented instance was refused or could not be deleted, or the store is not the runner's to write |
| 2 | wrong usage, or the store is not a folder |
| 3 | the command itself failed; the error is printed |

`run` works through the queue once and ends. Running it again is always safe: it continues where the last run stopped.

## A batch

A batch names its assets, its stages in order and the workers that run them. `queue add` validates it against `core/schemas/batch.schema.json` and stores it as `_pipeline/queue/<name>.json` with its state.

```json
{
  "version": 2,
  "name": "props-1",
  "project": "Example Game",
  "round": "r1",
  "workers": {
    "klein": {
      "transport": { "kind": "http", "url": "http://127.0.0.1:8188" },
      "tool": { "name": "klein", "version": "1.0.0" },
      "image": "sha256:<digest of the worker image>",
      "variants": { "default": { "min_vram_mib": 7500 }, "full": { "min_vram_mib": 24000 } }
    },
    "game": {
      "transport": { "kind": "subprocess", "argv": ["node", "/repo/core/src/runner/workers/python-stage.ts", "/repo/.venv/bin/python"] },
      "tool": { "name": "assetsmith-python", "version": "0.1.0" },
      "image": null,
      "variants": { "default": { "min_vram_mib": 0 } }
    }
  },
  "stages": [
    { "stage": "concept", "worker": "klein", "needs": [], "params": { "steps": 28 }, "gate": "owner", "placement": "local" },
    { "stage": "game", "worker": "game", "needs": ["concept"], "params": {}, "gate": "checks", "placement": "local" }
  ],
  "assets": [{ "id": "anvil", "kind": "prop", "params": { "concept": { "prompt": "an anvil", "seed": 7 } } }]
}
```

- A stage's inputs are every output file of the stages it `needs`, named `<stage>/<file>`.
- An asset's `params.<stage>` are laid over the stage's own `params`.
- An asset's `inputs.<stage>` adds inputs that no stage of the batch produces, such as an image approved in an earlier batch: each is a `file` of the asset's folder and the `sha256` it had when it was chosen, by input name. While the file on disk is not that file, a stage that still has to run waits, says why, and nothing is rented or projected for it; a stage that already ran stays done.
- An asset's optional `brief` (`prompt`, `seed`, `style`, `edit_style`, `width`, `height`) keeps what the asset is drawn from, so a later batch starts from the same brief, as batch A does after [gate 1](image-worker.md#designs-and-gate-1).
- An asset's `approved` lists stage records of earlier batches, each a `stage` and a `round`, that must stay `approved`: every stage of the batch still to run waits while one is not, so an approval that turns void holds the batch again; a stage that already ran stays done.
- `gate` says what the stage's outputs must reach before a later stage starts from them: `checks` needs `checked`, `qa` needs `qa-passed`, `owner` needs `approved`.
- Batch states: `queued`, `running`, `waiting` (on an approval or the GPU), `stopped` (by a person, see [stopping a batch](#stopping-a-batch)), `done`, `failed`, `refused`.

## The job and its key

A job is one stage of one asset. Its key is the sha256 of the canonical JSON (object keys sorted, no white space) of exactly:

```json
{ "stage": "…", "asset": "…", "inputs": { "<name>": "<sha256>" }, "params": {}, "tool": { "name": "…", "version": "…" }, "image": "sha256:… or null" }
```

The round, the batch, the placement and the assetsmith commit are not hashed. So a job that some batch already produced, in any round, is skipped, and changing one param, one input byte, the tool version or the image digest makes a new job. A seed is a param.

## What the runner does with a job

```text
plan every queued batch ──► pick the next job ──► GPU job? take the lock, probe the card
        ▲                    1. redo requests            │
        │                    2. assets under way         ▼
        │                    3. new assets        stage inputs in _pipeline/jobs/<key>/
        │                                                │
        │                                                ▼
   record `produced`, ◄── copy outputs to ◄── check each output ◄── worker writes out/
   then `checked`         <asset>/<stage>/<round>/   against result.json    and result.json
```

- **Order.** A redo request runs first. Then jobs of an asset that already has a produced stage, because finishing it brings the next thing to review. Then the first stages of new assets. Within one class: queue order, then the batch's asset order, then stage order.
- **Round.** Outputs go to the batch's round. When that round already holds a produced record of the stage, they go to `<round>-2`, then `<round>-3`: a produced record is never rewritten. A round created for a redo records `redo_of` and the `comment`.
- **Writing.** Each output file and each manifest is written to a temporary file, synced, renamed over its name, and the folder is synced.
- **Failure.** A failed job is recorded in the manifest as `failed` with its `error`. The later stages of that asset wait; the other assets go on. A job is tried once per run; the next `run` tries a failed job again.
- **A killed runner.** The job folder holds `job.json` and, once the worker ends, `result.json`. The next run first waits for every worker a killed runner left running (it knows them by pid and start time). It then takes a left result when the folder's `job.json` has the key of the job it planned, and starts the worker again when there is none or the left result cannot be taken (a failed result, a wrong hash); an HTTP worker is asked for a job whose folder was left, and is posted it only when it does not know it, reports it failed, or gave a result the runner cannot take; the folder of a failed HTTP job is kept for that. A result the worker holds for a job the store has no folder for is not taken up. The record keeps the commit the job was started from. The left `job.json` is compared, never trusted: the round and every path come from the plan. One gap remains: a runner killed in the instant between starting a worker and recording its pid starts that job again.

### Stage states

```text
queued ─► running ─► produced ─► checked ─► qa-passed ─► approved
  ▲          │                      └────────────┴──────────┴─► redo ─► a new round
  │          ├─► failed (retried by the next run)
  │          └─► stopped (by `stop`, held by every run)
  └───────────────────┘ resume
```

The runner sets `running`, `failed`, `produced` and `checked`; `stop` sets `stopped` and `resume` sets `queued`. A result can carry `checks`, the verdicts of the automatic checks run on its outputs. When every one passed, or the result has none, `checked` follows `produced` once every output matches the sha256 its result names. When one did not pass, the runner opens a finding for it in `_pipeline/findings.json` (source `check`) and the stage stays `produced`: its outputs are kept, the stages after it wait, `run` lists it under `waiting`, and no later run draws it again. An owner's approval of its files, or a redo request, moves it on. The [views stage](image-worker.md#the-facing-check) is the first to send checks; unit 7 brings the mesh checks. `qa-passed`, `approved` and `redo` come from `_pipeline/reviews.json`, written from outside; the runner reads it before each job and copies the outcome into the manifest. A result that says ok and names no output fails the job.

### Reviews

An entry of `reviews.json` decides the output files it names, each with the sha256 that was reviewed. For each file the latest entry that names it wins. This is the shape of the per-view approvals in today's `approvals.json`, where one entry lists the views it covers.

| A stage is | When |
| --- | --- |
| `approved` | every output file has a counting `approved` decision |
| `qa-passed` | every output file has a counting `approved` or `qa-passed` decision |
| `redo` | any output file has a counting `redo` decision |
| `checked` | otherwise, when no check of the stage failed |
| `produced` | otherwise, when a check failed |

A decision counts only while the sha256 in the entry, the sha256 in the manifest and the sha256 of the file's bytes on disk are the same. Once the bytes change, `status` shows `approval void: <file> changed` and the stage is back to `checked`.

A redo request runs the stage again with the comments in `params.redo_comments`, which changes the job key.

A later round answers a redo too: once another round of the same asset and stage, created after the redo request, is `checked` or beyond, or was itself sent back for a redo, the runner plans nothing more for the redo. That round may come from another batch, with other params. `status` notes `redo of <round> answered by <later round>`, and on the Runs page the stage and its gate say `answered by <later round>`. The answer is read from the manifest each time; `reviews.json` keeps the redo request as it was written.

## Bulk storage

A store may have a bulk root: a folder on a large local disk that is not synced. `--bulk PATH` or the `BULK_ROOT` variable names it; without either, the runner takes the store's bulk folder from the dashboard config (its `bulk`, or `<bulk_root>/<project id>`). With none of them, `run` warns and writes into the store. With one, the runner writes every new output to `<bulk root>/<asset>/<stage>/<round>/<file>` and its job folders to `<bulk root>/_pipeline/jobs/`. The store keeps the manifests, reviews, approvals and queue: a manifest entry is the pointer to its file. A reader looks in the store first, then in the bulk root. When a person approves a stage, its image outputs are copied into the store, so approved images stay synced; meshes and every other output stay on the bulk disk. Without a bulk root everything stays in the store, as before. The runner never moves or deletes a file that is already in the store; it still waits for a worker left running in the store's old job folders before it starts a job.

## Stopping a batch

A worker killed by hand, or a runner killed with its workers, leaves its stages `running` and its queue entry `running`. `stop` records what happened:

```sh
node src/cli.ts stop --batch turns-1 --reason "the card is needed for something else" --store ~/assets
node src/cli.ts resume --batch turns-1 --store ~/assets
```

- **`stop`** turns every `running` stage of the batch into `stopped`, with `stop: { reason, at }` on its record, turns the queue entry `stopped` with the same `stop`, and publishes `assetsmith.stage.stopped` for each stage. It kills nothing and keeps every file of the job folders: outputs, logs, samples, a worker's own state. It is refused while a runner holds the store's lock, and when the batch has no `running` or `stopped` stage and its queue entry is not `running`. A queue entry a killed runner left `running`, with no stage running, can be stopped: only the entry changes. A batch whose stages are all already stopped, through another batch that asks for the same jobs, is stopped too: only its queue entry takes the new reason, and each record keeps its first one.
- **`run`** starts no job of a stopped batch, and no job whose record is stopped, whichever batch asks for it. It lists each of its open stages under `waiting`, with `stopped: <reason>`, and keeps their job folders.
- **`resume`** turns the stopped stages back to `queued`, drops the `stop`, and sets the queue entry `waiting`. The next `run` starts the job again in a fresh job folder. A worker that keeps its own state outside the job folder, as the turn worker does, continues from there. A stage record is shared by every batch that asks for the same job, so resuming any of them clears the stop on that record and lets its job run; each other batch stays `stopped` in the queue until it is resumed too.
- **`status`** and the dashboard show `stopped` with the reason, apart from `running` and `failed`.

## Workers

Every transport carries the same two documents: `job.json` (`core/schemas/job.schema.json`) and `result.json` (`core/schemas/job-result.schema.json`). Both are validated when read. The paths in a job are relative to the job folder, so a worker is given that folder and nothing else of the store:

```text
_pipeline/jobs/<job key>/
  job.json            written by the runner
  inputs/<stage>/<file>   copies of the input files, checked against their sha256
  out/                the worker writes its output files here
  result.json         the worker's answer: status, outputs with sha256, metrics, model revision, tool versions
  progress.json       optional, rewritten while the job runs: see [steps](steps.md#plug-in-a-new-step)
```

| Transport | How a job runs |
| --- | --- |
| `subprocess` | `<argv…> <path of job.json>`, with the job folder as working directory, so the command's own paths are absolute. The worker writes `result.json` beside `job.json`, as a temporary file it then renames; a result that is not whole JSON fails the job. Its output goes to `worker.log`; the end of it is the error when the worker dies without a result. |
| `http` | For a job left by an earlier run, `GET <url>/jobs/<job key>` first: 404 when the worker does not know the job, 202 while it runs, 200 with the result. Then, when needed, `POST <url>/jobs` with the job as body and the same `GET` every `poll_ms` (default 1000). A 2xx answer to the `POST` of a key the worker knows starts the job again and drops its old result. The worker sees the job folders under the path it mounts them at, except on a rented instance, where the runner first sends each input with `PUT <url>/jobs/<job key>/inputs/<name>`, then fetches each output with `GET <url>/jobs/<job key>/outputs/<path>` and checks its sha256 ([Rented GPUs](rental.md)). |
| `http` with `batch` | `"batch": 16` sends up to 16 jobs in one `POST <url>/batches` with `{"jobs": […]}`, then polls each job as above. See [jobs sent together](#jobs-sent-together). |
| `in-process` | `{ "kind": "in-process", "stage": "views" }` runs a stage of `core/src/stages/` in the runner's own process. It is given the job folder, whether the runner holds the GPU lock for the job, and the batch's workers, and it returns the result without writing `result.json`. A batch that names a stage the core does not have is refused. A fault inside the stage fails the job, as a worker's does. A runner killed during such a job runs it again. |

### Jobs sent together

A model worker loads its model once for many jobs, so the runner hands it many at once. When the next job's worker names a `batch` size, the runner adds the other jobs of the same batch, worker and variant that can start now, in the order it would have run them, up to that size. It takes the GPU lock once for all of them, prepares their folders, sends them in one request and records each result on its own: one job can fail while the others are produced. When the worker refuses the request, every job of it fails with the worker's answer. A job sent this way can start before a job of another worker that the order puts first.

**Placement.** A stage is `local`, `rented` or `auto`. `rented` runs on a rented instance, under the rules of the [rented GPUs](rental.md) page: the worker needs a `rental` block, and `run` refuses the batch while `rentals.enabled` or `rentals.ceiling` is missing. `auto` places the job on the local card when the variant fits it, and fails the job when it does not: `auto` does not rent.

**Variants.** A worker declares the VRAM each variant needs. A job picks one with `params.variant`, else `default`. A variant with `min_vram_mib` above 0 makes the job a GPU job.

## The GPU

- **One lock.** A GPU job holds the lock named by `ASSETSMITH_GPU_LOCK` (default `assetgen-gpu`, kept so a runner of the previous release excludes this one) while its worker runs. A second runner waits for it. The lock is a Linux abstract socket: the kernel frees it when the runner dies, so a kill leaves no stale lock. A second lock of the same kind keeps two runners off one store.
- **The probe.** Before a GPU job starts, the runner asks `nvidia-smi` which processes hold memory on the card. If one holds 256 MiB or more, the job is not started, and `run` lists it as waiting with the process name and pid. A desktop compositor holds less and does not count. When `nvidia-smi` cannot list the processes or does not answer in 10 seconds, the runner treats the card as absent and fails the GPU job. The card's size is read first; the lock is then taken before the probe for other processes and before a left job is taken up. An HTTP worker can answer `GET <url>/gpu` with `{"pids": […]}`, its own processes while it is idle; the runner does not count those of any HTTP worker of the batch, so the memory a model server keeps between batches does not hold its next batch.

## Events

The runner publishes through a function it is given. The `run` command gives it one that calls `fleet event publish --board assetsmith`, and skips publishing with one line on stderr when `fleet` is not on the `PATH`. A publish that fails is reported once and never fails a job. The Board is not created by the runner.

| Type | When | Data |
| --- | --- | --- |
| `assetsmith.batch.started`, `assetsmith.batch.resumed` | before the first job of a batch in a run | `batch`, `state` |
| `assetsmith.stage.running` | a worker is about to start | `batch`, `asset`, `stage`, `round`, `job_key`, `state` |
| `assetsmith.stage.produced`, `assetsmith.stage.checked` | the outputs are recorded | the same |
| `assetsmith.stage.failed` | a job failed | the same, and `error` |
| `assetsmith.stage.stopped` | `stop` recorded a stop | the same, and `reason` |
| `assetsmith.batch.finished` | a batch ran a job or changed state | `batch`, `state`, `ran`, `failed`, `waiting` |
| `assetsmith.batch.refused` | a batch breaks a rule | `batch`, `state`, `reason` |
| `assetsmith.rental.*` | a rented instance changes state | see [Rented GPUs](rental.md#events) |

The subject is `<asset>/<stage>` or the batch name, the correlation is the batch name, and every event has a key of its own. A publish is given 10 seconds. A batch that has nothing to run publishes nothing.

Each event is also appended, with its time as `at`, to `_pipeline/events.jsonl` in the store, with or without Fleet. When a job folder is removed, its `worker.log` is kept as `_pipeline/logs/<job key>.log`; an in-process stage that fails writes its error there. The [steps](steps.md) read both.

## The Python stage worker

`core/src/runner/workers/python-stage.ts` runs a stage of the existing Python pipeline unchanged: it builds the asset folder the stage expects from the job's inputs and params, runs `python -m assetsmith.stages.<stage>`, and returns every file the stage wrote at the top of the asset folder. Job params: `profile`, `prompt`, and any param of the stage. The effective params the stage recorded come back in the metrics.

The test runs the `game` stage, the one Python stage that needs no GPU (Blender on the CPU), on a box mesh.

## Rulings

Decisions this unit took, each open to a reviewer:

| Question | Ruling | Why |
| --- | --- | --- |
| Shared `$defs` across the schema files | `common.schema.json` holds `sha256`, `job_key`, `store_path`, `timestamp`, `image_digest`, `hashed_files` and `tool`; the other files point to it with `$ref`. | A generator makes one type per shared definition. A test resolves the references and compares with the schemas the code validates with. |
| A failed stage state | `failed`, with `error`, in the manifest. | A failure must survive the run that saw it, and must not stop the other assets. |
| What the job key hashes | Stage, asset, inputs by sha256, params, tool name and version, image digest. Not the round, batch, placement or commit. | The same work in another batch or round is the same job; hashing the commit would rerun everything on each commit. |
| Approvals per view | A review entry decides the files it names; the latest entry per file wins. | It is the shape of a version 1 `approvals.json`, whose entries list their views. |
| Which store the runner writes | One that holds `_pipeline/store.json`; the `init` command writes it only in an empty folder. | The production store must stay untouched until a later unit moves it. A marker the runner needs is safer than a list of signs of the Python pipeline. |
| Where workers are defined | Inside the batch. | A queue entry then says everything about how it ran. A registry can follow when batches repeat themselves. |
| Whose gate blocks a stage | The gate of the stage that produced the input. | It matches the Gate column of the [pipeline](pipeline.md#the-14-stages). |
| "Stages that unblock a human gate" in the order | Jobs of an asset that already has a produced stage. | Every stage of the pipeline leads to an owner gate, so the path does not tell jobs apart; whether the asset is under way does. |
| The locks | Linux abstract sockets. | Freed by the kernel on any death of the holder; no stale lock file to judge. The runner targets the Linux machine that holds the card. |
| A busy GPU | The job waits and the run exits 0; it does not fail. | Nothing went wrong, and the next run starts it. |
| Which Python stage to wrap first | `game`. | It is the only stage that runs without a GPU. |
| A failed check | A finding, and the stage stays `produced`. | The stage contract says a failed check opens a finding and stops the asset. `failed` would run the job again on every run. |
| Which jobs are sent together | Those of one batch, one worker and one variant that can start now. | One request then means one model in one variant, and the queue entry still says how each job ran. |

## Not built in this unit

- A long-running service: `run` ends when no job can start.
- A time limit per job, and stopping a worker when the runner gets a signal.
- Removing a batch from the queue.
- Waiting for an HTTP worker whose job left the plan (its input was sent back for a redo): the job folder is removed while the worker may still write to it.
- A second look at the reviews after a wait for the GPU lock: a review filed during that wait counts from the next job on.
- Keeping `worker.pid` out of the worker's reach: it lies in the job folder.
- A check of a subprocess worker's tool version by the runner: the batch declares it and the key trusts it. The [Blender worker](blender-worker.md#the-blender-version) checks its own. For a wrapped Python stage, the profiles and the stage code it reads are not in the key.
- A GPU worker in a container that stays loaded between jobs: the process ids it answers on `GET /gpu` are not the ones `nvidia-smi` shows on the host, so the probe holds its next job. The probe also sees compute processes only.
- One round for a whole redo: after two redos of one stage, a later stage can land in a round with a lower number than its input's.
- The mesh checks behind `checked` (unit 7).
- Moving the production store to contract version 2.
- Closing a finding when a later round passes its check.
- Generating the Python types of the wrapped `game` stage from the schema files. The [Blender worker](blender-worker.md#the-contract-in-python) and `workers/klein` generate their own.
