# Store contract

Unit 1 of the [plan](plan.md#the-17-units), built in `core/`: the store contract of assetsmith, in TypeScript: one schema per document, the types derived from the schemas, readers that validate every document they load, and the `verify` command.

It needs Node 26 or later, which runs the TypeScript directly. [TypeBox](https://github.com/sinclairzx81/typebox) is the one runtime dependency: it builds the JSON Schemas, derives the types and validates.

```sh
cd core
npm ci
npm test             # end-to-end tests on a store built in a temporary folder
npm run typecheck    # strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes
npm run schemas      # rewrite schemas/*.schema.json after a schema change
```

## Verify a store

```sh
node src/cli.ts verify --store ~/assets          # or set ASSETSMITH_STORE
node src/cli.ts verify --store ~/assets --json
```

`verify` reads every `<asset>/manifest.json`, recomputes the sha256 of each file a manifest names and compares it with the manifest. It opens files only for reading and writes nothing.

| Exit code | Meaning |
| --- | --- |
| 0 | every named file is there and matches; a store whose manifests name no file passes |
| 1 | a file is missing, differs or cannot be read, a manifest breaks the contract, or the folder holds no manifest; each one is listed |
| 2 | wrong usage, or the store is not a folder or cannot be listed |
| 3 | verify itself failed; the error is printed |

The JSON report holds `ok`, `store`, `assets`, `files`, `matched`, and the lists `mismatched`, `missing`, `unreadable` and `invalid`. A file is `unreadable` when it is not a regular file, cannot be opened, or a link takes it outside its asset folder. A `mismatched` entry has the asset, round, stage, file, the sha256 in the manifest (`expected`) and the sha256 of the file (`actual`).

## Documents

Every schema is defined once in `core/src/schema/` and written to `core/schemas/<name>.schema.json` (JSON Schema 2020-12), so another language can generate its types from the same files. The files share `sha256`, `job_key`, `store_path`, `timestamp`, `image_digest`, `hashed_files` and `tool` through `$ref` to `common.schema.json`. A test fails when the committed files differ from the code.

| Schema | Document | Written by |
| --- | --- | --- |
| `manifest-v1` | `<asset>/manifest.json` as it is in the store today | the store's own scripts |
| `approvals` | `_pipeline/approvals.json`, version 1; a comment entry may list the approved views it `reopens` | the review dashboard |
| `coverage` | `_pipeline/coverage.json` | the store's own scripts |
| `palette-proposals` | `_pipeline/palette-proposals.json`, when present | the review dashboard |
| `batch-manifest` | `_pipeline/manifests/<name>.json` | the store's own scripts |
| `manifest` | `<asset>/manifest.json`, contract version 2 | the [runner](runner.md) |
| `reviews` | `_pipeline/reviews.json`: QA passes, approvals and redo requests per output file, version 2 | the dashboard and the QA agents, through the core |
| `findings` | `_pipeline/findings.json`: findings about an asset or a whole batch, version 2 | the runner |
| `settings` | `_pipeline/settings.json`: what the owner sets for a store, such as the [rental](rental.md#settings) settings | the owner |
| `adapters` | `_pipeline/adapters.json`: the [adapter loops](adapters.md), their round template and their rounds | `assetsmith adapters init`, and the core when an approval queues a round |
| `rental-instance`, `rental-batch` | `_pipeline/rentals/instances/<name>.json` and `_pipeline/rentals/batches/<batch>.json`: what was rented and how its billed seconds were used | the runner |
| `job`, `job-result` | what a worker receives and returns | the runner and the workers |
| `klein-params` | the params of a job of the [image worker](image-worker.md) | the core |
| `batch`, `queue-entry` | a batch, and `_pipeline/queue/<name>.json` | whoever queues a batch; the runner |
| `event` | an `assetsmith.stage.*` or `assetsmith.batch.*` event | the runner |
| `store` | `_pipeline/store.json`, the mark of a store the runner may write | the `init` command |
| `common` | the types the other files share, under `$defs` | |

The version 1 writers are outside this repository: a production store is driven by scripts in its own `_pipeline/` folder and reviewed in a dashboard that is not on `main` yet (see the [plan](plan.md#starting-point)). This layout is not the `asset.json` work folder that `uv run assetsmith` writes. The version 1 schemas describe the files those programs write today, so they require the fields those programs always write and allow fields they may add. The version 2 schemas are closed: an unknown field is an error.

A version 2 manifest declares `"version": 2`. Each stage of a round records:

- `state`: `queued`, `running`, `failed`, `stopped`, `produced`, `checked`, `qa-passed`, `approved` or `redo`, `error` when it failed, and `stop` (`reason`, `at`) when a person stopped it;
- `job_key`, `inputs` (name to sha256), `params`, `tool` (name and version) and `image` (the worker image digest, `null` for a stage that runs in the core's process);
- `outputs` (path to sha256), `metrics`, and `checks` when the stage ran automatic checks: each with its `name`, `passed`, `value`, `limit` and `message`;
- `provenance`: `model_revision`, `tool_versions`, `seed`, `assetgen_commit`.

A version 2 review names the output files it decides, each with its sha256, so an approval is void once a file changes. The [runner](runner.md#reviews) page says how the entries add up to a stage's state.

## Readers

A project is one store. Several projects are several stores, each read on its own: the contract has no document that spans projects, and the list of projects lives in the dashboard's private config (see [several projects](dashboard.md#several-projects)).

`core/src/store.ts` reads a store as it is laid out today and never writes to it:

```text
<store>/
  <asset>/manifest.json            rounds.<round>.stages.<stage>.files{path: sha256}
  <asset>/<stage>/<round>/<file>   the paths a manifest names, hard links to work/
  <asset>/work/<round>/<file>      what the pipeline wrote
  <asset>/rig-pose/<round>/rig_pose.png, rig_pose_<view>.png   rig-pose images beside the approved concept
  _pipeline/approvals.json  coverage.json  palette-proposals.json
  _pipeline/manifests/*.json  logs/*.log
```

| Function | Returns |
| --- | --- |
| `listAssets(store)` | the folders that hold a `manifest.json`, and any folder it cannot look into, so that `verify` reports it |
| `readManifest(store, asset)` | `{contract: "v1" \| "v2", manifest}`; the manifest's `id` must be the folder's name |
| `namedFiles(stored)` | every file a manifest names, with its round, stage and sha256 |
| `readApprovals(store)`, `latestDecisions(approvals)` | the log, and for each asset and round the entry written last |
| `readCoverage(store)` | the coverage counts and rows |
| `readPaletteProposals(store)` | the proposals, or `undefined` when the file is not there |
| `readBatchManifests(store)`, `listLogs(store)` | the batch manifests and the log names |

A document with a missing or mistyped field is refused with a `ContractError` that names the file and each field as a JSON pointer, for example `/assets/hero/manifest.json: /rounds/full/stages/concept/seed is missing`.
