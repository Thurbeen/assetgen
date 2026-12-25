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
| `palette-proposals` | `_pipeline/palette-proposals.json` | the review dashboard |
| `batch-manifest` | `_pipeline/manifests/<name>.json` | the store's own scripts |
| `manifest` | `<asset>/manifest.json`, version 2 | the [runner](runner.md) |
| `reviews` | `_pipeline/reviews.json`: QA passes, approvals and redo requests per output file | the dashboard and the QA agents |
| `findings` | `_pipeline/findings.json` | the runner |
| `settings` | `_pipeline/settings.json`, such as the [rental](rental.md#settings) settings | the owner |
| `adapters` | `_pipeline/adapters.json`: the [adapter loops](adapters.md) | `thurcast adapters init`, and the core |
| `pipeline-versions` | `_pipeline/pipeline.json`: every saved [pipeline](pipeline.md), the newest in use | the dashboard's Settings › Pipeline and `pipeline save` |
| `rental-instance`, `rental-batch` | `_pipeline/rentals/instances/<name>.json`, `_pipeline/rentals/batches/<batch>.json` | the runner |
| `job`, `job-result` | what a worker receives and returns | the runner and the workers |
| `klein-params` | the params of an [image worker](image-worker.md) job | the core |
| `batch`, `queue-entry` | a batch, and `_pipeline/queue/<name>.json` | whoever queues a batch; the runner |
| `event` | an `thurcast.*` event | the runner |
| `store` | `_pipeline/store.json`, the mark of a store the runner may write | `init` |
| `common` | the definitions the others share through `$ref` | |

The version 1 writers are outside this repository: a production store is driven by scripts in its own `_pipeline/` folder. The version 1 schemas require the fields those scripts always write and allow others. The version 2 schemas are closed: an unknown field is an error. Neither layout is the `asset.json` work folder that `uv run thurcast` writes.

A version 2 review names each file it decides with its sha256, so an approval is void once the file changes. The [runner](runner.md#reviews) says how entries add up to a stage's state.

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
