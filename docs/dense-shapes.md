# Dense shapes on a rented GPU

`dense queue` turns up to ten pictures into detailed 3D meshes with two models that an 8 GB card cannot hold, on one GPU rented for the batch. TRELLIS.2 makes a textured mesh. Direct3D-V3 then refines its shape, and has no texture.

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
| `--seeds` | `1`. Every picture is made once per seed, with both models. |
| `--resolution` | `1536`, or `1024` |
| `--triangles` | `200000`, the most the reduced meshes have |
| `--gpu` | `NVIDIA A40`, 48 GB |
| `--max-cost` | `2` USD |
| `--revision` | the pushed commit of this checkout; the machine runs the worker of that commit |

A job that does not fit in the GPU's memory fails, and names the resolution and the step. It is never drawn at a lower resolution instead.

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

`picture` is the id of a ready [idea](direction.md) or a PNG, JPEG or WebP file, relative to the list. It is copied into the asset's `references/` folder and pinned by sha256. With `sha256`, a picture that is not that file is refused. A picture with transparent parts is taken as already cut out; any other is cut out on the machine.

## What comes home

The two models are two stages, so each can be judged alone and a failed refinement keeps the first mesh.

| File | `trellis-2-seed-N` | `direct3d-v3-seed-N` |
| --- | --- | --- |
| `full_mesh.glb` | the mesh as decoded, nothing reduced, no texture | the same |
| `mesh.glb` | reduced, with its 4096 textures | reduced, no texture |
| `base_color.png`, `metallic.png`, `roughness.png`, `relief.png` | the textures of `mesh.glb`, 4096 × 4096 | |
| `coarse.glb` | the reduced mesh without textures, the input of the next stage | |
| `normal_map.png` | | the predicted normal map the refinement is guided by |
| `measurement.json` | triangles of both meshes, seconds per step, peak GPU memory | the same |

Open `mesh.glb`. A `full_mesh.glb` has millions of triangles and can be several hundred MB.

Each record's params hold the model, its repository and revision, the licence, the seed and the resolution. The peak GPU memory is the highest of one `nvidia-smi` reading per second, so it includes what ComfyUI keeps cached and can miss a shorter peak.

## Time and cost

The projection is 900 s to start plus 350 s per job, and a picture with one seed is two jobs. Three pictures with two seeds are 12 jobs, 5100 s, $0.84 on an A40 at $0.59 per hour.

The 350 s are not measured. 300 s is an allowance: the authors of TRELLIS.2 report 60 s at 1536 on an H100, an A40 is several times slower, and loading, reducing and baking come on top. 50 s is the transfer home of 400 MB per job at 8 MB/s. After a first run, `measurement.json` and `thurcast rentals` have the real numbers.

One job may take 2700 s, because the first job of each model also downloads its files, 25.5 GB in all. The [budget guard](rental.md#what-the-runner-does) holds as for every rented batch. A batch that needs more than `rentals.maxInstanceSeconds`, 4 hours when absent, such as ten pictures with two seeds, needs a second run for the rest.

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

Only a rented run shows whether 1536 fits in 48 GB, how long a job takes and how good the meshes are.
