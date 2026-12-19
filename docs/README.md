# assetsmith production design

The approved design for turning assetsmith into one production system: a TypeScript runner, store and dashboard, with model inference and Blender kept as isolated workers.

The design is dated 15 December 2026 (revision 8). Unit 1 is built (see below); nothing else is, and nothing is rented or bought. Tool versions, licences and prices were read from their sources that day. No model was run for it, so every quality statement about a model is a judgement until the bake-off in unit 8 measures it. "Not verified" marks in these pages are the design's own.

"The owner" in these pages is the person the design page addresses as "you": they review, approve and decide.

| Page | What it holds |
| --- | --- |
| [Decisions](decisions.md) | The proposal in five decisions, the three questions put to the owner, the owner's answers, and what is still open. |
| [Architecture](architecture.md) | The core, the store, the stage contract, Fleet, the typed-everywhere rules and the Python boundary. |
| [Pipeline](pipeline.md) | The 14 stages, their checks and gates, local or rented placement, draft and final tiers. |
| [Tools and licences](tools-and-licences.md) | Models and tools with versions and licences, excluded licences, the three 3D routes, quality measures. |
| [Cloud](cloud.md) | Provider prices as read on 15 December 2026, cost arithmetic from those prices, rules for using a rented GPU. |
| [Plan](plan.md) | The starting point, the 17 units with what proves each, and their dependency order. |
| [Risks](risks.md) | What can go wrong and the design's answer. |
| [Private content check](private-content.md) | Not part of the design: how the repository keeps a private project's names out, and how to refresh its hash list. |
| [Local pipeline](local-pipeline.md) | Not part of the design: the `assetsmith` command that runs every stage on one local GPU, its profiles, timings and model licences. |
| [Dashboard](dashboard.md) | Not part of the design: the web page that follows runs and takes reviews, its config, and running it as a service. |
| [Desktop app](desktop-app.md) | Not part of the design: the Tauri window around the dashboard, how it starts the server, and how to build and run it. |
| [Rename](rename.md) | Not part of the design: assetgen became assetsmith; what changed, the one-release compatibility window, the migration, and the checklist for the repository rename and the service switch. |
| [CI and the gate](ci.md) | Not part of the design: the checks on a pull request, the one gate behind them, how to add a check, and the repository settings they expect. |

Built so far:

| Page | What it holds |
| --- | --- |
| [Store contract](store-contract.md) | Unit 1, in `core/`: the schema of each store document, the readers of today's store, and the `verify` command. |
| [Runner](runner.md) | Unit 2, in `core/src/runner/`: batches and the queue, the job key, the worker transports, the GPU lock, events, and the `init`, `run`, `status` and `queue` commands. |
| [Blender worker](blender-worker.md) | Unit 6, in `workers/blender/` and `core/src/workers/blender/`: the operations `model`, `render`, `unwrap` and `intersections`, the generated Python contract types, and the pinned Blender version. |
| [Quality checks](quality-checks.md) | Unit 7, in `core/src/mesh/`: the mesh, UV, texture, silhouette and LOD measures, their thresholds, and the `check` command. |
| [Steps](steps.md) | Unit 3, in `core/src/steps.ts` and `dashboard/`: the step contract every run is shown through, how a new stage or a training plugs in, stage reviews, and rented GPUs against the ceiling. |
| [Image worker](image-worker.md) | Unit 4, in `workers/klein/` and `core/src/workers/klein/`: FLUX.2 klein behind the HTTP job endpoint, the concept and views stages with their tiers, the facing check, and the mask, badge and palette steps in TypeScript. |
| [Turn adapter](turn-adapter.md) | Part of unit 17, in `workers/klein/assetsmith_klein/turns/`: the turn dataset from approved views, a QLoRA run of klein base 4B on an 8 GB card that yields to other GPU users, and its evaluation against the model without it. |
| [Adapter loop](adapters.md) | Unit W9: adapter rounds every 50 approvals, kept by sha256 only when their evaluation wins, and given to image jobs as a pinned input. |
| [Cutout](cutout.md) | Unit 5, in `core/src/stages/cutout/`: BiRefNet's ONNX export in the runner's process, the pinned weights, CPU and CUDA, and the coverage and stray-island checks. |
| [Project config](project-config.md) | `core/src/project/`: the one schema a project's kinds, views, pose and style go through, the view and pose rules, and how to add a project. |
| [Retopology](retopology.md) | In `workers/quadwild/` and `core/src/workers/quadwild/`: the `retopo` stage, QuadWild-BiMDF in a CPU container, and its quad, budget, topology and manifold checks. |
| [Bake](bake.md) | In `workers/blender/assetsmith_blender/bake.py` and `core/src/workers/blender/bake-stage.ts`: the `bake` stage, a Blender high-to-low bake of base colour, roughness, metallic and normal maps onto the UVs of the game mesh, and its texture checks. |
| [Rig](rig.md) | In `workers/blender/assetsmith_blender/rig.py` and `skeletons.py`: the `rig` stage, the shared humanoid and mount skeletons, the shared clips, the body plans it rigs, and its inverted-face check. |
| [Rented GPUs](rental.md) | Unit 9, in `core/src/rental/`: the settings, the RunPod adapter and the fake provider, the budget guard, the watchdog, the dry run and the utilisation record. Nothing is rented. |

Diagrams:

- [architecture.svg](architecture.svg): who talks to the core, and where Python lives.
- [plan-order.svg](plan-order.svg): which units depend on which.
