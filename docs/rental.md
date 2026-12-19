# Rented GPUs

Unit 9 of the [plan](plan.md#the-17-units), built in `core/src/rental/`: the provider port and its RunPod adapter, the provisioner in the [runner](runner.md), the budget guard, the watchdog, the dry run and the utilisation record. It implements the rules of the [cloud](cloud.md) page.

Nothing was rented to build it. No account exists, no API key was asked for or read, and no request went to RunPod. The adapter is written against RunPod's published contract and tested against a fake provider that implements the same contract. Until the owner sets `rentals.enabled` and `rentals.ceiling`, the code builds no provider and has no URL to send a request to.

```sh
cd core
npm test    # includes test/rental/: the runner, the watchdog and the adapter against the fake provider
```

## Settings

The owner's settings for a store are in `_pipeline/settings.json` (`core/schemas/settings.schema.json`). A missing file means every default.

```json
{
  "version": 2,
  "rentals": {
    "enabled": true,
    "ceiling": 50,
    "minComputeShare": 0.6,
    "prices": { "NVIDIA GeForce RTX 4090": 0.89, "NVIDIA A40": 0.59, "NVIDIA L40S": 1.09 }
  }
}
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `rentals.enabled` | `false` | Nothing is rented unless this is `true`. |
| `rentals.ceiling` | none | The most the store may spend on rented instances, in USD, over its whole life. No instance is created without it. |
| `rentals.minComputeShare` | none | A batch whose compute share of its billed seconds is under this (0 to 1) opens a finding. Without it no finding is opened: the code holds no threshold of its own. |
| `rentals.idleWindowSeconds` | `0` | How long an instance with an empty queue is kept before it is deleted. |
| `rentals.startTimeoutSeconds` | `600` | How long a new instance may take before its worker answers. Past it the instance is deleted. |
| `rentals.maxInstanceSeconds` | none | The watchdog deletes an instance older than this even while its runner still runs. |
| `rentals.pollMs` | `1000` | How often a starting instance is asked for its state. |
| `rentals.baseUrl` | `https://api.runpod.io/v2` when rentals are enabled; nothing while they are disabled | The provider's API. The tests point it at the fake provider. |
| `rentals.prices` | none | The price table of a dry run: USD per hour for one GPU, by RunPod GPU type id. The example holds the prices the [cloud](cloud.md#provider-prices) page read on 15 December 2026. |

The API key is read from the `RUNPOD_API_KEY` environment variable, and only once rentals are enabled with a ceiling. When the variable is unset, the key comes from the OS keychain through libsecret (Linux) with `secret-tool lookup service assetsmith kind rental provider runpod`. A failed lookup or a missing `secret-tool` means no key. `ASSETSMITH_SECRET_TOOL` names another program in its place; the tests use it. One keychain entry serves every project. The [dashboard's Settings page](dashboard.md#settings) stores and removes that keychain entry, passing the key on stdin.

With rentals disabled, or with no ceiling, `assetsmith run` refuses a batch that has a rented stage and names the setting:

```text
refused  batch props-1: the batch places a stage on a rented GPU: rentals.enabled is not true in _pipeline/settings.json: nothing is rented until the owner enables it
```

## A rented stage

A stage with `"placement": "rented"` runs on a rented instance. Its worker needs a `rental` block in the [batch](runner.md#a-batch):

```json
"shape": {
  "transport": { "kind": "http", "url": "http://127.0.0.1:8188" },
  "tool": { "name": "shape", "version": "1.0.0" },
  "image": "sha256:<digest of the worker image>",
  "variants": { "default": { "min_vram_mib": 24000 } },
  "rental": {
    "image": "ghcr.io/thurbeen/assetsmith-shape@sha256:<digest>",
    "gpu_type": "NVIDIA GeForce RTX 4090",
    "port": 8188,
    "startup_seconds": 120,
    "seconds_per_job": 300,
    "volume": { "id": "<network volume id>", "path": "/weights" }
  }
}
```

- `transport` is how the same worker runs locally. On a rented instance the runner speaks the same HTTP job contract to the instance's port.
- `startup_seconds` and `seconds_per_job` are the estimates behind the projected cost. They are scenarios until measured runs replace them.
- Optional: `gpu_count` (1), `disk_gb`, `cloud` (`SECURE` or `COMMUNITY`), `volume` (the network volume that holds the weights), `env`, `poll_ms`.
- Rented stages of a batch that name the same worker share one instance and run back to back.

## What the runner does with a rented stage

```text
 run starts ──► a rented stage queued, or an instance with no deletion on record?
                ──► delete every instance of this store the provider still lists (the watchdog's sweep)
                         │
 rented job picked ──► every job of its stage queued? ── no ──► wait, create nothing
                         │ yes
                         ▼
                price of the GPU type ──► spent + projected over rentals.ceiling? ── yes ──► refuse, report what remains
                         │ no
                         ▼
                write the instance record ──► create the instance ──► wait until its worker answers
                         │
                         ▼
                run the batch's jobs on it, one after another, before any other job
                         │   each job: result ──► GET its outputs, check each sha256 ──► adopt them
                         ▼
                queue empty for rentals.idleWindowSeconds ──► delete the instance ──► batch record, finding
```

- **Whole batch first.** No instance is created for a rented stage while one of its jobs still waits on something other than the rented stages before it: a local stage, another worker, an approval. The stage's jobs are passed over, what feeds them runs first, and one instance then serves them all. When a stage of the worker waits on nothing but local stages and approvals, the worker's other rented stages wait with it, unless they feed it, so one instance serves the stages that become ready at different times. The rule is asked only before an instance is created: a live instance runs any job of its worker that can start. An asset whose earlier stage failed in this run is not waited for: the other assets go on without it. When a local stage sits between two rented stages of one worker, the instance is deleted while the local stage runs, and a second one is rented once the local stage has run for every asset. The same rule holds a rented stage until every approval it needs is in.
- **Budget guard.** Spend is every instance's seconds, from just before its creation to its deletion, times its listed price. An instance with no deletion on record counts up to now. Creation is refused when spent plus projected passes `rentals.ceiling`; projected is the price times `startup_seconds + jobs × seconds_per_job`. The refusal names the three amounts and how many jobs remain, the jobs stay `waiting`, and the run exits 1. The same check runs before each job with one job's projection. From the moment an instance answers, a timer set to the time the remaining budget buys at its price deletes it: a job running on it fails and the rest waits. The timer runs whatever the runner is doing, so with one live instance a job that hangs, an idle window or a long local job cannot spend past the ceiling. Each timer counts only its own instance's price: see the last limit under [Not built in this unit](#not-built-in-this-unit). An instance that is still starting when the ceiling is reached is deleted too.
- **Inputs go out before the job.** Before it posts a job to the instance, the runner sends each input the job names, `PUT /jobs/<job key>/inputs/<name>`, and checks the sha256 the worker answers against the one in the job. An input that arrives cut short, changed or not at all is sent again after a pause, three times in all; after that the job fails unposted and the error names the last problem. These transfers count in `transfers` too, and `progress.json` names the input on its way.
- **Outputs come back before anything else happens.** When a job on the instance answers ok, the runner asks the worker for each output its result names, `GET /jobs/<job key>/outputs/<path>`, and checks the bytes against the sha256 in the result. The bytes go to a `.part` file as they arrive and are hashed on the way, so no output is held whole in memory. Only a whole file is renamed into the job's `out/` folder, and from there it is adopted into the store as a local job's outputs are. A transfer that comes back cut short, changed or not at all is made again after a pause, three times in all, and the error names the last problem; after that the job fails and nothing of it is adopted. The instance record counts the files, the bytes and the retries in `transfers`, also those of a transfer the ceiling cut short, and the job's `progress.json` names the output on its way, so the dashboard shows both.
- **Deletion.** The instance is deleted as soon as no job of its batch can start, after `rentals.idleWindowSeconds`. The runner looks between jobs, so with a window above zero a local job that is running delays the deletion until it ends; the ceiling still holds. An instance the provider will not delete is reported, keeps counting as spend and makes the run exit 1.
- **A refusal by the provider** (no capacity, no balance) creates nothing. The runner still asks the provider for an instance of that name and deletes it, in case the creation went through after all.
- **A slow start** is waited for up to `rentals.startTimeoutSeconds` and counts as start-up seconds.
- **An interruption** (the instance stops, fails or is deleted under a job) fails the job it was running, deletes what is left of the instance and leaves the batch's other jobs waiting. The next `run` rents again. Jobs are found by their [key](runner.md#the-job-and-its-key), so only the lost job runs again. RunPod's current API has no spot instances; the same path covers any loss of the instance.
- **A stopped runner.** On `SIGINT`, `SIGTERM` or `SIGHUP`, `assetsmith run` deletes its instances before it ends and exits 1, also while an instance is still starting or being deleted. A second signal does not cut the deletion short. A runner killed outright leaves an instance behind; the next `run` deletes it before anything else, and so does the watchdog.
- **Local batches.** A run asks the provider nothing unless the queue holds a rented stage or an instance has no deletion on record.

The `run` report gains a `rentals` list: per batch and worker the last outcome (`drained`, `refused` or `interrupted`) and its reason, the jobs that remain, and the jobs that ran, the billed seconds and the cost summed over the instances the run rented for it.

## Events

The runner publishes an event each time a rented instance's record changes, in the same stream as its [stage and batch events](runner.md#events). The subject is the instance's name, so the events of one instance share it; the correlation is the batch name.

| Type | When |
| --- | --- |
| `assetsmith.rental.requested` | the record is written, before the provider is asked for an instance |
| `assetsmith.rental.starting` | the provider gave the instance an id |
| `assetsmith.rental.running` | the worker on the instance answers, and again after each job it runs |
| `assetsmith.rental.deleted` | the instance is deleted, by the runner or the watchdog |
| `assetsmith.rental.refused` | no instance was created; the subject is `<batch>/<worker>` |

| Data | Meaning |
| --- | --- |
| `batch`, `worker`, `stages` | what the instance serves |
| `state` | `requested`, `starting`, `running`, `deleted` or `refused` |
| `pod_id` | the provider's id of the instance; `null` until `starting` |
| `gpu_type`, `gpu_count` | the card asked for |
| `price_per_hour` | in US dollars, for every card of the instance |
| `cost` | what the instance has cost so far, in US dollars |
| `jobs` | the jobs the instance has run |
| `spent` | what every instance of the store has cost, in US dollars, this one included |
| `ceiling` | `rentals.ceiling` |
| `ended` | on `deleted`: `drained`, `budget`, `interrupted`, `stopped`, `start-timeout` or `watchdog` |
| `reason` | on `refused`: why no instance was created |

A refused event has no `pod_id`, `price_per_hour`, `cost` or `jobs`. The events of `assetsmith rentals watchdog` are not published: it runs outside the runner.

## The watchdog

```sh
node src/cli.ts rentals watchdog --store ~/assets   # run it from a timer
node src/cli.ts rentals --store ~/assets            # spent, ceiling, and instances with no deletion on record
```

Every instance is named `assetsmith-<store id>-<batch>-<worker>-<time>`, and its record is written before the provider is asked to create it. The store id is 12 random hex digits kept in `_pipeline/store.json`, written by `assetsmith init` or at the first rental, so it follows the store when its folder moves and two stores at the same path on two machines do not share it. A copy of the store does share it: a watchdog run on the copy deletes the original's instance, which costs the job it was running. The watchdog lists the provider's instances and looks only at the ones whose name starts with this store's prefix or that an open record names. It deletes one when:

- no runner is working on the store, so the batch that created it is over;
- its batch is not `running`, or no record names it;
- it is older than `rentals.maxInstanceSeconds`, which also covers a runner that hangs.

A record is closed only when its instance was deleted or the provider no longer lists it. A record the provider never gave an id, and lists nothing for, is closed at no cost. An instance that turns up after its record was closed is deleted, and the record then counts it up to that moment.

It exits 1 when an instance could not be deleted, and when rentals are enabled but the provider could not be asked, for example with no `RUNPOD_API_KEY`. With rentals disabled and no open record it has nothing to do and exits 0.

## The dry run

```sh
node src/cli.ts run --dry-run --store ~/assets [--batch NAME]
```

```text
batch props-1, worker shape: would create 1 instance with 1 × NVIDIA GeForce RTX 4090 (image ghcr.io/…) for 3 jobs of shape: 60 s start-up + 3 × 300 s = 960 s at 1 × $0.89 per hour = $0.2373
projected $0.2373 in all; $0.0000 spent so far of a ceiling of $50.0000
dry run: nothing was created and no job ran
```

A dry run reads prices from `rentals.prices` and asks the provider nothing, so it works with rentals disabled; it then adds the reason a run would refuse the batch. A GPU type the table does not list is an error that names it.

## The utilisation record

A worker reports what the GPU did in its result, as `gpu_samples` (`core/schemas/job-result.schema.json`): one sample per second with `seconds` (the time it covers), `util` (percent), `memory_mib` and `phase` (`load`, `compute` or `io`).

When an instance is deleted the runner writes `_pipeline/rentals/batches/<batch>.json` with the split of the batch's billed seconds:

| Part | Seconds |
| --- | --- |
| `startup` | from just before the creation until the worker first answers |
| `model_load` | the `load` samples |
| `compute` | the `compute` samples, each weighted by its utilisation |
| `waiting` | the `io` samples, and the unused part of each `compute` sample |
| `idle` | the rest: between jobs, and after the last job until the deletion |

`compute_share` is compute over billed seconds. When it is under `rentals.minComputeShare`, the runner opens the finding `rental-compute-share-<batch>` in `_pipeline/findings.json`, with the split in its text. A later rental of the same batch updates the text and keeps the status a person gave the finding.

## The provider port and the RunPod adapter

`core/src/rental/provider.ts` is the port: create an instance, get one, list them, delete one, and the price of a GPU type. `core/src/rental/runpod.ts` is the one adapter.

| Port | RunPod REST API v2 |
| --- | --- |
| create | `POST /v2/pods` with `name`, `image`, `gpu.id`, `gpu.count`, `ports: ["<port>/tcp"]`, and `cloud`, `disk`, `env`, `mounts.network` when set; answers 201 with the Pod |
| get | `GET /v2/pods/{id}`; 404 means it is gone. The worker's address is `runtime.ports[]`: `http://<ip>:<public>` for the `private` port |
| list | `GET /v2/pods?limit=&cursor=`, following `pagination.nextCursor` |
| delete | `DELETE /v2/pods/{id}`; 204, and 404 counts as deleted |
| price | `GET /v2/catalog/gpus/{id}`: `price.secure` or `price.community`, USD per hour for one GPU |

Pod status maps to the port's: `PROVISIONING` and `STARTING` are starting, `RUNNING` is running, `EXITED` is stopped, `ERROR` is failed, `TERMINATED` is deleted. Every answer is validated before it is used. In a list, a pod that is not the published shape is kept by its id and name with the status failed, so someone else's pod cannot break the watchdog. Requests carry `Authorization: Bearer <key>`.

`core/test/rental/fake-provider.ts` serves the same five endpoints, with the same status codes, problem bodies and pagination, and a worker per instance. A test can make it refuse a creation, start slowly or never, interrupt an instance under a job, and refuse a deletion.

## Rulings

Decisions this unit took, each open to a reviewer:

| Question | Ruling | Why |
| --- | --- | --- |
| Which RunPod API | REST API v2, base `https://api.runpod.io/v2`, OpenAPI `info.version` 2.0.0, read on 16 December 2026 from `docs.runpod.io/api-reference-v2/` (overview, create-a-pod, list-pods, get-a-pod, terminate-a-pod, catalog/list-gpu-types, catalog/get-a-gpu-type, migrate-from-v1) and `docs.runpod.io/references/gpu-types`. | The migration page says v1 was retired on 15 November 2026. Only the documentation host was read; the API host was never contacted. |
| How the runner reaches the worker on an instance | The pod's direct TCP mapping in `runtime.ports`. | The fields are in the published schema. That `ip:public` maps to the `private` port is read from the docs' example, not from a sentence; the first real run must confirm it. |
| Interruption without spot instances | Any state other than starting or running, a 404, or a worker that stops answering on a running instance. | v2 lists spot Pods as removed, so there is no interruption notice to read. |
| Where the price comes from | A real run asks the provider's catalogue and then records the Pod's own `cost`. A dry run reads `rentals.prices`. | The dry run must work with no account. No price is written in the code, where it would go stale unseen. |
| Where the API key comes from | The `RUNPOD_API_KEY` environment variable, read only once rentals are enabled with a ceiling. | A key does not belong in the store. No key exists yet. |
| The projected seconds | `startup_seconds` and `seconds_per_job` on the worker's `rental` block. | Nothing is measured yet; the batch states its scenario and the record shows what happened. |
| Scope of the ceiling | Every instance the store ever rented. | It is the owner's one number for the bake-off and the first pass. |
| "Older than the batch that created it" | The batch is not running, or no runner holds the store. `rentals.maxInstanceSeconds` adds an age limit. | A runner that is alive and working must not lose its instance; a hung one is caught by the age limit. |
| What a rented batch does while rentals are disabled | `queue add` accepts it; `run` refuses it and names the setting. | The owner can queue a batch and dry-run it before enabling rentals. Unit 2 refused it at `queue add`. |
| A finding about a batch | `asset` is now optional in a finding, `batch` is added, and `runner` is a source. | The finding schema had no place for one. |
| How a sample becomes seconds | Each sample carries the `seconds` it covers. | A worker samples every second; the fake reports shorter samples so the tests run in real time. |

## Not built in this unit

- Authentication and TLS between the runner and the worker on the instance.
- `auto` placement that rents: `auto` still places a job on the local card or fails it.
- A time limit per job. A job that hangs on a rented instance is stopped when the ceiling is reached, or earlier by the watchdog with `rentals.maxInstanceSeconds`.
- A retry when the provider or the worker cannot be reached once: one failed request and one failed probe count as an interruption.
- A check that `rentals.baseUrl` is RunPod's: the API key is sent to whatever URL the owner sets there.
- Running local jobs while a rented instance works: the runner runs one job at a time.
- Choosing the cheapest card from measured runs.
- A dry run that counts the two start-ups of a local stage between two rented stages: it projects one instance per worker.
- One instance for a worker whose stage waits on another rented worker: a worker with a rented stage that needs nothing and another fed by a stage of a second rented worker rents for the first at once and may rent again for the second. Holding the first back could leave both workers waiting on each other.
- One timer for several instances: each instance's timer counts its own price, so two instances kept alive together by an idle window can pass the ceiling by what the other spends meanwhile.
