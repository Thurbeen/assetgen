# Cutout

The cutout stage runs BiRefNet's ONNX export through ONNX Runtime in the [runner](runner.md)'s own process. For each PNG input `<name>.png` it writes the alpha matte `<name>.matte.png` and the cut-out image `<name>.cutout.png`, and records two automatic checks. The code is in `core/src/stages/cutout/`.

## In a batch

```json
"workers": {
  "cutout": {
    "transport": { "kind": "in-process", "stage": "cutout" },
    "tool": { "name": "assetsmith-cutout", "version": "1.0.0" },
    "image": null,
    "variants": { "default": { "min_vram_mib": 0 }, "cuda": { "min_vram_mib": 6000 } }
  }
},
"stages": [
  { "stage": "cutout", "worker": "cutout", "needs": ["concept"], "gate": "checks", "placement": "local",
    "params": { "variant": "cuda", "checks": { "min_alpha_coverage": 0.02, "max_stray_islands": 0 } } }
]
```

`params.model` replaces the pinned ONNX file; its fields are in `core/src/stages/cutout/model.ts`.

**Bump `tool.version` when the pin or the matte changes.** The job key hashes the worker's `tool.version` from the batch, not the weights or the stage's code. Without a new version the runner skips the jobs it already has.

## CPU or GPU

| Variant | Provider | Model file | When the card is busy |
| --- | --- | --- | --- |
| `default` | CPU | `onnx/model.onnx` (fp32) | runs anyway |
| `cuda` | CUDA | `onnx/model_fp16.onnx` (fp16) | the runner holds the job and `run` lists it as waiting |

- The stage asks for CUDA only when the runner started it as a GPU job, holding the GPU lock. A CUDA job that cannot load CUDA fails; it never falls back to the CPU.
- The fp32 file does not fit an 8 GB card. The fp16 file does, with room to spare under the declared 6000 MiB.
- onnxruntime-node downloads its CUDA provider on install. The provider needs the CUDA 13 runtime (`libcublas.so.13`, `libcublasLt.so.13`, `libcudart.so.13`, `libcurand.so.10`) and cuDNN 9 on the loader path, for example through `LD_LIBRARY_PATH`. CI installs with `ONNXRUNTIME_NODE_INSTALL=skip` and runs on the CPU.

## The weights

The weights come from `onnx-community/BiRefNet-ONNX` on Hugging Face, MIT like BiRefNet itself, pinned by revision and sha256 in `core/src/stages/cutout/model.ts`. Its `onnx/model.onnx` is the same file as the official GitHub release's, but only the Hugging Face URL names a revision. No weight is in the repository.

The file is downloaded on first use to `<cache>/models/<sha256>.onnx`, where `<cache>` is `$ASSETSMITH_CACHE`, else `$XDG_CACHE_HOME/assetsmith`, else `~/.cache/assetsmith`. A download with the wrong sha256 is refused, and one that receives no byte for 60 seconds fails the job. A partial download is cleaned up by process id, so runners that share a cache folder must share a host. The first GPU job on a machine downloads while it holds the GPU lock.

## Checks

The matte is cut at alpha 128. The largest group of touching pixels, diagonals included, is the subject; every other group is a stray island.

| Metric, per image | Thresholds in `params.checks` |
| --- | --- |
| `alpha_coverage`: the share of the image the silhouette covers, 0 to 1 | `min_alpha_coverage`, `max_alpha_coverage` |
| `stray_islands`: islands besides the subject | `max_stray_islands` |
| `largest_stray_island_pixels` | `max_stray_island_pixels` |

Without `checks` nothing is judged and the metrics are still recorded. A check that fails opens a finding and the stage stays `produced` ([stage states](runner.md#stage-states)): the matte stays to be looked at and later stages wait until an owner approves it or asks for a redo.

## Parity with the PyTorch stage

`core/scripts/cutout-parity.ts` compares the stage's mattes with reference cut-outs. It needs the weights, so CI does not run it.

```sh
cd core
node scripts/cutout-parity.ts SAMPLE [--cuda]   # SAMPLE/<name>/concept.png and SAMPLE/<name>/cutout.png
```

It prints, per image, the mean and worst alpha difference, the silhouette overlap, the durations and the provider. With `--cuda` it takes the GPU lock and refuses while another process uses the card.
