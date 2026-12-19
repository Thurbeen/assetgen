---
name: assetsmith
description: Generate a game-ready 3D asset (.glb) from a text prompt or a concept image with the local assetsmith pipeline, inspect each stage's output, and re-run a stage with new params. Use when asked to make, regenerate or tune a 3D model, prop or character with assetsmith.
---

# assetsmith

Run every command from the repository root with `uv run assetsmith ...`. Each prints JSON on stdout and progress on stderr.

1. Create and run: `uv run assetsmith new <name> --prompt "<what it is>" [--image <concept.png>] [--profile <profile>] [--project <project.json> --kind <kind>] --run`. The asset folder is `work/<name>/`. With `--project`, the concept and view prompts and the views come from that project config's rules.
2. Look before judging. Read `work/<name>/concept.png`, then `concept_back.png`, `concept_left.png` and `concept_right.png`, and the renders `preview_front.png`, `preview_three_quarter.png`, `preview_side.png` and `preview_back.png`. When a render looks wrong, find the first stage whose image is wrong.
3. Fix that stage, then re-run from it:
   - concept: change the prompt wording or `concept.seed`.
   - views: `views.seed`; the view prompts are in `asset.json` under `params.views`.
   - shape: `shape.seed`, `shape.steps`, `shape.guidance`.
   - game: `game.triangles`, `game.voxel` (a fraction of the height; 0 skips the voxel remesh), `game.smooth`, `game.texture_size`, `game.normal_map`, `game.outline` (metres, 0 = off), `game.colours` (a flat palette of that many colours instead of the texture, 0 = off), `game.posterize`, `game.view_sharpness`. The `detailed` profile keeps a 10,000-triangle mesh with no normal map or outline.
   Run `uv run assetsmith stage <stage> work/<name> --set <stage>.<key>=<value>`, then `uv run assetsmith run work/<name> --from <next stage>`.
4. Read `uv run assetsmith show work/<name>` for each stage's status, metrics, time and VRAM. A failed stage names its log: `work/<name>/<stage>.log`.

Only one GPU stage can run at a time on an 8 GB card: never start two runs at once.
