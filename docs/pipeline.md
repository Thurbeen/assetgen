# Pipeline

Fourteen stages take an asset from a concept image to a change on the game. Each stage follows the [stage contract](architecture.md#the-stage-contract).

## Gates

The owner decides at the three points where taste decides: concept, model with texture, in-game. Mechanical stages pass on their checks plus the QA agent, with every failure and a sample shown to the owner. Gate defaults are the design's ruling, changeable per profile. Any gate can be switched to "owner" in the dashboard.

## Placement

The Where column below is a placement, not a property of the stage. Each GPU worker is the same container image on the local RTX 2080 and on a rented GPU. A batch sets `local`, `rented` or `auto` per stage. `auto` uses the 2080 while its queue is short and rents past a threshold the owner sets.

Whether a model fits a card is a fact the worker declares (minimum VRAM per variant), and the runner only offers placements that satisfy it. On the 2080 the 3D stages depend on a quantised variant: the quality study listed TRELLIS.2 4B in int8 or GGUF form as worth trying, and that is unverified until the bake-off.

Rentals are disabled until the owner enables them; see [decisions](decisions.md#what-the-owner-decided).

## The 14 stages

| # | Stage | What runs | Where | Automatic checks | Gate |
| --- | --- | --- | --- | --- | --- |
| 1 | Concept | FLUX.2 klein 4B, text to image, batched. Draft tier first, final tier on request | RTX 2080 or rented GPU | Palette distance, text-in-image detection | owner |
| 2 | Views | klein edit mode; view set per asset class | RTX 2080 or rented GPU | Left and right silhouettes face opposite ways | owner, with concept |
| 3 | Cutout | BiRefNet through ONNX Runtime in Node | RTX 2080 or rented GPU | Alpha coverage, stray islands | checks |
| 4 | Reference mesh | Multi-view to 3D (Pixal3D or TRELLIS.2). A reference, never shipped as is | rented GPU, or local where the model fits | Silhouette match to each cutout view, watertight | checks + QA |
| 5 | Model | Characters: coder agent writes Blender Python on the shared rig, with the reference mesh for proportions. Rigid assets: retopology of the reference mesh | agent + Blender worker | Triangle budget, manifold edges, degenerate faces, symmetry, part and material count, silhouette match | owner, with stage 7 |
| 6 | UVs | xatlas for rigid assets, Blender minimum-stretch unwrap for characters | Node / Blender | Stretch per triangle, texel density spread, overlap, padding | checks |
| 7 | Texture and bake | AI texture on the reference mesh, baked onto the clean UVs with Cycles (albedo, normal, roughness, metallic, AO), then snapped to the game palette | rented or local GPU + Blender | Palette distance, baked-in lighting, seams, atlas size, one material per asset | owner |
| 8 | LODs | meshoptimizer attribute-aware simplify to fixed budgets | Node | Triangle budget per LOD, silhouette error against LOD0, UV and skin weights kept | checks |
| 9 | Collision | Primitive or convex hull by class; CoACD where a hull is too coarse | Node / CLI | Hull count, vertex budget, containment | checks |
| 10 | Rig | Bind to the shared rig of the asset's body plan by skin-weight transfer | Blender | Every vertex weighted, at most 4 influences, bone names match the rig, no inverted faces across a pose sweep | checks + QA |
| 11 | Animation | Shared clips per rig; per-asset clips written as code or retargeted | Blender | Foot slide, self-penetration, loop continuity, clip list complete | owner, for new clips |
| 12 | Godot import | Headless Godot 4.7.2 import with the game's import settings | Godot | Zero import warnings, material and draw-call count, file size, glTF validator | checks |
| 13 | In-game preview | Turntable and clips rendered in a game scene with the game's toon shader and lighting | Godot | Render compared with the approved concept | owner |
| 14 | Delivery | An agent opens the change on peon-tactics with the approved files | Fleet Task | Game CI | the game's own review |

2D assets (453 of 581) stop after stage 3 and go straight to a Godot import check.

Measured on the RTX 2080, as recorded on 15 December 2026, per asset: concept 4.3 s batched, views 27 to 44 s, cutout 6 s, the Blender game stage 24 to 33 s.

## Draft and final tiers

Each generative stage has a quality tier next to its placement. A **draft** is cheap and fast, made on the RTX 2080 with the 8 GB settings, and is enough to judge the idea. Once the direction is right, the same asset is rerun as a **final** on a stronger GPU: full precision instead of quantised weights, higher resolution, more steps, and for 3D a finer grid (TRELLIS.2 publishes 512³, 1024³ and 1536³).

- **The final follows the draft.** It takes the draft the owner liked as its reference image, with the same prompt and seed, so it refines that picture and does not invent a new one.
- **It is a new round.** A final has different pixels, so it gets its own hashes and its own approval. Views, cutouts and 3D are built from the approved final, never from the draft.
- **The owner chooses when.** From the dashboard: per asset, per selection, or as a rule such as "rerun every draft I approve as a final". Finals are grouped into one rented batch.
- **The model stays the same by default.** A larger image model would be a licence question first: FLUX.2 klein 9B is non-commercial, and other candidates are unchecked.
