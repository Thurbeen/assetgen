# Adapter loop

Unit W9 of the four-lane workflow. An adapter loop trains an adapter, such as the [turn adapter](turn-adapter.md), in rounds. It keeps an adapter only when the round's evaluation wins, and it gives the kept adapter to image jobs, pinned by its sha256. The code is in `core/src/adapters.ts`.

```text
50 new approvals ──► round N queued (batch adapters-<loop>-N, asset <loop>-N)
                         │ trains and evaluates: same seeds, with and without the adapter, on the held-out set
                         ▼
                     verdict keep + evaluation against the baseline ──► kept: <loop>-N's .safetensors, by sha256
                     anything else ──────────────────────────────────► dropped: never given to a job
image stage with params.adapter = "<loop>" ──► input adapter/<loop>.safetensors = the kept file ──► job key holds its sha256
```

## The registry

`_pipeline/adapters.json` (schema `adapters`) holds one entry per loop:

| Field | What it holds |
| --- | --- |
| `every` | New approvals that queue the next round. Default 50. |
| `template` | The round's batch without `round` and `assets`. Its stage that writes a `.safetensors` output trains and evaluates in one job, as `turn-lora` does after `turn-dataset`; its record's metrics decide the round. Its params name the held-out set and the seed, so every round is judged on the same held-out set with the same seeds. |
| `approvals_counted` | Approved stage records counted when the last round was queued, or when the loop was made. Approvals from before the loop do not count. |
| `rounds` | One record per queued round: `round`, `batch`, `asset`, `queued_at` and `approvals`. Once its training record has passed its stage's gate, the runner settles it before it plans: `state` (`keep` or `drop`), `sha256` of the adapter and `verdict`. A settled round never changes, so a redo of its training cannot swap the kept adapter. |

```sh
node core/src/cli.ts adapters init turn round-template.json --every 50 --store ~/stores/meadow
node core/src/cli.ts adapters --store ~/stores/meadow
```

`adapters init` validates the template as a batch and makes the loop. Run again, it replaces `every` and the template and keeps the rounds. `adapters` lists each loop's rounds, their state and sha256, and the kept adapter.

## Rounds

An approval counts once per asset, stage and round: approving the same record again adds nothing. Each approval goes through `recordReview` (the dashboard, `gate-2 approve` and `winner approve`). After an approval is written, every loop with at least `every` new approvals queues its next round. If a batch of that name is already in the queue, the round counts as queued and the approval still succeeds. An approval that later turns void, or is followed by a redo, still counts, and so does an approval of a round's own training stage. So with `every` at 50, the 50th new approval queues round 1 and the 49th does not. Round N is a batch named `adapters-<loop>-N`, whatever the template's own name, for one asset, `<loop>-N` of kind `adapter`. Each round has its own asset, so its job keys differ from those of earlier rounds even when its params do not. The round runs like any batch, so its training shows on the Runs page with its progress, loss, samples, evaluation and verdict (see [steps](steps.md#plug-in-a-new-step)).

Until it is settled, a round's state comes from the manifest of its asset:

| State | When |
| --- | --- |
| `training` | No record of the round that writes a `.safetensors` has passed its stage's gate yet: `checked` for a `checks` gate, `approved` for an `owner` gate. A failed check or an approval still to come keeps the round here. |
| `keep` | The record's `metrics.verdict` starts with `keep`, and `metrics.evaluation` maps each measure to its `baseline` and `candidate`. The worker drew both with the same seeds. |
| `drop` | Any other verdict, or no evaluation against the baseline. |

The round also reports the adapter's sha256 (from the manifest), the verdict, `metrics.settings.seed` and the held-out files of `metrics.dataset.files`.

## Image jobs

A stage whose params hold `adapter: "<loop>"` gets the loop's kept adapter as the input `adapter/<loop>.safetensors`: the output of the latest round whose state is `keep`. The input carries the file's sha256, so the job key holds the hash of the adapter the job ran with. A stage that already ran, with another adapter or with none, stays done when a new adapter is kept: queued and approved work is not reopened. New stages, and redos, take the kept adapter. A round that loses leaves the kept adapter as it was. A dropped adapter is never given to a job. With no kept adapter the stage runs without one, and its key holds no adapter. The runner checks the input's sha256 before every job, so a kept adapter that changed on disk fails the job instead of loading.

The klein worker does not load the input yet. `Flux2Klein.use_adapter` exists, but a stage still has to call it. Until then, `params.adapter` changes only the job key.

## Dashboard

The workflow view's adapter lane lists each loop: the kept round and its hash, how many of `every` approvals the next round still needs, and each round with its state, linked to its training run.
