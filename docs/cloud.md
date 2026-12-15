# Cloud GPUs

Provider prices, what a pass costs by arithmetic, and the rules that keep a rented GPU busy. Nothing is rented or bought and no account exists. The owner chose RunPod, with rentals disabled until they enable them; see [decisions](decisions.md#what-the-owner-decided).

## Provider prices

Read from each provider's public page or API on 15 December 2026, in USD. No account was created.

| Provider | 24 GB / hour | 48 GB / hour | H100 / hour | Billing | Weights storage, 100 GB / month | Egress | Fit |
| --- | ---: | ---: | ---: | --- | --- | --- | --- |
| **RunPod Pods** | 4090 $0.89 | A40 $0.59, L40S $1.09 | $2.89 | per second | $7 to $9 (two pages disagree) | free | Plain containers and a REST API the runner can drive. EU regions and spot pricing not confirmed. |
| RunPod Serverless | $0.75 to $1.34 | $1.22 to $1.89 | $5.89 | per second | same | free | Scales to zero by itself, at 1.3 to 1.7 times the Pod price. A volume pins one data centre. |
| Vast.ai | 4090 $0.47, interruptible $0.33 | L40S $0.71, interruptible $0.41 | $3.41 | per second | set by each host | set by each host | Cheapest. Hosts vary, weights are re-pulled, no caching guarantee. Medians from a live snapshot. |
| Modal | L4 $0.74 | L40S $1.99 | $4.29 | per second | free up to 1 TiB | $0.04 / GiB after 1 TiB | Best scale-to-zero, but functions must be defined in Python. Non-preemptible is 3 times the price. |
| Salad | 4090 $0.16 to $0.44 | none | none | per second | not published | not published | Consumer machines, 32 GB at most, preemptible. Start-up is free. |
| Nebius (EU) | none | L40S $1.55, preemptible $0.74 | $4.50 | not stated | $1.47 object, $8 file | free | Plain VMs: the runner boots and deletes them. |
| Scaleway (Paris) | L4 about €0.75 | L40S about €1.40 | about €2.73 | per minute | not seen | not seen | Billed in EUR from France. Prices unverified: the site refused automated reads. |
| Hetzner GEX45 | €214 / month, €209 setup | | | monthly | included | included | Only pays under sustained use; 24 GB. |

## Cost per asset and per batch

This table is arithmetic from the published prices above, not measurements: cost = price per hour ÷ 3600 × GPU-seconds per asset. The seconds are scenarios. The only published figure is TRELLIS.2 at 3 to 60 s per shape on an H100; texture generation and slower GPUs are unknown until the bake-off. Cold start, idle time and failed jobs are not included.

| GPU | $ / hour | 120 s per asset | 300 s per asset | 600 s per asset | 128 assets at 300 s | 128 assets at 600 s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| RunPod Pod, A40 48 GB | 0.59 | $0.020 | $0.049 | $0.098 | $6.29 | $12.59 |
| RunPod Pod, RTX 4090 24 GB | 0.89 | $0.030 | $0.074 | $0.148 | $9.49 | $18.99 |
| RunPod Pod, L40S 48 GB | 1.09 | $0.036 | $0.091 | $0.182 | $11.63 | $23.25 |
| RunPod Pod, H100 | 2.89 | $0.096 | $0.241 | $0.482 | $30.83 | $61.65 |
| RunPod Serverless, L40S tier | 1.89 | $0.063 | $0.158 | $0.315 | $20.16 | $40.32 |
| Vast.ai L40S, interruptible median | 0.413 | $0.014 | $0.034 | $0.069 | $4.41 | $8.81 |
| Modal L40S, preemptible | 1.991 | $0.066 | $0.166 | $0.332 | $21.24 | $42.47 |

Hosted baseline with no infrastructure: fal.ai lists TRELLIS.2 at $0.05 per unit, so $6.40 for 128 shapes. Pixal3D multi-view was not found hosted.

The conclusion from the arithmetic: GPU rental for the whole 3D set costs tens of dollars per pass even with several redo rounds. So the provider should be chosen for control and reliability, and the money risk is an instance left running, not the price per hour.

## Keeping it cheap and fast

- **Batch by stage, not by asset.** One model load serves every queued asset. This is what took concepts from 36.6 to 292.4 images per hour on the 2080.
- **Both placements for every GPU stage.** Concept, views and cutout run on the 2080 or on a rented GPU from the same image; only the quantisation settings differ (klein 4B needs about 13 GB unquantised, so a rented 24 GB card runs it without the 8 GB tricks). Shape and texture run on either too: the published models ask for 24 GB or more at full precision, so on the 2080 they need a quantised variant (unverified), and a larger local card later needs no change to the pipeline. Blender, mesh work and Godot need no GPU and stay local. The runner holds one lock on the 2080 so stages never fight over 8 GB.
- **Renting as a temporary burst.** A batch can be sent to a stronger rented GPU for one run, for example to clear a backlog of redraws, and the next batch goes back to the 2080. One thing changes with the card: the same seed gives a different image at full precision than with 8 GB quantisation. So the variant is recorded in provenance, and a rerun of an asset stays on the variant that made its approved round. Approved images are never affected, since approval is tied to file hashes.
- **What renting the image stages costs.** Same arithmetic, scenario not measurement: at 30 GPU-seconds per asset for concept and views, an RTX 4090 Pod at $0.89 per hour is $0.0074 per asset, or $4.31 for all 581 assets.
- **Scale to zero by deletion.** The runner creates an instance when a cloud stage has a queue, drains it, and deletes the instance after a short idle window. No warm pool by default. The idle window is a setting, zero for rented GPUs unless the owner raises it.
- **Weights on a volume, code in the image.** Model weights live on a network volume or object storage next to the GPU, so an instance start does not download them again.
- **Interruptible is safe.** Jobs are keyed by content hash and write to new rounds, so an interruption loses one job and a restart repeats nothing.
- **A hard ceiling.** The runner tracks spend from instance seconds times the listed price and refuses to create an instance once spent plus projected passes the ceiling the owner sets. A watchdog deletes any instance older than the batch that created it.
- **Order of work.** The owner's redo comments first, then stages that unblock a human gate, then new assets.

## Using all of a rented GPU

A rented GPU is billed by the second whether it computes or waits, so the rule is that it never waits. Every rented run is measured, and the design removes each cause of waiting.

| Where billed seconds are lost | How the design removes it |
| --- | --- |
| The instance exists before work is ready | The runner creates an instance only once the whole batch is queued, with inputs prepared locally and already uploaded. |
| Downloading weights and loading the model | Weights sit on a volume next to the GPU; the model loads once per batch, and stages that share a model run back to back. |
| The GPU waits on the CPU or the network | Inputs are prefetched and decoded ahead of the GPU loop; mesh extraction, encoding, hashing and upload run in parallel behind it. The CPU and disk of the instance are sized so they are not the limit. |
| Memory or compute left unused | Batch size fills the card's memory where the model allows it. Where one model leaves room, a second worker shares the card (shape and texture together, or two copies). |
| A card larger than the job can saturate | The runner picks the cheapest card on which the job runs saturated, from measured runs. The number being minimised is cost per asset; utilisation is how we find the waste. |
| Idle after the last job | The instance is deleted when the queue empties. The idle window defaults to zero for rented GPUs. |

**Measured on every run.** The worker samples GPU utilisation and memory every second. The runner stores, per batch, how the billed seconds split: start-up, model load, compute, waiting on input or output, idle. The dashboard shows that split and the resulting cost per asset. A batch whose compute share falls under the threshold the owner sets opens a finding, so a regression is visible the day it happens.

Two limits:

- Start-up and model load are billed and cannot be zero. So the target is every second after load, and long batches that make the load a small share.
- Batching several images into one denoising pass was rejected on the 2080 because it changed every output. Whether per-image noise generators keep outputs identical in a batch is to be verified before it is used.
