# The 3D stages

## In a project

- `thurcast batch add FILE --title "Props, second pictures"` checks a batch file and queues it, with `--hold` on hold. Without `--title` a title is made from the steps and assets. Say the title to the person, never the batch name; commands take either; `thurcast batch list --text` shows the queue.
- `thurcast batch run BATCH` runs every job of that batch that can start; without a name it starts nothing and lists what is ready. A job whose result exists is skipped. It exits 1 when a job failed or a batch was refused, and its report says which.
- `thurcast batch stop BATCH --reason "why"` stops a batch and keeps its job folders; `thurcast batch resume BATCH` lets the next run start it again.
- `thurcast batch stop-after BATCH [STAGE]` ends the run once that stage (default `shape`) is done; later stages stay on hold until `thurcast batch resume BATCH`.
- One stage of one asset alone: `thurcast estimate only ASSET STAGE`, then `thurcast batch only ASSET STAGE`. It is refused, naming the missing input, when an earlier stage is not produced.
- A stage again with other params: `thurcast batch rerun-params ASSET STAGE [ROUND]` shows what a rerun starts from; `thurcast batch rerun ASSET STAGE [ROUND] --set seed=8` queues it. It makes the next version of the asset, and nothing earlier is overwritten.
- `thurcast board show --text` shows the steps of each path with their counts and batches; `thurcast run list --text` says where each asset is.
- Each step records its model, place, time and cost by itself, and `thurcast asset steps ASSET [--version N] --text` shows what made an asset, step by step; never write these facts yourself, and report `not recorded` as it is.
- `thurcast asset versions ASSET --text` lists every version, oldest first: what changed (such as `prompt + “a thin wire” − “thick iron”`), why, which clips of a model were added, replaced or removed (`moved`), the fault of a failed one, and the path of each result and preview. A `why` that is not recorded stays so: do not offer the fault of the version before as the reason.
- `thurcast asset list --type 3d --text` lists the assets that have a 3D model, with the path of each model and the names of its animations; `--type 2d` lists those with pictures, `--kind KIND` keeps one kind. `--json` adds the path of the render and of the picture. An asset can be on both sides.
- The page draws the preview of a 3D model when a card asks for it, also of a model that came with a render, so all look alike. `thurcast asset stills [ASSET...]` makes the one of the model of each asset's current version ahead, one at a time on the processor, and says why a model has none; `--again` retries one that failed. It writes nothing in the store.

## Add a model made elsewhere

`thurcast asset add-model ASSET MODEL.glb --still RENDER.png [--picture PICTURE] [--kind KIND] [--made-with TEXT] [--licence TEXT]`

- It copies the files, changes nothing in the source and rents nothing. The model becomes a 3D result of ASSET that waits for the person's review, and the answer gives the command that approves it.
- `--still` is a render kept with the model; the lists show the preview Thurcast draws. `--picture` is the picture it was made from; without it, the picture of the current version of ASSET is linked. `--kind` is needed only when ASSET is not in the project yet.
- `--made-with` and `--licence` record what made the model and its licence. Pass only what the person told you; without them the record says only that it was made outside.
- The `.glb` must hold its textures and must not be packed with Draco, Meshopt or KTX2.
- While a run works on the store, the answer says `queued` and gives the `batch run` command to use once that run is over.
- A redo cannot make this model again: fix it where it was made and add the new file with the same command.

## A step of your own

Run your own tool on an asset (reduce a mesh, scale it, fit it, render a comparison) through Thurcast, so that the step is recorded and can be repeated:

`thurcast step run lantern "Reduce to 6 000 triangles" --tool mesh-reduce@0.3.1 --from shape --set triangles=6000 -- mesh-reduce {in} {out}`

