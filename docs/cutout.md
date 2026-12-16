# Cutout

Unit 5 of the [plan](plan.md#the-17-units), built in `core/src/stages/cutout/`: BiRefNet's ONNX export run through ONNX Runtime in the runner's own process. It takes images and writes, for each, the alpha matte and the cut-out image, with the stage's two automatic checks. It builds on the [runner](runner.md).

The Python stage `src/assetgen/stages/cutout.py` is untouched and still works; unit 16 removes it.

```text
concept/<name>.png ──► resize to 1024×1024 ──► BiRefNet (ONNX) ──► matte at the image's size ──► <name>.matte.png   grey, 8 bits
   (every PNG input)    bilinear, normalised     CPU or CUDA          bicubic                    ──► <name>.cutout.png  the image's RGB with the matte as alpha
                                                                            │
                                                                            └─► alpha coverage, stray islands ──► checks against the job's thresholds
```

## In a batch

```json
"workers": {
  "cutout": {
    "transport": { "kind": "in-process", "stage": "cutout" },
    "tool": { "name": "assetgen-cutout", "version": "1.0.0" },
    "image": null,
    "variants": { "default": { "min_vram_mib": 0 }, "cuda": { "min_vram_mib": 6000 } }
  }
},
"stages": [
  { "stage": "cutout", "worker": "cutout", "needs": ["concept"], "gate": "checks", "placement": "local",
    "params": { "variant": "cuda", "checks": { "min_alpha_coverage": 0.02, "max_stray_islands": 0 } } }
]
```

| Param | Meaning |
| --- | --- |
| `variant` | `default` runs on the CPU. A variant that declares VRAM, here `cuda`, runs on the GPU. |
| `checks` | The thresholds, below. Without it nothing is judged and the metrics are still recorded. |
| `model` | Another ONNX file in place of the pinned one: `name`, `url`, `revision`, `sha256` and `size`, the side in pixels of the model's square input, at most 4096. |

A param the stage does not know fails the job and names the field. Every PNG among the inputs is cut out; two inputs with the same file name fail the job.

## Execution providers

The stage never picks the GPU by itself. It asks ONNX Runtime for CUDA when the runner started the job as a GPU job, which means the runner holds the GPU lock and its probe found no other process on the card. Otherwise it asks for the CPU.

| Variant | Provider | Model file | When the card is busy |
| --- | --- | --- | --- |
| `default` | CPU | `onnx/model.onnx` (32-bit floats) | runs anyway |
| `cuda` | CUDA | `onnx/model_fp16.onnx` (16-bit floats) | the runner holds the job and `run` lists it as waiting |

- A CUDA job that cannot load CUDA fails. It never falls back to the CPU, so `metrics.execution_provider` is always what ran.
- The 32-bit file does not fit an 8 GB card: ONNX Runtime fails to allocate on the first image. The 16-bit file fits: on three synthetic images, the card's memory in use peaked at 4,967 MiB, of which 725 MiB belonged to other programs before the run. The GPU variant uses it and declares 6,000 MiB to leave room for larger convolution workspaces.
- onnxruntime-node 1.31.1 downloads its CUDA provider when it is installed. The provider links to the CUDA 13 runtime (`libcublas.so.13`, `libcublasLt.so.13`, `libcudart.so.13`, `libcurand.so.10`) and cuDNN 9. They must be on the loader path, for example through `LD_LIBRARY_PATH`. The CI installs with `ONNXRUNTIME_NODE_INSTALL=skip` and runs on the CPU.
- The session is made for one job and released when the job ends, so the card is free again when the lock is.

## The weights

| | |
| --- | --- |
| Source | `onnx-community/BiRefNet-ONNX` on Hugging Face, revision `534d3c82d3bb8b2f0867db6dfbc3a525b8e42f67` |
| Licence | MIT, as is BiRefNet itself (`ZhengPeng7/BiRefNet`) |
| `onnx/model.onnx` | sha256 `58f621f00f5d756097615970a88a791584600dcf7c45b18a0a6267535a1ebd3c`, 972,666,916 bytes |
| `onnx/model_fp16.onnx` | sha256 `3654c741eb80bd926ada8fed1713b506ccf8d30eb1f6487e87eb9f234f33df09`, 489,666,272 bytes |

`onnx/model.onnx` is byte for byte the file `BiRefNet-general-epoch_244.onnx` of the official release `v1` on GitHub: both have the same sha256, read on 16 December 2026. The Hugging Face copy is the one pinned because its URL names a revision; a release asset has no digest and can be replaced.

The file is downloaded on first use to `<cache>/models/<sha256>.onnx`, where `<cache>` is `ASSETGEN_CACHE`, else `$XDG_CACHE_HOME/assetgen`, else `~/.cache/assetgen`. A download whose sha256 is not the pinned one is refused and not kept, and one that receives no byte for 60 seconds fails the job. A partial file left by a killed runner is removed before the next download. The removal goes by process id, so runners that share a cache folder must share a host. The cached file is hashed again before every job. The first GPU job on a machine downloads while it holds the GPU lock. No weight is in the repository.

Provenance of a record: `model_revision` is `<repository>/<file>@<revision>`, `metrics.model_sha256` is the file's sha256, and `tool_versions` names `onnxruntime-node` and `fast-png`. For a `model` given in the params, the name and the revision are what the batch says; only the sha256 is checked.

The job key does not hash the pinned weights or the stage's code: it hashes the worker's `tool.version` from the batch. A change that moves the pin or changes the pixels a matte gets must come with a new `tool.version` in the batches, or the runner skips the jobs it already has.

## Checks

The matte is cut at alpha 128. Pixels at or above it are the silhouette; an island is a group of silhouette pixels that touch, diagonals included. The largest island is the subject and every other one is stray.

| Metric, per image | Meaning | Thresholds in `params.checks` |
| --- | --- | --- |
| `alpha_coverage` | the share of the image the silhouette covers, 0 to 1 | `min_alpha_coverage`, `max_alpha_coverage` |
| `stray_islands` | how many islands there are besides the subject | `max_stray_islands` |
| `largest_stray_island_pixels` | the size of the largest stray island | `max_stray_island_pixels` |
| `subject_box` | left, top, right and bottom of the silhouette, as the Python stage records it | none |
| `inference_ms`, `duration_ms` | the model's run, and the whole image from decoding to the two files written | none |

Each threshold given makes one check per image, recorded in the stage's `checks` with its value, its limit and a sentence. When one does not pass, the runner records the stage as `failed` with the sentences as its `error`, and keeps the outputs, the metrics and the checks in the record so the matte can be looked at. The stages after it wait, and `run` exits 1. A review entry does not lift a failed check: the way past it is a batch with other thresholds or params, which is a new job.

## Parity with the PyTorch stage

`core/scripts/cutout-parity.ts` runs the stage on a folder of images and compares each matte with a reference cut-out:

```sh
cd core
node scripts/cutout-parity.ts SAMPLE [--cuda]   # SAMPLE/<name>/concept.png and SAMPLE/<name>/cutout.png
```

It prints, per image, the mean and the worst per-pixel alpha difference (0 to 255), the silhouette overlap (intersection over union at alpha 128), the durations and the provider. With `--cuda` it takes the runner's GPU lock and refuses while another process uses the card.

The stage follows the Python stage step by step so the mattes can be compared: Pillow's bilinear filter into the model, alpha as `floor(255 × sigmoid)`, Pillow's bicubic filter back to the image's size. The resampler copies Pillow's arithmetic: fixed-point weights, and the side that shrinks resized first when the other grows. `core/test/stages/resample.test.ts` holds both filters to pixel values taken from Pillow 13.0.0.

## Rulings

| Question | Ruling | Why |
| --- | --- | --- |
| Which ONNX export | `onnx-community/BiRefNet-ONNX`, pinned by revision and by sha256. | It is the official release's file, at a URL that names a revision. |
| How a stage runs in the core's process | A third transport, `in-process`, that names a stage of `core/src/stages/`. A batch that names one the core does not have is refused. | The stage contract stays the same: a job in, a result out. |
| Who picks the execution provider | The runner: CUDA only for a job it started as a GPU job. The job picks with `params.variant`. | The stage cannot reach the card without the lock, and the variant is in the job key. |
| A busy card | The GPU job waits, as every GPU job does. A batch that must not wait uses the `default` variant. | One rule for the card. Falling back inside a job would record a provider the job did not ask for. |
| Which file on the GPU | The 16-bit one. | The 32-bit one does not fit 8 GB. |
| A failed check | The stage is `failed`, with its outputs kept. | A matte that fails must be seen to be judged, and the stages after it must not start. |
| The shape of a check | `name`, `passed`, `value`, `limit`, `message`, as the mesh checks of unit 7 report a verdict. | One shape for every automatic check when the two units meet. |
| Output names | `<name>.matte.png` and `<name>.cutout.png` for the input `<name>.png`. | One job cuts out every view of an asset. |
| PNG reading and writing | `fast-png` 8.0.0. | Unit 7 reads PNG with it; no native image library is needed. |

## Not built in this unit

- A session that stays loaded between jobs: each job hashes the cached file and loads the model again (the load alone took 5.1 to 6.9 s on an 8 GB GPU, on three synthetic images).
- A person's override of a failed check.
- A core-supplied version for an in-process stage, so the job key would follow the code without the batch's help.
- Trying a failed check again only when something changed: the next `run` runs the job again, as it does for every failed job.
- A tolerance test against PyTorch in the CI: it needs the weights. The parity script is the check, run by hand.
- Cutouts for a store the Python pipeline wrote: the runner does not write to such a store yet.
