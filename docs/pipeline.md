# Pipeline

A project's pipeline is its list of stages, left to right. The board shows every stage left to right, every asset row gets a strip with one cell per stage, and the counts on every surface are counted per stage from the same list. Nothing about a stage is fixed: its name, its kind, the batch stages it covers, where they run, its limits and where an asset goes next are all settings.

| What | Where |
| --- | --- |
| Fields and their meaning | `core/src/schema/pipeline.ts`, written to [`core/schemas/project.schema.json`](../core/schemas/project.schema.json) (`pipeline`) and [`pipeline-versions.schema.json`](../core/schemas/pipeline-versions.schema.json) |
| Checks, versions and the board | `core/src/pipeline.ts` |
| The editor | Settings › Pipeline in the dashboard (`/p/<project>/settings/pipeline`): a stage list you reorder by drag or arrow buttons, and a form grouped as What, Where it runs, Who checks, Where outputs go and a folded Advanced. A store the runner does not own is read-only there. |
| One page per concern | Settings › Step kinds (`/p/<project>/settings/step-kinds`), Compute (`/p/<project>/settings/compute`: place, GPU, worker), Gates (`/p/<project>/settings/gates`: who decides, what they review), Storage (`/p/<project>/settings/storage`: this project's store and bulk folders, and where each stage writes) and Limits and routing (`/p/<project>/settings/limits`: tries, keep, parallel, timeout, cost cap, `on_pass`, `on_fail`) show one row per stage and edit only that concern. Compute and Storage list the stages that run, Gates lists the gates, and Limits and routing lists every stage (a gate has routing but no limits). Each choice but who decides at a gate (whose default is the owner) has a Default (or Not set) that removes the field. Each page opens with the file it writes, its facts and its save state: "N unsaved changes" with Discard and "Save as version N+1", or the version in use. A page that hides some stages still lists their errors, since they keep Save off. They share the editor's draft, check and save, so each save is the next pipeline version. |
| File, CLI and API | Every one of these pages ends with "The same page for an agent": File, CLI and API tabs that show the pipeline file's path in the store, the `pipeline show` and `pipeline save` commands and the routes (`GET` and `POST /api/pipeline`, `POST /api/pipeline/check`). Copy copies the tab shown. Storage adds the dashboard config file, `settings set store\|bulk PATH` and `POST /api/settings/roots`, since the folders are not part of the pipeline; its Bulk card also changes the default bulk root (`settings set bulk-root PATH`). |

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
| `board`, `optional` | `false` hides the stage on the board (the strips still count it); `true` lets an asset skip it. |

The board, the strips and the counts follow `id`, `label`, `kind`, `steps` and `board`. `tries`, `keep`, `on_pass`, `on_fail`, `cost_cap`, `optional`, `worker` and `model` are recorded with each version and not read by the runner yet.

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

```sh
uv run thurcast pipeline show            # the stages in use, the version and any problem
uv run thurcast pipeline save pipeline.json --base 3   # refused unless version 3 is the newest
uv run thurcast board show               # each stage's counts, and where each asset is
node core/src/cli.ts pipeline check pipeline.json
```

| Route | Does |
| --- | --- |
| `GET /p/<project>/api/pipeline` | The pipeline in use, where it comes from, its versions, its problems, the templates and every known batch stage. |
| `POST /p/<project>/api/pipeline` | `{ "pipeline": {...}, "base": N }` saves the next version; 400 with the errors when refused, 409 on a store the runner does not own, and 409 with `current` when version N is not the newest. |
| `POST /p/<project>/api/pipeline/check` | The problems of a pipeline, without saving it. |
| `GET /p/<project>/api/board` | Each stage's counts per state, each asset's stage, state and strip. |
