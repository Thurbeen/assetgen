# Pipeline

A project's pipeline is its list of stages, left to right. The board draws one column per stage, every asset row gets a strip with one cell per stage, and the counts on every surface are counted per stage from the same list. Nothing about a stage is fixed: its name, its kind, the batch stages it covers, where they run, its limits and where an asset goes next are all settings.

| What | Where |
| --- | --- |
| Fields and their meaning | `core/src/schema/pipeline.ts`, written to [`core/schemas/project.schema.json`](../core/schemas/project.schema.json) (`pipeline`) and [`pipeline-versions.schema.json`](../core/schemas/pipeline-versions.schema.json) |
| Checks, versions and the board | `core/src/pipeline.ts` |
| The editor | Settings › Pipeline in the dashboard (`/p/<project>/settings/pipeline`): a stage list you reorder by drag or arrow buttons, and a form grouped as What, Where it runs, Who checks, Where outputs go and a folded Advanced. A store the runner does not own is read-only there. "Copy as command" shows the `pipeline save` an agent would run. |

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
| `id`, `label` | The column's id and the name every surface shows. |
| `kind` | `run`: a worker does it. `gate`: someone decides before assets go on. `agent`: an agent does it. |
| `steps` | The batch stages it covers, in order. A gate lists the stages whose owner approval it is. A batch stage belongs to one run or agent stage only. |
| `step_kind` | What kind of step it is: `image-generator`, `3d-generator`, `texture-generator`, `cutout`, `retopology`, `bake`, `rig` or `review`. A gate is a `review`. Each kind has its own icon on every surface that shows the stage. |
| `place`, `gpu`, `worker`, `model` | Its compute: `local-gpu` (with `gpu`, the local GPU's name), `rented-gpu`, `local-cpu` or `any`; and what runs it. Choosing `rented-gpu` rents nothing until renting is set up. |
| `storage` | The storage root its outputs go to: `store` (the project's store) or `bulk` (its bulk folder), as Settings edits them. |
| `decides`, `reviews` | A gate's decider: `owner` or `editor` is a human gate, `agent` is not. `reviews` says what the decider looks at. |
| `input`, `output` | What it takes in and hands on. `asset list` is what the first stage gets. |
| `tries`, `keep`, `parallel`, `timeout_min`, `cost_cap` | Tries per asset, how many it keeps, jobs at once, minutes per job, dollars per asset. |
| `on_pass`, `on_fail` | Where an asset goes after it: `next`, `done` or a stage id; and `retry-once`, `retry-3`, `back`, `block` or `skip`. |
| `board`, `optional` | `false` hides the column (the strips still count it); `true` lets an asset skip it. |

The board, the strips and the counts follow `id`, `label`, `kind`, `steps` and `board` now. The run settings (`place` to `optional`) are recorded with each version for the start dialog and the batches it builds; until those read them, a batch's own file still decides how its jobs run.

## Icons

The step kinds and the gate map to their icons in one table, `STAGE_ICONS` in `dashboard/web/icons.ts`; a new kind needs one line there and one in `STEP_KINDS`. The icons come from [Lucide](https://lucide.dev) (`lucide-static`, ISC licence, copied to `dist/icons.LICENSE.txt`). The build inlines only the icons it uses, and they draw in `currentColor`, so they take the state colour of what holds them.

## Which pipeline is in use

1. The newest version saved in the store, `_pipeline/pipeline.json`.
2. Else the project config's `pipeline`.
3. Else one made from the project config's `workflow`: each lane becomes a run stage, and each gate follows the last lane it guards.
4. Else the default: Previews, Gate 1: pick a design, Batch A: concept and views, Cutout, Gate 2: approve views, Batch B: shape and texture, Finish: retopology, bake, rig. Adapter training is not a stage.

## Checks

A pipeline is refused when it has no stage, an id is used twice, a stage runs no step, a batch stage is run by two stages, a gate guards a step no stage before it runs, a stage keeps more tries than it makes, or `on_pass` names no stage. A stage that needs an `input` no earlier stage hands on, or a gate given run settings, is a warning: the editor shows it on the stage and saves anyway.

## Versions

Each save appends a version to `_pipeline/pipeline.json` and never edits an earlier one. Assets keep the results they already have; the board places them on the new columns at once. Only a runner store is written: a store the runner does not own is read-only here, and its pipeline comes from the project config.

## From the command line and the API

```sh
uv run assetsmith pipeline show            # the stages in use, the version and any problem
uv run assetsmith pipeline save pipeline.json
uv run assetsmith board show               # each stage's counts, and where each asset is
node core/src/cli.ts pipeline check pipeline.json
```

| Route | Does |
| --- | --- |
| `GET /p/<project>/api/pipeline` | The pipeline in use, where it comes from, its versions, its problems, the templates and every known batch stage. |
| `POST /p/<project>/api/pipeline` | `{ "pipeline": {...} }` saves the next version; 400 with the errors when refused, 409 on a store the runner does not own. |
| `POST /p/<project>/api/pipeline/check` | The problems of a pipeline, without saving it. |
| `GET /p/<project>/api/board` | Each column's counts per state, each asset's column, state and strip. |
