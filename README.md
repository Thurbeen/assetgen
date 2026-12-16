# assetgen

assetgen turns a text prompt, or a concept image, into a game-ready low-poly 3D model on one local GPU. It draws a concept, redraws it from the other sides, cuts each view out, builds a mesh from them, and bakes a light model (2,000 triangles by default) that carries its detail in a texture, a normal map and an outline. It uses open-weight models only: no paid service and no account.

A web dashboard follows every run step by step, and a person reviews and approves the drawn views there.

![The tabletop example: a run on the stand-in model, then the dashboard's Runs, Review and Gallery pages](https://github.com/Thurbeen/assetgen/releases/download/v0.1.0/demo.gif)

The same demo as a [video](https://github.com/Thurbeen/assetgen/releases/download/v0.1.0/demo.mp4). It runs on the stand-in model, so the pictures are flat test shapes.

## Pipeline

```text
prompt ──► concept ──► views ──────────► cutout ──► shape ──► game ──► game.glb
image  ─┘  FLUX.2     FLUX.2 klein:      BiRefNet   TripoSG   Blender: decimate, UV unwrap,
           klein 4B   back, left, right             1.5B      texture bake, normal map,
                                                              outline, humanoid rig
                           │
                           └──► dashboard: runs, review, gallery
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

Then open <http://127.0.0.1:8780>: Runs shows each step of the run, Review the drawn views waiting for approval, and Gallery every asset.

To run the real models on an NVIDIA GPU (measured on an RTX 2080, 8 GB):

```sh
uv sync
uv run assetgen setup        # model code and weights, about 30 GB
uv run assetgen new dwarf --prompt "a stocky dwarf blacksmith with a leather apron" --run
```

## Docs

| Page | What it holds |
| --- | --- |
| [Local pipeline](docs/local-pipeline.md) | The `assetgen` command, its stages, profiles, timings and model licences. |
| [Dashboard](docs/dashboard.md) | Its pages, its config, several projects, and running it as a service. |
| [Project config](docs/project-config.md) | A project's kinds, views, pose and style. |
| [Runner](docs/runner.md) and [store contract](docs/store-contract.md) | Batches, jobs and workers, and the files an asset store holds. |
| [Production design](docs/README.md) | The design in progress and every built unit. |

## Contributing

`just gate` runs every check CI runs; [docs/ci.md](docs/ci.md) lists them. [AGENTS.md](AGENTS.md) holds the rules for agents, and [.agents/skills/assetgen](.agents/skills/assetgen/SKILL.md) tells an agent how to run the pipeline. The repository is public, so a private project's names stay out of it: see [docs/private-content.md](docs/private-content.md).
