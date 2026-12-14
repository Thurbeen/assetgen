---
name: assetgen
description: Generate a game-ready 3D asset (.glb) from a text prompt or a concept image with the local assetgen pipeline, either through image-to-3D or by writing the model as Blender Python code, inspect each stage's output, and re-run a stage with new params. Use when asked to make, regenerate or tune a 3D model, prop or character with assetgen.
---

# assetgen

Run every command from the repository root with `uv run assetgen ...`. Each prints JSON on stdout and progress on stderr.

Every asset lives in `<root>/<project>/<name>/`: the root is `~/.local/share/assetgen` (or `$ASSETGEN_DATA`), the project comes from the profile (`default`, or `peon-dark` for `peon-kin`) unless you pass `--project`. A project listed in the user config (`~/.config/assetgen/config.toml`, or `$ASSETGEN_CONFIG`) as `[projects.<name>] root = "/path/to/dir"` keeps its assets in `<that root>/<name>/` instead. Do not edit that file unless the user asks. The `dir` field of each command's JSON is that folder; below it is written `<asset>`. Each stage writes into `<asset>/<stage>/`. Commands take the folder, `<project>/<name>` or just `<name>`. Never copy outputs into a scratch or temporary folder: give the user paths under `<asset>`.

There are two routes. The image route (default) turns a concept image into a mesh with TripoSG. The code route has you write the model as Blender Python; prefer it for characters. assetgen calls no language model: on the code route, you are the modeller.

## Image route

1. Create and run: `uv run assetgen new <name> --prompt "<what it is>" [--image <concept.png>] [--profile <profile>] --run`.
2. Look before judging. Read `<asset>/concept/concept.png`, then `<asset>/views/concept_back.png`, `concept_left.png` and `concept_right.png`, and the renders `<asset>/game/preview_front.png`, `preview_three_quarter.png`, `preview_side.png` and `preview_back.png`. When a render looks wrong, find the first stage whose image is wrong.
3. Fix that stage, then re-run from it:
   - concept: change the prompt wording or `concept.seed`.
   - views: `views.seed`; the view prompts are in `asset.json` under `params.views`.
   - shape: `shape.seed`, `shape.steps`, `shape.guidance`.
   - game: `game.triangles`, `game.voxel` (a fraction of the height; 0 skips the voxel remesh), `game.smooth`, `game.texture_size`, `game.normal_map`, `game.outline` (metres, 0 = off), `game.colours` (a flat palette of that many colours instead of the texture, 0 = off), `game.posterize`, `game.view_sharpness`. The `detailed` profile keeps a 10,000-triangle mesh with no normal map or outline.
   Run `uv run assetgen stage <stage> <name> --set <stage>.<key>=<value>`, then `uv run assetgen run <name> --from <next stage>`.
4. Read `uv run assetgen show <name>` for each stage's status, metrics, time and VRAM. A failed stage names its log: `<asset>/<stage>/<stage>.log`.

Only one GPU stage can run at a time on an 8 GB card: never start two runs at once.

## Code route

1. Create: `uv run assetgen new <name> --route code --prompt "<what it is>" [--image <concept.png>] [--profile <profile>] [--set paths.game=<game repo>]`. This writes `<asset>/model.py`, a placeholder character that already runs end to end.
2. Concept (needs the GPU): `uv run assetgen stage concept <name>`, then Read `<asset>/concept/concept.png`. Skip it when the user gave you an image to work from.
3. Read `STYLE.md` and `params.style.notes` in `<asset>/asset.json`.
4. Write or edit the model script: `params.model.script` in `asset.json` (default `<asset>/model.py`). Build it from `from assetgen import parts`. A game profile such as `peon-kin` points it at the game's own generator: there, use the game's own library and rig, not `assetgen.parts`.
5. `uv run assetgen stage model <name>`. Read its metrics: `triangles`, `parts`, `bones`, `clips` and `over_budget`. A failed run names its log, `<asset>/model/model.log`.
6. `uv run assetgen stage review <name>`. Read `<asset>/review/review_front.png`, `review_three_quarter.png`, `review_side.png`, `review_back.png` and every `clip_<name>.png` sheet. Compare them with the concept. Read `metrics.warnings`: a clip with `bones_matched` 0 drives no bone of the model, so its bone names do not match the rig.
7. Fix what looks wrong in the script, then repeat from step 5. Stop when the silhouette matches the concept and no clip sheet shows parts clipping, floating or sinking.
8. `uv run assetgen page <name> [--extra old=<previous.glb>]` writes `<asset>/page/page.html`: a single-file page (three.js from jsDelivr) with the model embedded, orbit controls and a button per clip. An `--extra` cannot take the asset's own name. Give the user its path.
9. `uv run assetgen verify <name>` checks every output against the sha256 that `asset.json` recorded for it.

Paths in `model.script`, `model.output` and `review.clip_sources` take `{asset}` (the asset folder), `{name}` (the asset name) and any key of the profile's `[paths]` section, such as `{game}`, set with `--set paths.game=<absolute dir>` (a relative path is read from the asset folder).
