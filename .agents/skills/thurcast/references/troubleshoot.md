# What is going on, and trying again

`thurcast status --text` answers in one go. Its headings:

| Heading | Meaning | What to do |
| --- | --- | --- |
| `running` | a stage runs now, on this machine or a rented one, since when and what it cost so far | wait; do not start another run |
| `waiting for you` | a decision of the person, with the command that records it | show the pictures, ask, then run that command |
| `waiting for an agent` | a gate the project lets an agent decide | judge it by the project's rules, then run that command |
| `waiting for a machine` | the provider has no machine of that type free; the run asks again by itself and nothing is charged | wait, or tell the person |
| `failed` | a stage ended with an error, or its check did not pass; the reason is on the next line | read it; fix the cause when it names one; then run the `next:` command |
| `ready to start` | a batch has jobs that can start | the `next:` command; while another run works there is none: wait for that run |
| `on hold` | a batch waits on something, named on the line | run the `next:` command when there is one |
| `stopped` | a person stopped the batch | `thurcast batch resume BATCH` only when asked |
| `refused` | the batch cannot run, or the provider refused its machine; the reason is on the line | report the reason; when its cause is gone, run the `next:` command |
| `machine up` | a rented machine exists and costs money | expected while its batch runs |
| `machine forgotten` | a rented machine whose batch no longer runs | tell the person at once |
| `spend` | rentals on or off, spent, ceiling, agent cap | quote it when asked what it cost |

Each batch line also counts its stages, as in `27 of 28 stages done, 1 failed`. `--json` gives the same facts with every field: `batches`, `running`, `waiting`, `failed`, `spend`, `problems`.

## Try again

- A failed stage or a batch the provider refused: `thurcast batch run BATCH` tries it again. Nothing already produced is redone: a job whose result exists is skipped.
- A batch the provider refused: `status` keeps the reason on its `refused` line. Report it in the person's words (no balance, no machine free, a key without permission), and try again only after the cause is gone.
- A stage that failed for its params: `thurcast batch rerun-params ASSET STAGE`, then `thurcast batch rerun ASSET STAGE --set key=value` ([stages.md](stages.md)).
- `the worker at http://127.0.0.1:8188 cannot be reached`: the image worker of this machine is not running. Tell the person; `docs/image-worker.md` in the repository says how it is started.

## More detail

- `thurcast run list` lists every asset with its runs, steps, preview rounds and designs.
- `thurcast run show ASSET` gives one asset's rounds, stages and reviews.
- `thurcast board show --text` gives the count per stage and where each asset is.
- `thurcast batch list --text` lists the queue.
