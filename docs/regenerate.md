# Regenerate an asset

`thurcast asset regenerate` makes a new version of an asset in one act. The steps of the version it starts from run again with their recorded settings, and only what you name changes. The old version stays as it is.

```sh
thurcast asset regenerate lantern --comment "the handle is too thick" --set picture.prompt+=", thin handle"
thurcast asset compare lantern
```

`--comment` is required. It is recorded with the new version and is never read as a setting. A setting changes only through these:

| Option | What changes |
| --- | --- |
| `--set STEP.KEY=VALUE` | one setting; the value is JSON, else text |
| `--set STEP.KEY+=TEXT` | text added at the end of a recorded text |
| `--new-seed` | every recorded whole-number seed takes the smallest seed no version of that step used |

`STEP` is the step's name or its label. `KEY` reaches inside a list or an object with dots: `views.draws.0.prompt`. `--from STEP` keeps the steps before it, and `--version N` starts from another version than the [current one](pipeline.md#the-current-version). `--dry-run` says the plan and the cost and queues nothing. A plan that would change nothing is refused.

## What happens to each step

| Answer | Meaning |
| --- | --- |
| runs again | with its recorded settings, placement and account, on the new results of the steps before it |
| kept | it comes before `--from`, or nothing changes in it; the new version points at the old result |
| not part of it | nothing that runs again uses it; it stays in the old version |
| waits | it needs a step that cannot run, or a choice the person makes among the new results |
| cannot be repeated | it was made outside Thurcast, the batch that defined it is no longer in the queue, or it is the one pick or texture an asset has |

After a step made outside, make the new file from the new picture and add it with `thurcast asset add-model ASSET MODEL.glb --still RENDER.png`. It joins the new version, because a step belongs to the version that made its input.

## Cost, runs and reviews

A new version is a batch like any other: the same holds, limits, agent cap and switches apply. One that rents is queued on hold, and the answer gives the expected cost, the limits and the commands that release and start it. A rented step keeps the GPU list and the limits of the batch that ran it. Any other version is queued and run at once, or waits when a run already works on the store.

Regenerating approves nothing. Each new result waits for its review as its gate says. When two batches put a gate on the same step, the stricter one holds. A kept step that had a gate must stay past it: sending it to redo holds the new version. One without a gate is checked only when the version is planned.

An asset with shape tries gets one texture job. While that texture stands, no other cutout seed or shape try can be picked and the texture is not repeated, so a new version stops before that pick. `--dry-run` says so before anything runs.

A picture that a 3D approval covers can be kept. The new batch then asks only for its checks, also when that 3D approval is taken back later.

Several assets take one comment and share one title. Assets with the same steps go in one batch, the others in a batch each.

## Requests

A person records a request on the asset page, with [Regenerate…](dashboard.md#regenerate), or with `POST /api/regenerate` and `"mode": "agent"`. It runs nothing. `thurcast status` and `thurcast asset requests` list the open ones. An agent answers with `thurcast asset regenerate --request ID`, plus the settings the words call for, or closes it with `thurcast asset request-dismiss ID --reason TEXT`. The modes `new-seed` and `settings` queue the new version directly. `POST /api/regenerate/dismiss` withdraws a request. An agent's call to either route is refused. `GET /api/regenerate/plan?assets=ASSET` gives the plan with every recorded setting.

Requests are in `_pipeline/regenerate-requests.json` ([store contract](store-contract.md)).
