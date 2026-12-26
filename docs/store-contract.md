# Store contract

The store contract is the set of files an asset store holds, each with a JSON Schema, and the `verify` command that checks a store. The schemas are defined in `core/src/schema/` with [TypeBox](https://github.com/sinclairzx81/typebox) and written to `core/schemas/<name>.schema.json` (JSON Schema 2020-12), so another language can generate its types from them. It needs Node 26 or later.

```sh
cd core
npm ci
npm test             # end-to-end tests on a store built in a temporary folder
npm run typecheck
npm run schemas      # rewrite schemas/*.schema.json after a schema change; a test fails when they differ from the code
```

## Verify a store

```sh
node src/cli.ts verify --store ~/assets [--json]   # --store defaults to THURCAST_STORE
```

`verify` recomputes the sha256 of every file each `<asset>/manifest.json` names and compares it with the manifest. It only reads.

| Exit code | Meaning |
| --- | --- |
| 0 | every named file is there and matches |
| 1 | a file is missing, differs or cannot be read, a manifest breaks the contract, or the folder holds no manifest; each is listed |
| 2 | wrong usage, or the store is not a folder or cannot be listed |
| 3 | verify itself failed |

A file is `unreadable` when it is not a regular file, cannot be opened, or a link takes it outside its asset folder.

## Documents

| Schema | Document | Written by |
| --- | --- | --- |
| `manifest-v1` | `<asset>/manifest.json`, version 1 | the store's own scripts |
| `approvals` | `_pipeline/approvals.json`, version 1 | the review dashboard |
| `coverage` | `_pipeline/coverage.json` | the store's own scripts |
| `references` | `_pipeline/references.json`: the [ideas](direction.md) of the project | the dashboard and the command line |
| `direction` | `_pipeline/direction.json`: every version of the [artistic direction](direction.md) | the dashboard and the command line |
| `proposals` | `_pipeline/proposals.json`: the [assets proposed](direction.md#the-asset-list) from the ready ideas, and the [links](direction.md#links-from-existing-assets) from existing assets to ideas | the dashboard and the command line |
| `regenerate-requests` | `_pipeline/regenerate-requests.json`: what a person asked to [regenerate](regenerate.md) | the dashboard and the command line |
| `current` | `_pipeline/current.json`: the version a person keeps as the [current one](pipeline.md#the-current-version) of an asset | the dashboard and the command line |
| `attached` | `_pipeline/attached.json`: the [results made under another asset name](pipeline.md#attached-results) that an asset shows, each with its reason | the dashboard and the command line |
| `palette-proposals` | `_pipeline/palette-proposals.json` | the review dashboard |
| `batch-manifest` | `_pipeline/manifests/<name>.json` | the store's own scripts |
| `manifest` | `<asset>/manifest.json`, version 2 | the [runner](runner.md) |
| `reviews` | `_pipeline/reviews.json`: QA passes, approvals and redo requests per output file | the dashboard and the QA agents |
| `review-notes` | `_pipeline/review-notes.json`: the call and the words of a decision from a chat, and the entries that were undone | every command that records a review or a pick |
| `go-on` | `_pipeline/go-on.json`: the waiting pictures a person said to go on with, each with its files, their sha256 and the words | `thurcast asset go-on` |
| `findings` | `_pipeline/findings.json` | the runner |
| `settings` | `_pipeline/settings.json`, such as the [rental](rental.md#settings) settings | the owner |
| `adapters` | `_pipeline/adapters.json`: the [adapter loops](adapters.md) | `thurcast adapters init`, and the core |
| `pipeline-versions` | `_pipeline/pipeline.json`: the [pipelines](pipeline.md#no-pipeline-is-defined-first) an earlier release saved. Only the carry-over reads it | nothing; an earlier release did |
| `pipeline-carried-over` | `_pipeline/pipeline-carried-over.json`: the mark that the settings of a saved pipeline were written into the queued batches | the first command or run that opens the queue |
| `rental-instance`, `rental-batch` | `_pipeline/rentals/instances/<name>.json`, `_pipeline/rentals/batches/<batch>.json` | the runner |
| `job`, `job-result` | what a worker receives and returns | the runner and the workers |
| `klein-params` | the params of an [image worker](image-worker.md) job | the core |
| `batch`, `queue-entry` | a batch, and `_pipeline/queue/<name>.json` | whoever queues a batch; the runner |
| `event` | an `thurcast.*` event | the runner; the dashboard and the command line for `thurcast.asset.current` |
| `store` | `_pipeline/store.json`, the mark of a store the runner may write | `init` |
| `common` | the definitions the others share through `$ref` | |

The version 1 writers are outside this repository: a production store is driven by scripts in its own `_pipeline/` folder. The version 1 schemas require the fields those scripts always write and allow others. The version 2 schemas are closed: an unknown field is an error. Neither layout is the `asset.json` work folder that `uv run thurcast` writes.

`_pipeline/.reviews.lock` is empty and stays: every write of `reviews.json` and `review-notes.json` holds a lock on it. The store is read before the lock is taken, and read again when a decision was written meanwhile. A command waits up to 15 seconds for the lock and then says to try again; the dashboard does not wait. Do not delete it. A process that waits for a deleted file is refused, or writes at the same time as another one. An older version takes no lock. So each write is read back under the lock, and a decision that is no longer there is reported as `not recorded`.

`_pipeline/review-notes.json` holds what is known about an entry of `reviews.json` beyond its own fields: the `call` and the `words` of an approval from a chat, the images that this approval copies from the bulk folder into the store (`copied`, which its undo removes again), and `file_was_lost` on a redo of a result whose file was gone. `thurcast approve undo` moves an entry out of `reviews.json` into its note, under the lock every review takes, the note first. A Thurcast from before this file reads `reviews.json` alone: an undone approval is no approval there either, its words are not shown, and a redo of a lost file reads as void, so that result asks again.

A version 2 review names each file it decides with its sha256, so an approval is void once the file changes. The [runner](runner.md#reviews) says how entries add up to a stage's state.

## What ran a step

A stage of a version 2 manifest can hold `run`, which the runner writes by itself when it starts a job and when the job ends, produced or failed. No agent and no worker writes it, and it is no part of the job key.

| Field | Holds |
| --- | --- |
| `batch`, `started_by`, `attempts` | the batch that ran the job, the person or the agent who started that run, and how often the job was started |
| `started_at`, `ended_at`, `seconds` | the last attempt, by the runner's clock; jobs sent together to one worker each count from the moment they were sent, and a job on a rented machine counts from when the card takes it to when the card is free again, so no paid second counts for two steps |
| `where` | `place` (`this-computer` or `rented`), the resolved `placement`, the `gpu` or `cpu: true`, and for a rented machine its `provider`, `account` and `machine`, the name of its record in `_pipeline/rentals/instances` |
| `model` | the `repository` and `revision` the worker reported, with the `name` and `licence` that `core/src/models.ts` holds for that revision; or only the bare `name` of a worker that gave no revision |
| `cost` | `usd` and its `basis`: 0 on this computer, and on a rented machine `price_per_hour` for the seconds of the step. The machine's start-up and idle time, and the time files take to come back after the card is free, stay with the batch in `_pipeline/rentals/batches` |
| `origin` | only for a model added with `asset add-model`: `made: "outside"`, with the `--made-with` and `--licence` the person gave |

The `metrics` of a 3D model hold `made_from_picture`: the `round` and `stage` of the picture it was made from, which the runner finds through the files the model used, else takes as the last picture drawn before the model in the same version. A model without it goes by version and order. `metrics` is an open map, so a Thurcast from before this reads the manifest as it did.

`run` and every field in it are optional. A fact the runner does not know is absent, never guessed: a manifest from an earlier version has no `run`, a model that `core/src/models.ts` does not hold has no licence, a job that could never start has no time or place, and a result found after its runner died has no end. A job that ran once and could not start again keeps the `run` of the attempt that ran.

## Versions and titles

Two optional fields hold the names a person reads; a document without them stays valid, and reading one writes nothing.

| Field | Holds |
| --- | --- |
| `rounds.<round>.version` in a manifest | the [version of the asset](pipeline.md#versions-of-an-asset) the round belongs to, a whole number from 1. The runner writes it when it creates the round |
| `title` in a batch | what a person reads instead of the batch's name, set with `thurcast batch add FILE --title TEXT`. It is no part of a job key and names no file |

An earlier version of thurcast refuses a manifest or a queue entry that holds one of them, since both schemas are closed.

## Derived files

Some pictures are made from the store and kept outside it, in `~/.cache/thurcast` (under `$XDG_CACHE_HOME` when it is set). No manifest, job key or review names them. Deleting these folders is safe: each file is made again when it is asked for.

| Folder | Holds |
| --- | --- |
| `thumbnails/` | the small sizes of pictures |
| `model-stills/` | `<sha256 of the model file>.<maker>.png`, the [preview](dashboard.md#preview-of-a-3d-model) of a model, or the same name in `.json` with the reason it could not be drawn. `<maker>` changes when the look of the previews does, and is `look-2-glow` for a model with a glow texture; a failure keeps `look-2` for every model |
| `model-still-jobs/` | the work folder of the still being drawn, removed when it ends; one that a killed process left is removed before the next drawing |

## Layout

A project is one store. The contract has no document that spans projects; the list of projects lives in the dashboard's private config (see [several projects](dashboard.md#several-projects)).

`core/src/store.ts` reads a store laid out like this and never writes to it:

```text
<store>/
  <asset>/manifest.json            rounds.<round>.stages.<stage>.files{path: sha256}
  <asset>/<stage>/<round>/<file>   the paths a manifest names, hard links to work/
  <asset>/work/<round>/<file>      what the pipeline wrote
  _pipeline/approvals.json  coverage.json  palette-proposals.json
  _pipeline/manifests/*.json  logs/*.log
```

A document with a missing or mistyped field is refused with a `ContractError` that names the file and each field as a JSON pointer, for example `/hero/manifest.json: /rounds/full/stages/concept/seed is missing`.
