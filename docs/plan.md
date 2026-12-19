# Plan

Where the system stands on 15 December 2026, the 17 units that move it to the [architecture](architecture.md), what proves each unit, and the order they depend on.

## Starting point

- **Code.** `github.com/Thurbeen/assetsmith` main is about 2,485 lines of Python: five stages (`concept → views → cutout → shape → game`), in-process PyTorch, 666 lines of Blender Python in the game stage, a Gradio UI. There is no CI.
- **Production runs outside the repo.** The production store (1.6 GB, 12,090 files) lives in a folder outside the repository and is driven by scripts in its own `_pipeline/` folder (`store.py`, `run_queue.sh`, palette and mask scripts). The QA agent is a Fleet Task with its own `findings.json`. None of that is versioned in assetsmith.
- **Concepts.** Every asset of the first project has concept images, and most wait for human review. Its kinds, their views and their counts belong to its private [project config](project-config.md); nothing in this design depends on them.
- **Dashboard.** PR #5 (open) and PR #6 (draft) are TypeScript on Node 26 with no runtime dependency. They cover monitoring, QA findings and concept review, and read the store's files directly.
- **3D.** The TripoSG route was rejected as ugly. The quality study traced the loss to decimation to 2,000 triangles and four-image texture projection, not to the raw mesh. Code-authored characters looked best but are stiff, flat-coloured and use 11 to 28 materials. One character built as code was rejected twice on look; its animations were accepted.
- **Missing entirely.** LODs, collision, PBR beyond albedo and normal, retopology, per-stage review after concept, Godot import, cloud execution.

## Dependency order

![Units 1 and 2 come first, then units 3 to 7 and 15, then the bake-off, then units 9 to 14 and 16](plan-order.svg)

Each box can be one Task with its own change. Units in the same column do not depend on each other. The bake-off (outlined) is the point where the 3D route is decided from measurements.

The arrows in the diagram, as text:

1. Unit 1 (store contract) comes first.
2. Unit 2 (runner) needs unit 1.
3. Units 3, 4 with 5, 6, 7 and 15 need unit 2.
4. Unit 8 (bake-off) needs units 6 and 7.
5. Units 9 with 10, 11, 12 with 13, 14 and 16 need unit 8.

The diagram's description puts removing the Python package (unit 16) last; no arrow draws it.

Unit 17 is not in the diagram. It is optional and waits on enough approved concepts.

The owner chose this order: store contract and runner first, then the bake-off and the workers in parallel. See [decisions](decisions.md#what-the-owner-decided).

## The 17 units

The design page wrote "Needs GPU spend" on unit 8. The owner's later decision runs every bake-off stage that fits on the local RTX 2080 and holds rented-GPU runs until they buy; see [decisions](decisions.md#what-the-owner-decided).

| # | Unit | What changes | Proven by |
| --- | --- | --- | --- |
| 1 | Store contract | TypeScript package for the manifest, rounds, sha256, provenance and approvals. Reads the current production store as it is; `assetsmith verify`. Replaces `asset.py` and `_pipeline/store.py`. | `verify` exits non-zero on a copy of the store with one changed byte, and zero on the live store. |
| 2 | Runner | Queue, stage contract, job keys, GPU lock, Board events, CLI. The existing Python stages run unchanged behind it as the first workers. Replaces `runner.py`, `cli.py`, `run_queue.sh`. | Killing the runner mid-batch and restarting finishes the batch with no stage run twice. |
| 3 | Dashboard on the core | After PRs #5 and #6 land: launch a batch, per-stage review queue, gate policy, metrics per stage, a 3D viewer. | End-to-end test: approve a stage in the browser, the next stage is queued; change the file, the approval is void. |
| 4 | Image worker | The klein concept and views code moves into `workers/klein` behind the HTTP job endpoint. Mask and palette scripts become TypeScript. | Same seed and prompt give the same image hash as today; throughput not below the recorded 292 images per hour. |
| 5 | Cutout in Node | BiRefNet through ONNX Runtime. | Alpha masks within a set pixel difference of the PyTorch ones on a fixed sample. |
| 6 | Blender worker | Job protocol and scripts for model code, unwrap, bake, renders. Carries PR #4's code route and the useful parts of `game.py`. | A character generator run through the worker gives the same triangle count and a valid glb. |
| 7 | Mesh checks | Topology, UV, texture and render-against-concept measures as a TypeScript library and a stage. | Fixture meshes with a known hole, a flipped face and a stretched UV each fail the right check. |
| 8 | Bake-off | Six approved assets through the three routes, measured, shown side by side in the dashboard. Needs GPU spend. | A report with every measure per route and the owner's verdict per asset. |
| 9 | Cloud adapter | Create, drain, delete; weights volume; budget guard and watchdog. | Against a fake provider API: the queue drains, the instance is deleted, and creation is refused past the ceiling. Each batch record holds the split of billed seconds, and a batch under the compute-share threshold opens a finding. |
| 10 | Shape and texture workers | The chosen models behind the job endpoint, without the non-commercial NVIDIA libraries. | The container's licence scan has no non-commercial package; outputs pass unit 7's checks. |
| 11 | LOD, collision, compression | TypeScript stages on meshoptimizer, CoACD, KTX. | Each LOD is under its budget and keeps UVs and skin weights. |
| 12 | Rig | Weight transfer to the shared rig per body plan, with checks. | A rigged asset plays the shared clips in Godot with no inverted face. |
| 13 | Animation | Clip library per rig, per-asset clips as code, retargeting of licensed-clean sources. | Every required clip is present and loops within tolerance. |
| 14 | Godot import and preview | Headless import with the game's settings, in-game turntable, delivery change opened by an agent. | Import ends with zero warnings; the preview video exists for each approved asset. |
| 15 | Agent templates | QA, fixer and coder as Fleet Task templates and Workflows; findings stored through the core. | A seeded defect is found by QA, fixed by the fixer and re-approved without manual steps. |
| 16 | Remove Python | Delete `src/assetsmith`, Gradio and the uv project; add CI. | CI fails if a `.py` file exists outside `workers/`. |
| 17 | Style training (optional) | A training worker behind the job endpoint: approved concepts in, a klein style adapter out, pinned by hash in later image jobs. Waits on enough approved concepts. | On a fixed prompt set, QA findings per image with the adapter against without it. |

## The four-lane workflow

The owner accepted the four-lane workflow on 18 December 2026. It changes two things above:

- **Review.** Not every stage has its own gate. Gate 1 picks one design among the home previews. Gate 2 approves the HQ concept and its views together, on their cutouts, and names the seed that goes on to the shape. [Steps](steps.md#workflow) shows both, and [Gate 2](steps.md#gate-2) the approval.
- **Image model.** Every image stage uses FLUX.2 klein base 4B: previews, the HQ redraw and the turn adapter. See [tools and licences](tools-and-licences.md#models-that-pass-the-licence-filter).

Running generation keeps working throughout: unit 1 only reads the live store, and unit 2 wraps the current stages before anything replaces them.
