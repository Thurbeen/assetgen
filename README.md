# assetgen

Turns a text prompt, or a concept image, into a game-ready low-poly 3D model on one local GPU. Open weights only; no paid service or account. Two routes:

- **image** (default): a simple mesh (2,000 triangles by default) from TripoSG that carries its detail in a texture, a normal map and an outline.
- **code**: a coding agent (a Claude Code session using the skill) writes the model as Blender Python from rigid parts on a humanoid rig, with keyed clips. assetgen runs the script, renders review images and builds a single-file viewer page (three.js from jsDelivr); it calls no language model itself.

```text
prompt ──► concept ──► views ──► cutout ──► shape ──► game ──► game.glb
image  ─┘  FLUX.2     FLUX.2    BiRefNet    TripoSG   Blender (bpy): smooth, decimate to budget,
           klein 4B   klein     (each view) 1.5B      UV unwrap, 4-view texture bake, normal map
                                                      from the raw mesh, outline shell, humanoid rig
           (redraws   edit:                           previews: front, three-quarter, side, back
           an image)  back, left, right
```

```text
code route
prompt ──► concept ──► model.py ──► model ─────────► review ────────────────► page
image  ─┘  FLUX.2      written by   Blender (bpy)    Blender (bpy) Workbench   page.html: three.js,
           klein 4B    the agent    runs the script  front, three-quarter,     orbit controls,
                       with the     ──► model.glb    side, back, and one       a button per clip
                       parts lib                     frame sheet per clip
                          ▲                                   │
                          └──── the agent reads the renders ──┘
```

Each stage runs as its own process, so the GPU is free between stages. Re-running a stage marks the later ones stale.

## Where outputs live

Every asset lives in one folder under a stable data root, never in the checkout:

```text
~/.local/share/assetgen/            root: --root, else $ASSETGEN_DATA, else $XDG_DATA_HOME/assetgen
└── peon-dark/                      project: --project, else the profile's store.project
    └── brute/                      asset (its name, slugged)
        ├── asset.json              the manifest
        ├── source.png              inputs: the --image, and model.py on the code route
        ├── model.py
        ├── concept/concept.png  concept.log
        ├── model/model.glb  model.log
        ├── review/review_front.png  review_three_quarter.png  review_side.png  review_back.png
        │          clip_<name>.png  review.log
        └── page/page.html
```

Each stage empties `<asset>/<stage>/` before it runs and writes only there: its outputs and its `<stage>.log`. It removes only files its manifest records with the sha256 it recorded; if the folder holds anything else, a changed file or a symlink, such as another tool's files in a shared or synced folder, the stage stops and names them. On the image route the stage folders are `concept`, `views`, `cutout`, `shape` (`raw.glb`, `raw_preview.glb`) and `game` (`game.glb`, `texture.png`, `normal.png`, `preview_*.png`). `generic` and `detailed` put assets in the `default` project, `peon-kin` in `peon-dark`.

A project can keep its assets at a root of its own, set in the user config file `$ASSETGEN_CONFIG`, else `$XDG_CONFIG_HOME/assetgen/config.toml` (`~/.config/assetgen/config.toml`). It is never part of this repository:

```toml
[projects.peon-dark]
root = "/path/to/peon-dark assets"
```

Its assets then live in `<that root>/<asset>/<stage>/`, with no project level. Projects without a `root` stay in `<data root>/<project>/`. `--root` overrides both for one command. Paths may contain spaces.

Commands that take an asset accept its folder (one holding `asset.json`), `<project>/<asset>` or a bare `<asset>` name, looked up in the data root and every configured project root; a name two projects share is refused with both candidates. `new` refuses a folder that already holds files.

### The manifest

`asset.json` holds what is needed to re-make or check every output:

- `prompt`, `profile`, `route`, `params` (seeds included), and `files` with the sha256 of `source.png`.
- `provenance`: the assetgen commit and whether the checkout was dirty, the Python, bpy, torch, diffusers and transformers versions of the latest run.
- per stage: `status`, `params` it ran with, `metrics`, `seconds`, `finished`, the assetgen commit it ran on, `files` (`"<stage>/<file>": sha256` for every file in the stage folder), and `model` and `revision` for the stages that run a pinned model (concept, views, cutout, shape; shape also records the TripoSG code commit in `metrics.code`).
- `inputs` for files a stage reads that no stage made: the model script (model stage) and each `review.clip_sources` glb (review stage), each with its sha256 and, when it sits in a git repository, that repository's commit and dirty flag.
- `page`: the sha256 of the page and of every `--extra` glb.

