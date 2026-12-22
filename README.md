# Thurcast

<img src="brand/icon.svg" width="96" height="96" alt="">

Thurcast turns a text prompt, or a concept image, into a game-ready low-poly 3D model on one local GPU. It draws a concept, redraws it from the other sides, cuts each view out, builds a mesh from them, and bakes a light model (2,000 triangles by default) that carries its detail in a texture, a normal map and an outline. It uses open-weight models only: no paid service and no account.

A web dashboard follows every run step by step, and a person reviews and approves the drawn views there.

![The tabletop example: a run on the stand-in model, then the dashboard's Runs, Review and Gallery pages](https://github.com/Thurbeen/thurcast/releases/download/v0.1.0/demo.gif)

The demo runs on the stand-in model, so the pictures are flat test shapes.

## Pipeline

```text
prompt ──► concept ──► views ──────────► cutout ──► shape ──► game ──► game.glb
image  ─┘  FLUX.2     FLUX.2 klein:      BiRefNet   TripoSG   Blender: decimate, UV unwrap,
           klein 4B   back, left, right             1.5B      texture bake, normal map,
                                                              outline, humanoid rig
                           │
                           └──► dashboard: pipeline, review, assets
```

Each stage runs as its own process and records its params, outputs and checks, so the GPU is free between stages and a stage can be re-run alone.

## Quick start

[`examples/tabletop`](examples/tabletop/README.md) is a made-up board-game project. Its demo runs the concept and views stages on the image worker's stand-in model, which draws flat test pictures and needs no GPU. It needs Node 26 or later and [uv](https://docs.astral.sh/uv/).

```sh
(cd workers/klein && uv sync --locked)
(cd core && npm ci) && (cd dashboard && npm ci && npm run build)
node examples/tabletop/demo.ts /tmp/tabletop          # a new folder
node dashboard/src/server.ts --config /tmp/tabletop/_pipeline/dashboard.json
```

Then open <http://127.0.0.1:8780>: Pipeline shows each stage, Review every decision waiting for you, Assets every asset, and Activity each step of the run.

To run the real models on an NVIDIA GPU (measured on an RTX 2080, 8 GB):

```sh
uv sync
uv run thurcast setup        # model code and weights, about 30 GB
uv run thurcast asset new dwarf --prompt "a stocky dwarf blacksmith with a leather apron" --run
```

## Docs

| Page | What it holds |
| --- | --- |
| [Local pipeline](docs/local-pipeline.md) | The `thurcast` command, its stages, profiles and model licences. |
| [Dashboard](docs/dashboard.md) | Its config and the files it shares with other tools, its access rules, and running it as a service with no gap. |
| [Project config](docs/project-config.md) | A project's kinds, views, pose and style. |
| [Runner](docs/runner.md) and [store contract](docs/store-contract.md) | Batches, jobs and workers, and the files an asset store holds. |
| [Every page](docs/README.md) | Workers, stages, rented GPUs, CI and the private-content check. |

## Contributing

`just gate` runs every check CI runs; [docs/ci.md](docs/ci.md) lists them. [AGENTS.md](AGENTS.md) holds the rules for agents, and [.agents/skills/thurcast](.agents/skills/thurcast/SKILL.md) tells an agent how to run the pipeline. The repository is public, so a private project's names stay out of it: see [docs/private-content.md](docs/private-content.md).
