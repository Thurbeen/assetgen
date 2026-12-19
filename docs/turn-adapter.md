# Turn adapter

The edit mode of FLUX.2 klein often returns the front again when asked to turn the subject to its back, left or right. A turn adapter is a LoRA, trained on approved front and view pairs, that teaches the turn. Two stages of the klein worker build it through the [runner](runner.md), so a training run is a batch like any other. The [adapter loop](adapters.md) runs it in rounds.

```text
approved fronts and views ──► turn-dataset ──► pairs.json, evaluate.json, pairs/, eval/
 (read-only)                                        │
                                                    ▼
                               turn-lora: QLoRA on klein base 4B ──► adapter.safetensors
                                    │ progress.json every 10 steps    samples/step-N.png
                                    ▼
                               evaluate on base 4B, same seeds, with and without the adapter
                                    ──► evaluation, verdict, adapter_sha256
```

The code is in `workers/klein/assetsmith_klein/turns/`; `workers/klein/turns.py` is the command a batch names. The params of both stages are read in `turns/dataset.py` and `turns/train.py`.

## turn-dataset

It reads a store and its approvals file and writes nothing to them. Each approved asset whose front is approved gives one pair per approved side: the concept as the source, the view as the target.

- `held_out` assets are never trained on; they judge the adapter. `evaluate` assets must have no trained pair.
- `synthetic` adds rendered pairs, such as turntable renders of a project's own models, pinned by sha256. The stage refuses an id that names a store asset or a held-out one, but it cannot tell a render of the same model under another id: keep renders of held-out and evaluated assets out yourself.
- `pose_breaks` leaves out approved views whose pose breaks the project's pose rule; when the front breaks it, the whole asset is left out. Approved images are never redrawn.

The turn profile holds the captions and belongs to one project, so it stays outside the repository. A made-up one:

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

## turn-lora

On an 8 GB card the text encoder (int8) encodes every caption and leaves the card, then klein base 4B trains in nf4 with fp16 compute and fp32 LoRA weights. Every 10 steps `progress.json` in the job folder holds the step, the loss series, the peak GPU memory and the last samples.

**It gives way to other GPU users.** Before it loads and every 10 steps, it asks `nvidia-smi` (or `$ASSETSMITH_NVIDIA_SMI`) for other processes holding 256 MiB or more of the card. An idle CUDA context counts. When one does, it saves its state and ends the job failed with `waiting before loading for another GPU user` or `paused at step N for another GPU user`. The runner has no paused state, so this shows as a failed stage and anything that alerts on failures sees it. The next `run` resumes from that step. The state is kept in `$ASSETSMITH_TURNS_STATE/<job key>` (default `~/.cache/assetsmith/turns/`) and removed once the job succeeds.

**Evaluation.** Base 4B draws each held-out pair and both side views of each `evaluate` asset with the same seeds, first without the adapter, then with it. The silhouettes are compared as in the [facing check](image-worker.md#the-facing-check).

| Measure | Better |
| --- | --- |
| `held_out_silhouette_iou`: overlap of each drawn held-out view with the approved one | higher |
| `near_copy_views`: side views whose silhouette overlaps the front's by 0.8 or more | lower |
| `side_to_front_iou`: the mean of that overlap | lower |

The 0.8 limit best separated near copies of the front from approved side views on a reviewer's labels. A back view cannot be told from a near copy by its silhouette, so only the sides count.

The verdict is `keep` when the adapter gives fewer near copies and a held-out overlap at least as high. It is `drop` otherwise, and also when the model without the adapter drew no near copy: there was nothing to fix.
