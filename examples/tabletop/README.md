# Tabletop: an example project

A made-up project that shows assetsmith with its own kinds, views, pose and style, and nothing from any real game. [`project.json`](project.json) is its project config, [`assets.json`](assets.json) the assets of one batch. [docs/project-config.md](../../docs/project-config.md) explains every field.

| Kind      | Body     | Animated       | Views drawn after the front                                                                 |
| --------- | -------- | -------------- | ------------------------------------------------------------------------------------------- |
| `meeple`  | humanoid | yes, T pose    | back, left, right; `toad-guard` overrides its body as a creature, `beetle-rider` as a rider |
| `beetle`  | creature | yes, rest pose | left, right, top                                                                            |
| `token`   | object   | no             | top, on a square canvas                                                                     |
| `lamp`    | object   | no             | back, left, right, top; `paper-lamp` overrides it with left only                            |
| `card`    | object   | no             | none: a flat 2D image, front only; `cover-card` is a composed design                        |
| `glow`    | object   | no             | none: flat, on a plain black field                                                          |
| `felt`    | object   | no             | none: flat, a full-bleed tileable texture                                                   |
| `box-art` | object   | no             | none: flat, a full composed design                                                          |

`core/test-klein/example-project.test.ts` runs this batch through the runner with the klein worker's stand-in model.

`node examples/tabletop/demo.ts STORE` runs the same batch into a new store with the stand-in model, which needs no GPU, and writes a dashboard config for it at `STORE/_pipeline/dashboard.json`. The runner's checks stand in for QA, so every drawn view goes to review. The [README](../../README.md#quick-start) shows the commands.
