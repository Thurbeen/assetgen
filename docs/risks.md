# Risks

What can go wrong with the [plan](plan.md), what happens if it does, and the design's answer.

| Risk | If it happens | Answer in the design |
| --- | --- | --- |
| No route reaches the look the owner wants | The 3D set stalls, as it did twice on one character. | The bake-off runs on six assets before any scale-up, and concept approval comes first so the target is fixed. |
| The NVIDIA non-commercial libraries cannot be removed from Pixal3D or TRELLIS.2 | The two best shape models are unusable commercially. | Checked first in unit 10. Hi3DGen is the clean fallback; baking is done in Blender in any case. |
| Tencent's territory clause | The strongest open models stay off the table. | Excluded by default. This is a reading of the licence text, not legal advice. |
| An instance is left running | Money leaks while idle. | Budget ceiling, idle deletion and an age watchdog, all tested against a fake provider. |
| Review load: 577 concepts waiting, then 128 assets over up to 14 stages | The owner becomes the bottleneck. | Three human gates by default, automatic gates elsewhere, review by exception and sample. |
| Model and tool drift | A rerun gives a different asset. | Image digests and model revisions pinned in provenance; a round is never rewritten. |
| Blender 5.2 LTS against the 5.3 the character generators use | A generator behaves differently. | The worker pins one version; unit 6 runs all 52 generators before choosing it. |
| Motion data licences | A shipped clip is tainted. | Only CC0, CC BY, CMU and Kimodo sources; the source is recorded per clip. |
| Migrating under a live pipeline | The running concept batch breaks. | Read-only first, wrap before replace, the store format is read as it is. |
