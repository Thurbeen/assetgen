# Dense shapes on a rented GPU

`dense queue` turns up to fifty pictures into detailed 3D meshes with models that an 8 GB card cannot hold, on one GPU rented for the batch. TRELLIS.2 makes a textured mesh. Direct3D-V3 then refines its shape, and has no texture. `--models trellis-2` leaves out the second.

```mermaid
flowchart LR
  P[picture] --> C{cut out?}
  C -- alpha --> T
  C -- no: BiRefNet --> T[TRELLIS.2]
  T --> F1[full mesh]
  T --> M1[reduced mesh, 4096 textures]
  T -- coarse mesh --> D[Direct3D-V3]
  C --> N[MoGe 2: normal map] --> D
  D --> F2[full mesh]
  D --> M2[reduced mesh]
```

```sh
cd core
node src/cli.ts dense queue --store ~/assets --project project.json --list pictures.json --seeds 1,2 --max-cost 2 --hold
node src/cli.ts run --dry-run --store ~/assets --batch dense-1
```

`--hold` queues the batch stopped, which rents nothing. A person presses Release on that run on the Activity page, then Start a run on the Pipeline page. Without it an agent's batch is queued with a warning when it would be over the [agent cap](rental.md#estimates-and-the-agent-cap), and a run the agent starts rents nothing over it.

| Option | Default |
| --- | --- |
| `--seeds` | `1`. Every picture is made once per seed, with each model. |
| `--models` | `trellis-2,direct3d-v3`, or `trellis-2`. `direct3d-v3` alone is refused: it needs the coarse mesh of TRELLIS.2. |
| `--resolution` | `1536`, or `1024` |
| `--triangles` | `200000`, the most the reduced meshes have |
| `--gpu` | `NVIDIA A40`, 48 GB |
| `--max-cost` | `2` USD |
| `--revision` | the pushed commit of this checkout; the machine runs the worker of that commit |