`assetgen verify <asset>` recomputes every recorded sha256 and prints `{"ok", "mismatched", "missing"}`; it exits non-zero when a file changed or is gone. Editing `model.py` after a model run shows up as a mismatch until the stage runs again.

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
uv run assetgen new berserker --image concept.png --prompt "Keep the horned helmet. Remove the axe." --run
uv run assetgen stage shape dwarf --set shape.seed=7          # re-run one stage with a new param
uv run assetgen run dwarf --from game                          # then the stages after it
uv run assetgen show dwarf                                     # status, params, metrics (JSON)
uv run assetgen verify dwarf                                   # check every output against its sha256
uv run assetgen ui                                             # web interface on http://127.0.0.1:7860
```

Every command prints JSON. `assetgen --help` lists them all.

The code route:

```sh
uv run assetgen new goblin --route code --prompt "a sneaky goblin with a big nose"   # writes default/goblin/model.py
uv run assetgen stage concept goblin                                                 # optional, needs the GPU
uv run assetgen stage model goblin                                                   # runs model.py -> model/model.glb
uv run assetgen stage review goblin                                                  # review/review_*.png, clip_<name>.png
uv run assetgen page goblin --extra old=old_goblin.glb                              # page/page.html
```

`STYLE.md` holds the rules for writing a model and lists the parts library (`src/assetgen/parts/`). A game profile such as `peon-kin` points `model.script` at the game's own generator, which builds on the game's own library and rig instead. The scaffolded `model.py` builds a placeholder character with idle, walk, attack, hit and death clips.

## Profiles

A profile holds what one game needs. `generic` is the default; any other profile overrides parts of it. Add a TOML file to `src/assetgen/profiles/`.

Paths in `model.script`, `model.output` and `review.clip_sources` are templates: `{asset}` is the asset folder, `{name}` the asset name, and every key of the profile's `[paths]` section is a variable too, set with `--set paths.<key>=<value>`. A relative path is relative to the asset folder. The model stage runs the script with the asset folder as its first argument, from `<asset>/model/`.

| Key | generic | peon-kin | detailed |
| --- | --- | --- | --- |
| `concept.style` | low-poly game model, full body, A-pose, plain background | the same, chibi proportions, bold colours | stylized concept art, no low-poly ask |
| `game.height` (m) | 1.8 | 1.2 | 1.8 |
| `game.triangles` | 2000 | 2000 | 10000 |
| `game.texture_size` | 1024 | 512 | 1024 |
| `game.normal_map` (baked from the raw TripoSG mesh) | true | true | false |
| `game.outline` (inverted-hull shell, metres; 0 = off) | 0.006 | 0.006 | 0 |
| `game.colours` (flat palette instead of the texture; 0 = off) | 0 | 0 | 0 |
| `game.rig` | humanoid | humanoid | humanoid |
| `paths.game` (the game's checkout) | | set with `--set` | |
| `model.script` (the generator the model stage runs) | `{asset}/model.py` | `{game}/tools/blender/kin/{name}.py` | `{asset}/model.py` |
| `model.output` (the glb it writes, copied to `model/model.glb`) | `{asset}/model/model.glb` | `{game}/assets/models/kin/{name}.glb` | `{asset}/model/model.glb` |
| `model.triangles` (budget) | 10000 | 8000 | 10000 |
| `model.parts` (budget, mesh objects) | 40 | 24 | 40 |
| `review.clip_sources` (glbs whose clips play on the model's rig by bone name; clips of one name from several sources play together, and a clip the model carries itself wins; the review reports each clip's `bones_matched` and lists a clip that drives no bone of the model under `warnings`) | none | the game's shared `anim_upper.glb` and `anim_legs.glb` | none |
| `review.engine` | workbench | workbench | workbench |
| `review.resolution` (px per frame), `review.frames` (per clip sheet) | 384, 6 | 384, 6 | 384, 6 |
| `style.notes` (extra rules for the agent) | none | chibi kin, shared clips | none |
| `store.project` (the project folder under the root) | default | peon-dark | default |

The outline is a second, single-sided material in the same skinned mesh, so it follows the rig in any glTF viewer. Toon or rim lighting is the game engine's shader, not part of the `.glb`.

## Measured on an RTX 2080 (8 GB)

| Stage | Model | Time | Peak VRAM |
| --- | --- | --- | --- |
| concept, from a prompt | FLUX.2 klein 4B, nf4, fp16 compute | 35 s | 4.4 GiB |
| concept, redrawing an image | FLUX.2 klein 4B, edit | 121 s | 4.4 GiB |
| views (back, left, right) | FLUX.2 klein 4B, edit | 312 s | 4.4 GiB |
| cutout | BiRefNet | 6 s | |
| shape | TripoSG 1.5B, fp16 | 71–76 s | 5.6 GiB |
| game | Blender 5.3 (bpy), CPU | 24–33 s | |
| model (scaffold) | Blender 5.3 (bpy), CPU | 2 s | |
| review (scaffold, 5 clips) | Blender 5.3 (bpy) Workbench, CPU | 7 s | |

The review renders with Workbench: EEVEE runs headless but took 30–33 s a frame here without a display (software OpenGL). `review.engine = "eevee"` switches it on.

## Models and licences

| Model | Licence | Revision |
| --- | --- | --- |
| [FLUX.2 klein 4B](https://huggingface.co/black-forest-labs/FLUX.2-klein-4B) | Apache 2.0 | e7b7dc27 |
| [Z-Image-Turbo](https://huggingface.co/Tongyi-MAI/Z-Image-Turbo) (optional: `concept.model`) | Apache 2.0 | f332072a |
| [BiRefNet](https://huggingface.co/ZhengPeng7/BiRefNet) | MIT | e2bf8e44 |
| [TripoSG](https://github.com/VAST-AI-Research/TripoSG) | MIT | weights 2c1c516d, code fc5c4099 |

TripoSG's `diso` CUDA extension is replaced by scikit-image marching cubes, so no CUDA compiler is needed. TripoSG evaluates its field only in a band around the surface; the stand-in fills the other cells from the nearest evaluated value and takes the outside sign from the band's outer rim. A constant far-field fill (as the first stand-in did) draws the octree's blocks as stair-steps.

## Driving it from Claude Code

`.claude/skills/assetgen/SKILL.md` tells a Claude Code session how to run the pipeline, read `asset.json`, look at the previews and re-run a stage with new params.

## Tests

```sh
uv run pytest
```

The tests run the game stage and the UI on a generated fixture, and the code route (new, model, review, page) end to end, on the CPU. The GPU stages are proven by running the pipeline.