- Never write a batch file with a stage named for one use, and never do a step outside and keep your own record of it.
- `--tool` is the program and its version, as the record will show them. A program you changed needs a new version: the same step on the same files is refused. `--from STEP` gives the result of that step in the current version, in the folder `{in}/STEP/`. `--input FILE` (repeats) puts a file in `{in}`.
- The command runs with `{in}` and `{out}` replaced by its two folders. Every file it leaves in `{out}` is a result. It reads each `--set KEY=VALUE` as `THURCAST_SET_KEY`, with KEY and VALUE as you typed them. Name results with letters, digits, `.`, `_` and `-`. Give your scripts by their full path: the command runs in a folder of its own.
- It runs on this machine's CPU, or with `--gpu` on its GPU, and never rents. `--title TEXT` is the title of the batch, made from the step and the asset when left out. `--kind` is needed only when ASSET is not in the project yet.
- The result waits for the person's review, and the answer gives the command that approves it. While a run works on the store, or the GPU is in use, the answer says `queued` and gives the `batch run` command.
- To repeat it with another value: `thurcast batch rerun lantern reduce-to-6-000-triangles --set triangles=3000`, then `thurcast batch run` with the batch it names. The answer of `step run` gives the step's id as `stage`. To compare two values, run it once and rerun it once, then `thurcast asset compare lantern --text`: one step, two versions. A redo runs the same command again, so prefer a rerun with a changed value.
- A file made outside that cannot be run this way is added with `thurcast asset add-model`, above. It cannot be repeated.

## Dense shapes on a rented GPU

Stronger models than this machine can hold make detailed meshes from up to fifty pictures, on a rented machine, so they cost money: read [rent.md](rent.md) first. They are queued with the second command line, from the repository's `core` folder; STORE is the `store` that `thurcast status --json` prints, and PROJECT.json the project's rules file:

- `node src/cli.ts dense queue --store STORE --project PROJECT.json --list FILE --seeds 1,2 --max-cost USD --hold` queues the batch on hold, which rents nothing. The repository's `docs/dense-shapes.md` has the list format and what comes home. A piece that takes too long is given up and the next one is made; `longest_seconds` in the list, up to 900, gives a picture its own limit. Always pass `--hold`. With `"dense": { "leave_full_mesh": true }` in the project config, the unreduced mesh of several hundred MB is not brought home and is lost with the machine: ask the person before you set it.
- Two models run for each picture and seed: TRELLIS.2, then Direct3D-V3, which refines the shape and has no texture. Add `--models trellis-2` when the models are reduced afterwards: the second one then adds cost and nothing visible.
- `thurcast batch run BATCH --dry-run --text` prints the projected cost. Give it to the person: releasing and starting it is their decision, as for final images in [images.md](images.md).

## One asset in a work folder, without a project

This loads the real models on this machine's GPU. Use it only when the person asks for one model outside a project. Concept images for ideas of a project are `thurcast asset create`, in [images.md](images.md).

1. `thurcast asset new NAME --prompt "what it is" [--image concept.png] [--profile PROFILE] --run` creates `work/NAME/` under the current folder and runs every stage.
2. Look before judging: `concept.png`, `concept_back.png`, `concept_left.png`, `concept_right.png`, then the renders `preview_front.png`, `preview_three_quarter.png`, `preview_side.png`, `preview_back.png`. When a render looks wrong, find the first stage whose image is wrong.
3. Fix that stage and run on from it: `thurcast asset stage STAGE work/NAME --set STAGE.KEY=VALUE`, then `thurcast asset run work/NAME --from NEXT_STAGE`.
   - concept: the prompt wording or `concept.seed`
   - views: `views.seed`; the view prompts are in `asset.json` under `params.views`
   - shape: `shape.seed`, `shape.steps`, `shape.guidance`
   - game: `game.triangles`, `game.voxel` (a fraction of the height, 0 skips it), `game.smooth`, `game.texture_size`, `game.normal_map`, `game.outline` (metres, 0 off), `game.colours` (a flat palette of that many colours, 0 off), `game.posterize`, `game.view_sharpness`
4. Helpers for a hard shape: `thurcast asset guide work/NAME` renders the raw shape as a grey guide for each view, so the next views run draws from it; `thurcast asset rig-pose work/NAME IMAGE --view front|back|left|right` sets an approved rest-pose image for a view, then run on from `cutout`; `thurcast asset inspect work/NAME --colour-by-height` colours the model to find a wrong part.
5. `thurcast asset show work/NAME` gives each stage's status, metrics, time and VRAM. A failed stage names its log, `work/NAME/STAGE.log`.
