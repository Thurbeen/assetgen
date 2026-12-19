# Turn adapter

Part of unit 17 of the [plan](plan.md#the-17-units). The edit mode of FLUX.2 klein often returns the front again when it is asked to turn the subject to its back, left or right. A turn adapter is a LoRA, trained on approved front and view pairs, that teaches the turn. Two stages of the klein worker build it, behind the [runner](runner.md)'s subprocess transport, so a training run is a batch like any other and its steps show on the dashboard (see [steps](steps.md) when unit 3 lands).

```text
approved fronts and views ──► turn-dataset ──► pairs.json, evaluate.json, pairs/, eval/
 (read-only, any store                              │
  in the store contract)                            ▼
                               turn-lora: QLoRA on klein base 4B ──► adapter.safetensors
                                    │ progress.json every 10 steps    samples/step-N.png
                                    ▼
                               evaluate on base 4B, same seeds, with and without the adapter
                                    ──► evaluation, verdict, adapter_sha256
```

The code is in `workers/klein/assetgen_klein/turns/`; `workers/klein/turns.py` is the command the batch names.

## turn-dataset

It reads a store and its approvals file and writes nothing there. For each asset, the latest approvals entry counts. An approved asset whose entry also approves the front gives one pair per side that the entry approved and the store holds: `<asset>/concept/<round>/concept.png` as the source, `<asset>/views/<round>/concept_<side>.png` as the target.

| Param | What it holds |
| --- | --- |
| `store`, `approvals` | Paths to the store and its approvals file. |
| `profile` | The turn profile itself, inline, so that changing it changes the job key. |
| `held_out` | Asset ids whose pairs are marked `held_out`: never trained on, used to judge. |
| `synthetic` | Rendered pairs to add, such as turntable renders of a project's own models: `[{ "id", "kind", "prompt", "files": { "front" \| "<side>": { "path", "sha256" } } }]`. The sha256 makes the job key follow the files; a file that no longer matches fails the job. `front` is required. An id is lower-case letters, digits, dots, dashes and underscores, given once, and must not name an asset of the approvals file or a held-out asset; a render of the same model under another id cannot be caught, so keep renders of held-out and evaluated assets out. Their pairs are marked `synthetic`, sit under `synthetic/<id>/`, are always trained on, and get captions from the same profile; `pose_breaks` does not apply to them. |
| `evaluate` | Assets whose front is drawn turned, with and without the adapter: an id with an approvals entry, or `{ "asset", "round" }`. An asset with trained pairs is refused: the adapter has seen its turns. |

The turn profile belongs to one project and stays outside the repository. A made-up one:

```json
{
  "sides": {
    "back": "Turn it around to its back.",
    "left": "Turn it so its nose points left.",
    "right": "Turn it so its nose points right."
  },
  "consistency": "Keep every part as drawn.",
  "front_phrases": ["facing the viewer"],
  "poses": { "hero": "It keeps a neutral A pose, arms clear of the body, legs apart, hands open." },
  "pose_of": { "golem": "" },
  "pose_breaks": { "knight": ["left"] }
}
```

- A caption is `<side> <consistency> <asset prompt without the front phrases> <pose>`. The asset prompt comes from `<asset>/work/<round>/asset.json` when the store has it.
- `poses` names the kinds that get animated and the pose words of each. `pose_of` overrides one asset, and an empty text gives it none.
- `pose_breaks` lists, for an asset of an animated kind, the approved views whose pose breaks the project's pose rule. Those pairs are left out; when the front breaks it, the whole asset is. The result lists every break it applied in `pose_breaks`. Approved images are never redrawn.

## turn-lora

| Param | Default | What it sets |
| --- | --- | --- |
| `model` | `klein-base-4b` | `stand-in` trains nothing and draws by cropping, for the tests. |
| `steps`, `checkpoint_every` | 1500, 250 | Training steps, and how often a loss point, a sample and a resume state are kept. |
| `rank`, `learning_rate`, `resolution`, `seed` | 16, 1e-4, 512, 0 | LoRA rank and alpha, AdamW rate, the side in pixels of the square whose area each image is fitted to, and the seed of pair order and drawings. |
| `draw_steps` | 28 | Steps of klein base 4B in the evaluation, at guidance 4. |

How it fits an 8 GB card: the text encoder (int8) encodes every caption first and leaves the card, and the VAE encodes every image. The VAE stays, in fp16, to decode the checkpoint samples. Then klein base 4B loads in nf4 with fp16 compute, the LoRA weights stay in fp32, gradients are checkpointed and scaled. The LoRA covers every attention projection of the double and single blocks. A 24 GB card would train the same LoRA on the bf16 base at a larger size; both write the same adapter format, which the drawing worker loads into base 4B.

- **Progress.** Every 10 steps, `progress.json` in the job folder holds the step, the loss series (one point per checkpoint), the peak GPU memory and the last samples.
- **Samples.** At each checkpoint the base model draws one held-out pair with the adapter as it stands: 28 steps, guidance 4.
- **Yielding.** Before it loads anything, and every 10 steps, it asks `nvidia-smi` (or `$ASSETGEN_NVIDIA_SMI`) for other processes that hold 256 MiB or more of the card. When one does, it keeps its state and ends the job failed with `waiting before loading for another GPU user` or `paused at step N for another GPU user`. The runner has no paused state for a job, so a pause shows as a failed stage, a `assetgen.stage.failed` event and exit code 1, with that message; anything that alerts on a failed stage sees it. An idle CUDA context of another process counts as a user, so training gives way rather than risk the other process's memory. The next `run` resumes from that step, with its loss series and samples. The state is written to a new folder that then replaces the old one, so a kill while it is written leaves the previous state whole. The state is kept in `$ASSETGEN_TURNS_STATE/<job key>` (default `~/.cache/assetgen/turns/`) and removed once the job succeeds.
- **Evaluation.** Klein base 4B, the model every image stage draws with, draws each held-out pair and both profile sides (left, right) of each `evaluate` asset, with the same seed and `draw_steps`, first without the adapter, then with it. It draws at the size of the front, which is larger than the training size; this is the size the views stage draws at. The drawings are outputs under `eval/`; `set_views` counts the side views drawn per arm.

| Measure | How |
| --- | --- |
| `held_out_silhouette_iou` | Mean silhouette overlap of each drawn held-out view with the approved one. Higher is better. |
| `near_copy_views` | Side views of the `evaluate` assets whose silhouette overlaps the front's by 0.8 or more. Lower is better. |
| `side_to_front_iou` | The mean of that overlap. Lower means the views turned more. |

A silhouette is the picture in grey at 96 by 128, against the median of its border, with a margin of 24 levels, as in the [facing check](image-worker.md#the-facing-check). The 0.8 limit was set on a review agent's labels: of the limits tried, it best separated the side views the agent called near copies of the front from approved side views. A back view cannot be told from a near copy by its silhouette, so only the sides count.

The verdict is `drop` when the model without the adapter drew no near copy, since there was nothing to fix. Otherwise it is `keep` when the adapter gives fewer near copies and a held-out overlap at least as high, and `drop` otherwise, followed by the numbers. The result's metrics also carry `dataset.files` (each input file with its sha256, `held_out` and `synthetic`), `series.loss`, `settings`, `peak_gpu_mib`, `train_seconds` and `adapter_sha256`, which is the sha256 of the `adapter.safetensors` output.

## Tests

`core/test-klein/turns.test.ts` runs both stages through the runner with the stand-in model: the pairs, the held-out and pose-break marks, the captions, the adapter hash, the evaluation and verdict. A second test makes training wait for a fake GPU user before it loads, then pause at step 10, then resume. A third refuses an asset to evaluate that has trained pairs, and another refuses rendered pairs whose id names a store asset, repeats or is not a plain name. The last runs with no usable system temp folder and checks that the adapter is the only output besides samples and drawings: the stage writes it into a staging folder inside the job's output folder and renames it into place, so no staging folder is left.