Use `--models trellis-2` for models that are reduced afterwards. In the [measured run](#time-and-cost) Direct3D-V3 took 54% of the job time and added nothing visible to them. The batch then has one job per picture and seed, and the machine does not download the files of Direct3D-V3.

A job that does not fit in the GPU's memory fails, and names the resolution and the step. It is never drawn at a lower resolution instead.

## A piece that takes too long

Each piece has a time limit for its drawing, counted from the moment ComfyUI has started, so one piece that hangs does not cost the whole batch:

| Piece | Limit |
| --- | --- |
| the first of a model and resolution on the machine | 600 s |
| a later one | three times the median of those made before it, from 300 s to 900 s |
| one whose picture has `"longest_seconds": 750` in the list | that, from 60 to 900 |

Past its limit the piece fails and says at which step it was, its ComfyUI is ended, and the next piece is made on the same machine. After two such pieces in a row the machine is deleted, and the rest waits for the next `run`. A `run` makes the pieces that failed before after all others, so they do not hold up the rest.

A solid subject that fills the volume, such as a block of rock, can be more than 20 times slower per step than a figure and be given up without having hung. `longest_seconds` gives it more time, but some subjects will not fit in 900 s either: use a faster card with `--gpu`, or make them with the local pipeline. It is not part of what the piece is made from, so a change of it alone does not make a finished piece again. It needs a `--revision` that knows it; an older one refuses the job. A runner older than this limit cannot read the result of a piece that was given up, so update it before you use a newer `--revision`.

The 1200 s one job may take on the machine, below, stay as the last guard.

## Two pieces at once

A large part of a piece is processor work: starting ComfyUI, unwrapping, baking and saving. The worker therefore makes two pieces at the same time when it can, each in a ComfyUI of its own, so one can sample while the other needs the processor.

- The first piece of each model and resolution is made alone, and its peak use of the GPU's memory and of the machine's RAM is measured.
- Two pieces run together only when both peaks and a fifth more fit in the memory of both. Otherwise the pieces are made one at a time. A machine that does not tell its RAM limit makes one at a time.
- A model and resolution whose pieces took more than 240 s alone, after the models were loaded, never shares. This leaves time to make a piece again within the 1200 s that one job may take. A piece that takes much longer than those before it can still pass that limit.
- A piece that runs out of memory beside another is made again alone, and no two share that machine after it. The second try gets at most what is left of 1100 s since the first one began, also when the list gives the piece a longer limit.
- The picture, seed, settings and steps of a piece are the same either way. ComfyUI does some steps in smaller parts, or on the processor, when the card is nearly full; the spare fifth is there to avoid that.

For another try at a shape, queue another seed. A redo runs the same seed again, rents a GPU for it and gives the same shape: the models do not read the comment.

## The list

```json
{
  "pictures": [
    { "id": "clay-lantern", "kind": "prop", "picture": "lantern.png" },
    { "id": "clay-barrel", "kind": "prop", "picture": "barrel.png", "sha256": "…" }
  ]
}
```

`longest_seconds` is optional: see [A piece that takes too long](#a-piece-that-takes-too-long). `picture` is the id of a ready [idea](direction.md) or a PNG, JPEG or WebP file, relative to the list. It is copied into the asset's `references/` folder and pinned by sha256. With `sha256`, a picture that is not that file is refused. A picture with transparent parts is taken as already cut out; any other is cut out on the machine.

## What comes home

Each model is a stage of its own, so each can be judged alone and a failed refinement keeps the first mesh.

| File | `trellis-2-seed-N` | `direct3d-v3-seed-N` |
| --- | --- | --- |
| `full_mesh.glb` | the mesh as decoded, nothing reduced, no texture | the same |
| `mesh.glb` | reduced, with its 4096 textures | reduced, no texture |
| `base_color.png`, `metallic.png`, `roughness.png`, `relief.png` | the textures of `mesh.glb`, 4096 × 4096 | |
| `coarse.glb` | the reduced mesh without textures, the input of the next stage | |
| `normal_map.png` | | the predicted normal map the refinement is guided by |
| `measurement.json` | triangles of both meshes, seconds per step, peak GPU memory and RAM | the same |

Open `mesh.glb`. A `full_mesh.glb` has millions of triangles and can be several hundred MB. No later step reads it.

To leave it on the machine, add this to the [project config](project-config.md):

```json
"dense": { "leave_full_mesh": true }
```

It holds for the batches queued after that. `measurement.json` still has its triangles, but the mesh is lost when the machine is deleted, and the asset's page has no link to view it in 3D. A shape already made is made again when the same picture and seed are queued with the setting changed, on or off, which rents a GPU for it. A `--revision` older than the setting refuses the jobs once its machine is up. The projected time and cost do not change.

Each record's params hold the model, its repository and revision, the licence, the seed and the resolution. The peak GPU memory is the highest of one `nvidia-smi` reading per second, so it includes what ComfyUI keeps cached and can miss a shorter peak. `peak_ram_mib` is the RAM of the machine that could not be freed. Both are absent for a piece that [shared the machine](#two-pieces-at-once), since a reading then covers two.

## Time and cost

The projection is 900 s to start plus 350 s per job, and a picture with one seed is two jobs, or one with `--models trellis-2`. On an A40 at $0.59 per hour, three pictures with two seeds are:

| `--models` | Jobs | Projected time | Projected cost |
| --- | --- | --- | --- |
| both, the default | 12 | 5100 s | $0.84 |
| `trellis-2` | 6 | 3000 s | $0.49 |

One run of 12 jobs with both models was measured, on one A40 at resolution 1536 and 200,000 triangles:

| Measured | |
| --- | --- |
| Billed, in all | 4468 s |
| Start of the machine | 59 s |
| Loading the models | 148 s |
| Waiting for transfers | 500 s |
| Idle | 383 s |
| One TRELLIS.2 job, from running to produced, with its transfer | 240 to 536 s |
| One Direct3D-V3 job, the same | 301 to 557 s |
| Peak GPU memory | 18 to 28 GB |

The projection for that run is 5100 s, 632 s above what was billed. The 350 s alone are below the 372 s billed per job; the 900 s to start cover the difference. A batch with TRELLIS.2 alone has not been measured. After a run, `measurement.json` and `thurcast rentals` have its own numbers.

One job may take 1200 s, twice the longest one measured (557 s), rounded up. That holds for the first job of each model too, which also downloads its files, 25.5 GB in all for both: in two runs the first jobs took 215 to 361 s. Past 1200 s the machine is deleted, and the next `run` tries the job again on another. The [budget guard](rental.md#what-the-runner-does) holds as for every rented batch. A batch that needs more than `rentals.maxInstanceSeconds`, 4 hours when absent, needs one or more further runs for the rest: the machine is deleted when it has no time left for another piece at 350 s.

One long list costs less than several short ones, since the machine starts and loads the models once. `--max-cost` holds for all runs of the batch together. A run is refused when its projection does not fit in what is left, so leave room for a further start:

| Fifty pictures, one seed | Projected time | Projected cost | Machines at 4 hours each |
| --- | --- | --- | --- |
| `trellis-2` | 18,400 s | $3.02, over the default limit of $2: give `--max-cost 4` | 2 |
| both, the default | 35,900 s | $5.88: give `--max-cost 7` | 3 |

The length of the list does not fill the disk: at most three pieces are on the machine, and each leaves it once its files are home and checked.

## Models and licences

The worker, [workers/dense](../workers/dense), pins every file by repository, revision and sha256 in `pins.py`. No repository needs a login, so the machine gets no token.

| What | From | Licence |
| --- | --- | --- |
| TRELLIS.2-4B | `Comfy-Org/TRELLIS.2` | MIT |
| Direct3D-V3 1.1 | `Comfy-Org/Direct3D-v3` | MIT |
| MoGe 2, the normal map | `Comfy-Org/MoGe` | MIT |
| BiRefNet, the cutout | `Comfy-Org/BiRefNet` | MIT |
| DINOv3 ViT-L and ViT-H, the image encoders, in the first two repositories | Meta | [DINOv3 License](https://ai.meta.com/resources/models-and-libraries/dinov3-license/) |
| ComfyUI 0.50.0, which runs them | its own repository, by commit | GPL-3.0 |

The machine fetches ComfyUI and the worker drives it as a separate program over its local API. None of its code is in this repository.

Left out on purpose:

- nvdiffrast and nvdiffrec, which the models' own exporters import: non-commercial. ComfyUI's mesh nodes do that work.
- VecShape for the coarse mesh: its notice carries a licence that does not apply in the EU, the UK and South Korea.
- Qwen-Image-2.1-Turbo for the normal map: a research licence.
- RMBG for the cutout: non-commercial.

## Checking a workflow

`workers/dense/thurcast_dense/graph.py` builds both workflows. `comfy_nodes.json` beside it is the interface of the nodes they use, read from the pinned ComfyUI, and `just dense` checks every node, input, option and link against it. After a change of the pinned commit or of a workflow, `just dense-comfyui` posts the workflows to the real ComfyUI on the CPU, with empty model files, and writes that interface again. It installs 6 GB and downloads no model.

Only a rented run shows how long a job takes, how much GPU memory it needs and how good the meshes are.
