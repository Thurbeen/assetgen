# assetgen

Turns a text prompt, or a concept image, into a game-ready low-poly 3D model on one local GPU: a simple mesh (2,000 triangles by default) that carries its detail in a texture, a normal map and an outline. Open weights only; no paid service or account.

```text
prompt ──► concept ──► views ──► cutout ──► shape ──► game ──► game.glb
image  ─┘  FLUX.2     FLUX.2    BiRefNet    TripoSG   Blender (bpy): smooth, decimate to budget,
           klein 4B   klein     (each view) 1.5B      UV unwrap, 4-view texture bake, normal map
                                                      from the raw mesh, outline shell, humanoid rig
           (redraws   edit:                           previews: front, three-quarter, side, back
           an image)  back, left, right
```

Each stage runs as its own process, so the GPU is free between stages. Its outputs sit in the asset folder next to `asset.json`, which keeps every stage's params, status, metrics and timing. Re-running a stage marks the later ones stale.

`views.sides` picks the views to draw, from `back`, `left`, `right` and `top` (seen from directly above). The default is the three side views; later stages use only those three, so `top` is a reference image for modelling.

`views.<side>_shape` names an image in the asset folder, such as a plain outline of a hex tile seen from above. That side is then drawn from the front and the shape image together, so a rigid object keeps an exact outline in a view the model would not otherwise rotate to.

The concept and views stages take several asset folders in one process: `python -m assetgen.stages.concept <folder>...`, then the same with `views`. The batch encodes every prompt with one text-encoder load and keeps the denoiser and VAE on the GPU for every asset and redraw. A failing asset is recorded as failed and the others go on. Once `assetgen setup` has fetched the weights, `HF_HUB_OFFLINE=1` skips the Hugging Face update check on every model load.

## Design

The production design, not built yet, is in [docs/](docs/README.md).

## Install

Linux with an NVIDIA GPU (measured on an RTX 2080, 8 GB), [uv](https://docs.astral.sh/uv/) and git.

```sh
uv sync
uv run assetgen setup          # TripoSG code + weights (about 30 GB in ~/.cache)
```

`ASSETGEN_HOME` moves the TripoSG checkout (default `~/.cache/assetgen`); weights use the Hugging Face cache.

## Use

```sh
uv run assetgen new dwarf --prompt "a stocky dwarf blacksmith with a leather apron" --run
uv run assetgen new viking --image concept.png --prompt "Keep the horned helmet. Remove the axe." --run
uv run assetgen stage shape work/dwarf --set shape.seed=7     # re-run one stage with a new param
uv run assetgen run work/dwarf --from game                     # then the stages after it
uv run assetgen show work/dwarf                                # status, params, metrics (JSON)
uv run assetgen ui                                             # web interface on http://127.0.0.1:7860
```

Every command prints JSON. `assetgen --help` lists them all.

## Profiles

A profile holds what one game needs. `generic` is the default; any other profile overrides parts of it. `subject` changes only the concept and views wording: one subject on a plain light grey background, with view prompts that fit any subject, not only characters.

A profile that belongs to one project stays out of this repository. Put its TOML file in the private profile folder: `$ASSETGEN_PROFILES`, else `$XDG_CONFIG_HOME/assetgen/profiles` (`~/.config/assetgen/profiles`). `assetgen profiles` lists the bundled and the private profiles together, and a private profile wins over a bundled one of the same name. A profile for every project goes in `src/assetgen/profiles/`.

| Key | generic | chibi | detailed |
| --- | --- | --- | --- |
| `concept.style` | low-poly game model, full body, A-pose, plain background | the same, chibi proportions, bold colours | stylized concept art, no low-poly ask |
| `game.height` (m) | 1.8 | 1.2 | 1.8 |
| `game.triangles` | 2000 | 2000 | 10000 |
| `game.texture_size` | 1024 | 512 | 1024 |
| `game.normal_map` (baked from the raw TripoSG mesh) | true | true | false |
| `game.outline` (inverted-hull shell, metres; 0 = off) | 0.006 | 0.006 | 0 |
| `game.colours` (flat palette instead of the texture; 0 = off) | 0 | 0 | 0 |
| `game.rig` | humanoid | humanoid | humanoid |

The outline is a second, single-sided material in the same skinned mesh, so it follows the rig in any glTF viewer. Toon or rim lighting is the game engine's shader, not part of the `.glb`.

## Measured on an RTX 2080 (8 GB)

| Stage | Model | Time | Peak VRAM |
| --- | --- | --- | --- |
| concept, from a prompt | FLUX.2 klein 4B, nf4, fp16 compute | 23–26 s alone, 4.3 s per asset in a batch | 3.1 GiB |
| concept, redrawing an image | FLUX.2 klein 4B, edit | 12.5 s per asset in a batch | 3.9 GiB |
| views (back, left, right) | FLUX.2 klein 4B, edit | 45–63 s alone, 27–44 s per asset in a batch | 3.1 GiB |
| cutout | BiRefNet | 6 s | |
| shape | TripoSG 1.5B, fp16 | 71–76 s | 5.6 GiB |
| game | Blender 5.3 (bpy), CPU | 24–33 s | |

## Models and licences

| Model | Licence | Revision |
| --- | --- | --- |
| [FLUX.2 klein 4B](https://huggingface.co/black-forest-labs/FLUX.2-klein-4B) | Apache 2.0 | e7b7dc27 |
| [Z-Image-Turbo](https://huggingface.co/Tongyi-MAI/Z-Image-Turbo) (optional: `concept.model`) | Apache 2.0 | f332072a |
| [BiRefNet](https://huggingface.co/ZhengPeng7/BiRefNet) | MIT | e2bf8e44 |
| [TripoSG](https://github.com/VAST-AI-Research/TripoSG) | MIT | weights 2c1c516d, code fc5c4099 |

TripoSG's `diso` CUDA extension is replaced by scikit-image marching cubes, so no CUDA compiler is needed. TripoSG evaluates its field only in a band around the surface; the stand-in fills the other cells from the nearest evaluated value and takes the outside sign from the band's outer rim. A constant far-field fill (as the first stand-in did) draws the octree's blocks as stair-steps.

## Store contract

`core/` holds the contract of an asset store in TypeScript: a schema for each document, readers that validate what they load, and a `verify` command (`node core/src/cli.ts verify --store PATH`), which checks every file of a store against the sha256 its manifest records. A store is the production layout with one `manifest.json` per asset, not the `asset.json` work folder described above. See [docs/store-contract.md](docs/store-contract.md); its tests are `cd core && npm test`. The runner in `core/src/runner/` queues batches and runs their jobs on workers, with the `init`, `run`, `status` and `queue` commands of the same CLI; see [docs/runner.md](docs/runner.md).

`core/src/mesh/` holds the quality checks: `node core/src/cli.ts check mesh|uv|texture|silhouette|lod` measures a glTF model or PNG images and judges the numbers against the thresholds passed in. See [docs/quality-checks.md](docs/quality-checks.md).

## Driving it from an agent

[AGENTS.md](AGENTS.md) holds the rules and the gate. `.agents/skills/assetgen/SKILL.md` tells an agent session how to run the pipeline, read `asset.json`, look at the previews and re-run a stage with new params.

## Tests

```sh
uv run pytest
uv run ruff check
uv run ruff format --check
python3 scripts/private_content.py check --range origin/main..HEAD
```

The tests run the game stage and the UI on a generated fixture, on the CPU. The GPU stages are proven by running the pipeline. The last command keeps a private project's names out of this public repository; see [docs/private-content.md](docs/private-content.md).
