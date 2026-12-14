---
name: assetgen
description: Generate a game-ready 3D asset (.glb) from a text prompt or a concept image with the local assetgen pipeline, inspect each stage's output, and re-run a stage with new params. Use when asked to make, regenerate or tune a 3D model, prop or character with assetgen.
---

# assetgen

Run every command from the repository root with `uv run assetgen ...`. Each prints JSON on stdout and progress on stderr.

1. Create and run: `uv run assetgen new <name> --prompt "<what it is>" [--image <concept.png>] [--profile <profile>] --run`. The asset folder is `work/<name>/`.
2. Look before judging. Read `work/<name>/concept.png`, then `concept_back.png`, `concept_left.png` and `concept_right.png`, and the renders `preview_front.png`, `preview_three_quarter.png`, `preview_side.png` and `preview_back.png`. When a render looks wrong, find the first stage whose image is wrong.
3. Fix that stage, then re-run from it:
   - concept: change the prompt wording or `concept.seed`.
   - views: `views.seed`; the view prompts are in `asset.json` under `params.views`.
   - shape: `shape.seed`, `shape.candidates` (seeds tried from `shape.seed` on; the one whose silhouettes best match the views is kept, reported as `seed`, `view_fit` and `candidates`; to reproduce a reported seed exactly, set it with `shape.candidates=1`), `shape.steps`, `shape.guidance`.
   - game: `game.triangles`, `game.voxel` (a fraction of the height; 0 skips the voxel remesh), `game.smooth`, `game.texture_size`, `game.normal_map`, `game.outline` (metres, 0 = off), `game.colours` (a flat palette of that many colours instead of the texture, 0 = off), `game.posterize`, `game.view_sharpness` (how sharply each texel picks its closest view), `game.texture_median` (median filter size on the baked texture, 0 = off), `game.min_facing` (below this, a texel takes the colour of the nearest well-seen surface instead of a grazing projection; 0 = off). `show` reports `view_disagreement` (colour spread where views overlap, 0–255) and `uv_coverage` (share of the texture the UV islands fill). The `detailed` profile keeps a 10,000-triangle mesh with no normal map or outline.
   Run `uv run assetgen stage <stage> work/<name> --set <stage>.<key>=<value>`, then `uv run assetgen run work/<name> --from <next stage>`.
4. Read `uv run assetgen show work/<name>` for each stage's status, metrics, time and VRAM. A failed stage names its log: `work/<name>/<stage>.log`.

Only one GPU stage can run at a time on an 8 GB card: never start two runs at once.
