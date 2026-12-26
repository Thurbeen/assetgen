# Adapter loop

An adapter loop trains an adapter, such as the [turn adapter](turn-adapter.md), in rounds. It keeps an adapter only when the round's evaluation wins, and gives the kept adapter to image jobs, pinned by its sha256. The code is in `core/src/adapters.ts`; the registry, `_pipeline/adapters.json`, follows `core/schemas/adapters.schema.json`.

```text
50 new approvals ──► round N queued (batch adapters-<loop>-N, asset <loop>-N)
                         │ trains and evaluates: same seeds, with and without the adapter, on the held-out set
                         ▼
                     verdict keep + evaluation against the baseline ──► kept: <loop>-N's .safetensors, by sha256
                     anything else ──────────────────────────────────► dropped: never given to a job
image stage with params.adapter = "<loop>" ──► input adapter/<loop>.safetensors = the kept file ──► job key holds its sha256
```

## Make a loop

```sh
node core/src/cli.ts adapters init turn round-template.json --every 50 --store ~/stores/meadow
node core/src/cli.ts adapters --store ~/stores/meadow
```

The template is the round's batch without `round` and `assets`. Its stage that writes a `.safetensors` output trains and evaluates in one job, as `turn-lora` does. Its params name the held-out set and the seed, so every round is judged the same way. Running `init` again replaces `every` and the template and keeps the rounds. `adapters` lists each loop's rounds, their state and sha256, and the kept adapter.

## Rounds

- Only approvals by a person count, never a [choice an agent made](pipeline.md#what-review-asks-for) nor a picture a 3D approval covers.
- Only approvals made after the loop exists count, once per asset, stage and round: approving the same record again adds nothing. An approval that later turns void still counts.
- With `every` at 50, the 50th new approval queues the next round. The round is a batch named `adapters-<loop>-N` for one asset `<loop>-N`, so it shows on the Activity page and the Pipeline page like any batch.
- A round stays `training` until its training record passes its stage's gate. Then it settles once: `keep` when the verdict starts with `keep` and the metrics hold an evaluation against the baseline, `drop` otherwise. A settled round never changes, so a redo of its training cannot swap the kept adapter.

## Image jobs

A stage whose params hold `adapter: "<loop>"` gets the output of the latest `keep` round as the input `adapter/<loop>.safetensors`, so its job key holds that adapter's hash. A stage that already ran stays done when a new adapter is kept; new stages and redos take it. With no kept adapter the stage runs without one. A kept file that changed on disk fails the job.

The drawing worker does not load this input yet, so `params.adapter` changes only the job key.
