# assetgen

Turns a text prompt, or a concept image, into a game-ready low-poly 3D model on one local GPU: a simple mesh (2,000 triangles by default) that carries its detail in a texture, a normal map and an outline. Open weights only; no paid service or account.

```text
prompt ──► concept ──► views ──► cutout ──► shape ──► game ──► game.glb
image  ─┘  FLUX.2     FLUX.2    BiRefNet    TripoSG   Blender (bpy): smooth, decimate to budget,
           klein 4B   klein     (each view) 1.5B      UV unwrap, 4-view texture bake, normal map
                                                      from the raw mesh, outline shell, humanoid rig
           (redraws   edit:                           previews: front, three-quarter, side, back
           an image)  back, left, right
```

Each stage runs as its own process, so the GPU is free between stages. Its outputs sit in the asset folder next to `asset.json`, which keeps every stage's params, status, metrics and timing. Re-running a stage marks the later ones stale.

`views.sides` picks the views to draw, from `back`, `left`, `right` and `top` (seen from directly above). The default is the three side views; later stages use only those three, so `top` is a reference image for modelling.

`views.<side>_shape` names an image in the asset folder, such as a plain outline of a hex tile seen from above. That side is then drawn from the front and the shape image together, so a rigid object keeps an exact outline in a view the model would not otherwise rotate to.

`assetgen guide <folder>` makes those images from the asset's own proxy mesh, `raw.glb` from the shape stage. It renders the mesh in flat grey for each view the asset gets, with orthographic cameras that follow the view rules (the top view straight down, the profiles at 90 degrees), and sets `views.<side>_shape`. Run the views stage again to redraw those views from the guides. `--proxy slab` renders a flat square slab instead, for a tile that has no mesh yet. Rendering needs no GPU.

The concept and views stages take several asset folders in one process: `python -m assetgen.stages.concept <folder>...`, then the same with `views`. The batch encodes every prompt with one text-encoder load and keeps the denoiser and VAE on the GPU for every asset and redraw. A failing asset is recorded as failed and the others go on. Once `assetgen setup` has fetched the weights, `HF_HUB_OFFLINE=1` skips the Hugging Face update check on every model load.

## Design

The production design, not built yet, is in [docs/](docs/README.md).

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
uv run assetgen new viking --image concept.png --prompt "Keep the horned helmet. Remove the axe." --run
uv run assetgen stage shape work/dwarf --set shape.seed=7     # re-run one stage with a new param
uv run assetgen run work/dwarf --from game                     # then the stages after it
uv run assetgen show work/dwarf                                # status, params, metrics (JSON)
uv run assetgen rig-pose work/dwarf left.png --view left       # build from an approved rig-pose image
uv run assetgen ui                                             # web interface on http://127.0.0.1:7860
```

Every command prints JSON. `assetgen --help` lists them all.

## Dashboard

`dashboard/` serves a web page for one or more projects, each an asset store: the folder with one sub-folder per asset. Every page of a project lives under `/p/<project id>/`, and each section has its own URL there:

- **Overview**, `/overview`, the landing page: coverage and review counts and, when `palette` is configured, the colour design. That covers the named swatches, how the glowing accents spread over assets and kinds with thumbnails, and palette proposals. A person proposes changes with a live preview: adjust, add or remove a colour, change an accent, reassign an accent for an asset or a kind, or state a spread rule. Each proposal also carries a note. The dashboard never edits the palette itself: a proposal is written to `palette.proposals` and announced through `palette.notify`. The generator records its status there: `proposed`, `sampled`, `accepted` or `rejected`;
- **Monitor**, `/monitor`: coverage by kind, the batch running now and its queue, images per hour, the latest images and whether the GPU is in use. When `device` is configured, it also shows device metrics with sparklines of the last 10 minutes, and the Overview shows a one-line summary. The metrics cover the GPU (load, VRAM, temperature, power), CPU (overall, per core, temperature), memory and swap, the asset store's disk, and uptime. When `nvidia-smi` fails, the GPU card says why and still shows which process holds the GPU;
- **Runs**, `/runs`, linked from the Monitor page: every step of every run of a runner store, as [docs/steps.md](docs/steps.md) defines them. A step shows its state, when it ran, its inputs and outputs with image previews and model downloads, metrics, checks, findings, decisions, error and log, and the progress of a running job. A gate that waits for a person is approved, passed or sent back for a redo from there. Rented GPUs show their pod, GPU type, state and cost against the ceiling, and one left running while no runner works on its batch, or a rental record that cannot be read, raises an alert and a count on the Monitor link;
- **QA findings**, `/monitor/qa`: one card per finding, with filters, a before-and-after slider for redraws and the prompt each redraw used;
- **Gallery**, `/gallery`: every drawn asset by kind, each as its current front, with the same search and filters as `/review/all`. An asset opens with all its current views at large size, a fullscreen viewer, and its rounds as a timeline, newest first; an image a later round only copied is shown once, in the round that drew it. The gallery only shows: a link leads to the asset in Review. Tiles load lazily from `/thumb/<path>?w=160` (also 320 and 640), PNGs the server shrinks itself and keeps in memory, so a phone never downloads the full images of a grid. An image it cannot shrink (not 8-bit RGB or RGBA, or interlaced) is sent as it is.
- **Review**, `/review`: a person approves an asset's current views or comments on them. A comment names views with tags in its text: `@front`, `@back`, `@left`, `@right` or `@top`, among the views the asset has. Each tag applies to the text after it, up to the next tag. Consecutive tags share one text, and text before the first tag is about the whole asset. Typing `@` offers the asset's views, an unknown tag is flagged before sending, and clicking a thumbnail while a comment is being written inserts its tag. It is keyboard-driven: `A` approves, `C` comments, `J`/`K` move between assets, `1`–`5` switch views, `F` opens the lightbox and `U` undoes within 10 s. `/review/waiting` and `/review/approved` list the decided assets. `/review/all` lists every drawn asset, whatever its state, with a search by name and filters by review status (to review, partly approved, waiting on a redraw, approved, not through QA), by QA status (open findings, findings closed, no findings) and by kind. Any asset opens from there with its current views, its history and its open QA findings, and takes Approve and Comment like the queue does; `J`/`K` and the previous and next buttons walk the filtered list;
- **Fleet**, `/fleet`: Tasks, their open Questions and results, served only when the config names a Fleet command.

The page updates live over server-sent events. Its layout follows the screen:

| Screen | Navigation |
| --- | --- |
| Wider than 1100 px | A 240 px sidebar; `[` or its last button collapses it to a 64 px rail, and the choice is kept. |
| 761 to 1100 px wide, or at most 500 px tall (a phone held sideways) | The rail. |
| At most 760 px wide and taller than 500 px | A bottom tab bar; the Review tab carries a switch between To review, Waiting, Approved and All. |

On a touch screen every control is at least 44 px, a sideways swipe on the review image changes the view, and the comment box moves to the top of the screen so it stays above the keyboard.

It needs Node 26 or later, which runs the TypeScript server directly. It reads runs through the core in `../core`, so the core's packages are installed too; TypeScript, the Node types and [Lucide](https://lucide.dev) icons (ISC) are used only to build.

```sh
(cd core && npm ci)
cd dashboard
npm ci && npm run build
node src/server.ts --config dashboard.json --host 127.0.0.1 --port 8780 --allowed-host dashboard.example
npm test                      # builds, then runs the end-to-end tests on a fixture store
npm run typecheck
```

The server answers only requests addressed to `--host`, a loopback name or a name given with `--allowed-host`, so a web page cannot reach it through DNS rebinding. Bound to `0.0.0.0`, it needs every name or address people use listed with `--allowed-host`.

The config is private: keep it outside the repository. The server reads `--config`, else the file named by `ASSETGEN_DASHBOARD_CONFIG`, else `$XDG_CONFIG_HOME/assetgen/dashboard.json` (`~/.config/assetgen/dashboard.json`) when it exists.

A config with no `projects` list describes one project, with id `default`, named after its `title`. Its store is `--store`, else `ASSETGEN_STORE`, else `store` in the config. Paths in a project are relative to its store unless absolute, and `~/` means the home folder. Every section is optional: a missing one leaves its panel empty.

```json
{
  "title": "Example project",
  "kinds": { "hero": "character", "monster": "creature" },
  "progress": {
    "coverage": "_pipeline/coverage.json",
    "manifests": "_pipeline/manifests",
    "done": "_pipeline/logs",
    "running": "generate\\.py manifests/(\\S+)\\.json",
    "driver": "run_all.sh",
    "driver_env": "MANIFESTS",
    "queue_file": "_pipeline/queue.txt"
  },
  "qa": { "findings": "/path/to/findings.json", "reviewed": "/path/to/sheets/index-*.json" },
  "review": {
    "decisions": "_pipeline/approvals.json",
    "views": { "tile": ["front", "top"] },
    "notify": [{ "name": "generator", "command": ["my-notifier", "send", "generator"], "intro": "Queue a redraw." }]
  },
  "fleet": { "command": ["fleet"], "request_label": "example.dev/request" },
  "device": { "sample_seconds": 5 },
  "palette": {
    "colours": [{ "role": "Base", "name": "ink black", "hex": "#0d0b10" }],
    "accents": [{ "name": "signal orange", "hex": "#ff5a1f" }],
    "assign": "crc32",
    "proposals": "_pipeline/palette-proposals.json",
    "notify": [{ "name": "generator", "command": ["my-notifier", "send", "generator"] }]
  }
}
```

| Key | What it reads |
| --- | --- |
| `project_config` | The path of the project's [project config](docs/project-config.md); a relative path is read from the private profile folder (`$ASSETGEN_PROFILES`, else `~/.config/assetgen/profiles`). Its kinds give the icon style (`humanoid` is `character`, `creature` is `creature`, `object` is `prop`), its views per kind and per asset replace `review.views`, its `steps` are used when the dashboard config has none, and each review item carries the asset's view rules. |
| `kinds` | Maps a kind to an icon style, over the project config's: `character`, `creature`, `armor`, `weapon`, `prop`, `tile`, `icon`, `item`, `vfx`, `surface`, `ui` or `brand`. A kind named like a style, or starting with one and a dash (`icon-class`), needs no entry. |
| `progress.coverage` | `rows` of `id`, `kind`, `status`, `round` (such as `r1+r1-top`, a round plus single-view rounds) and the `present` views. |
| `progress.manifests` | `<name>.json` with `round` and `assets` (`id`, `views`, `description`). |
| `progress.done` | `<name>.done` once a manifest has run. |
| `progress.running` | A regular expression on process command lines; group 1 names the manifest running now. |
| `progress.driver`, `driver_env` | The process that runs the queue, and its environment variable that lists it. `queue_file` is read when the driver is not running. |
| `qa.findings` | A list of `asset`, `view`, `round`, `file`, `severity`, `status`, `what`, `fix`, `queued_as`. |
| `qa.reviewed` | A glob of files listing the images QA has looked at: `asset`, `view`, `round`. |
| `review.views` | For a kind the project config does not name: the views to review for a kind, or for the style it maps to in `kinds`. Other views are neither shown nor waited for. Kinds not listed are reviewed on every view they have. |
| `device` | Device metrics, read from `proc` (default `/proc`), `sys` (default `/sys`) and `nvidia_smi` (default `["nvidia-smi"]`) every `sample_seconds`. |
| `palette.colours`, `palette.accents` | The named colours shown as swatches, grouped by `role`, and the glowing accents. `hex` is how the page shows a name. |
| `palette.assign` | `crc32`: an asset with no drawn accent is planned to get `accents[crc32(id) % count]`. An `accent` field on a manifest asset records the accent it was drawn with, and wins. |
| `palette.proposals`, `palette.notify` | The proposals file (`{"version": 1, "proposals": [{"id", "at", "status", "note", "changes", "notified"}]}`, written like the decisions file) and the commands told about each new proposal. |
| `review.notify` | Commands run on every comment, with `intro` and the message as the last argument. |

### Several projects

A `projects` list makes one dashboard for several stores. Each entry takes the keys above plus `id` (lower-case letters, digits and dashes; it is the URL), `name` (shown in the switcher), `store` and `profile` (the style profile, shown with the project). `fleet` and `device` sit at the top level and are shared; the device metrics, the disk included, follow the first project's store. The top-level `title` names the dashboard and defaults to `assetgen`. A single-store config's `title` names its one project, and the dashboard is called `assetgen`. `--store` and `ASSETGEN_STORE` apply only to a single-store config: with a `projects` list, `--store` is an error and the variable is ignored.

```json
{
  "projects": [
    { "id": "meadow", "name": "Meadow", "store": "~/stores/meadow", "profile": "meadow-style", "progress": { "coverage": "_pipeline/coverage.json" }, "review": { "decisions": "_pipeline/approvals.json" } },
    { "id": "harbor", "name": "Harbor", "store": "~/stores/harbor", "profile": "harbor-style", "progress": { "coverage": "_pipeline/coverage.json" }, "review": { "decisions": "_pipeline/approvals.json" } }
  ],
  "device": { "sample_seconds": 5 }
}
```

```text
/api/projects                 the dashboard title and every project's id, name and profile
/p/harbor/review              a page of the project harbor
/p/harbor/api/review          its data; /img, /thumb, /events and the POSTs work the same way
/review, /api/review          the URLs of a single-store dashboard: pages redirect to the first project, data is the first project's
```

The sidebar, or the app bar on a phone, carries a switcher when there are two projects or more; it keeps the section. Each project keeps its own store, palette, asset list (`progress.coverage`) and decisions file, written in the same `approvals.json` format, so the generator reads it as before.

### Run it as a service

A systemd user unit, `~/.config/systemd/user/assetgen-dashboard.service`:

```ini
[Unit]
Description=assetgen dashboard

[Service]
WorkingDirectory=%h/src/assetgen/dashboard
ExecStart=/usr/bin/node src/server.ts --host 127.0.0.1 --port 8780 --reuse-port
Restart=always

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now assetgen-dashboard
```

`--reuse-port` binds with `SO_REUSEPORT`, which Node supports on Linux and a few other systems, not on macOS. Two instances that both pass it share the port. So a unit under a new name can replace one already started with the flag, with no gap: start the new unit, check that it answers (`curl -fsS http://127.0.0.1:8780/api/projects`), then stop the old one. A restart of one unit stops it before it starts again, so it leaves a short gap. While both run, the kernel spreads connections between them, and each serialises writes to the decisions file only within its own process, so keep the overlap short. Without the flag a second instance fails with `EADDRINUSE`.

An asset is in the review queue when QA has reviewed every current view and has no open finding on any of them. A finding with no `view` covers every view of its round. Images are told apart by the hashes in the asset's `manifest.json`. A file that repeats an image already shown, such as a front copied into a view-only round as its reference, is not shown again. In a single-view round (`-back`, `-left`, `-right`, `-top`), `views/<round>/concept_<view>.png` wins over `concept.png`. Approving locks that round. An asset stays approved while every current image has a hash its approved round had, whatever the round is now called; the hashes are read from the manifest as it is now, so a round must not be redrawn in place. An approved image is never redrawn, but a view missing at approval time can still be drawn in a new round: the asset then comes back to the queue with that view marked new and the approval kept in its history. A comment asks for a redraw and runs every `review.notify` command. A new round puts the asset back in the queue. Any drawn asset can be decided on its current round, also one QA has not passed or one already decided; only approving an approved asset is refused. A comment on approved views reopens the views it tags and no other: the entry lists them in `reopens`, they stop counting as approved, and the notify message names the reopened views and the views that stay approved. A comment with no tag, or with text before the first tag, reopens every approved view. The decisions file is the record. It is written to a temporary file and renamed, so a reader never sees half a file:

```json
{"version": 1, "entries": [
  {"asset": "rock", "round": "r2", "views": ["front", "back"], "decision": "comment",
   "comment": "make it bigger", "view_comments": {"back": "no face on the back"},
   "text": "make it bigger @back no face on the back",
   "at": "2026-12-15T17:02:29+00:00", "notified": {"generator": true}}
]}
```

The latest entry for an asset and round decides. A comment is recorded first, without `notified`, which is added once the notify commands have run. A decisions file that does not parse is never overwritten: the review page says so and refuses to record until it is fixed or moved. The page has no login: serve it on a private network only.

## Profiles

A profile holds what one game needs. `generic` is the default; any other profile overrides parts of it. `subject` changes only the concept and views wording: one subject on a plain light grey background, with view prompts that fit any subject, not only characters.

A profile that belongs to one project stays out of this repository. Put its TOML file in the private profile folder: `$ASSETGEN_PROFILES`, else `$XDG_CONFIG_HOME/assetgen/profiles` (`~/.config/assetgen/profiles`). `assetgen profiles` lists the bundled and the private profiles together, and a private profile wins over a bundled one of the same name. A profile for every project goes in `src/assetgen/profiles/`.

An asset created with `--project <config> --kind <kind>` takes its concept, redraw and view prompts, and its views, from that [project config](docs/project-config.md): the core prints them with `node core/src/cli.ts project prompts`, so the view and pose rules are written once. Its profile still gives every other param. Without `--project`, the profile's prompts apply as before. Building those prompts needs Node and `npm ci` in `core/`.

| Key | generic | chibi | detailed |
| --- | --- | --- | --- |
| `concept.style` | low-poly game model, full body, A-pose, plain background | the same, chibi proportions, bold colours | stylized concept art, no low-poly ask |
| `game.height` (m) | 1.8 | 1.2 | 1.8 |
| `game.triangles` | 2000 | 2000 | 10000 |
| `game.texture_size` | 1024 | 512 | 1024 |
| `game.normal_map` (baked from the raw TripoSG mesh) | true | true | false |
| `game.outline` (inverted-hull shell, metres; 0 = off) | 0.006 | 0.006 | 0 |
| `game.colours` (flat palette instead of the texture; 0 = off) | 0 | 0 | 0 |
| `game.rig` | humanoid | humanoid | humanoid |

The outline is a second, single-sided material in the same skinned mesh, so it follows the rig in any glTF viewer. Toon or rim lighting is the game engine's shader, not part of the `.glb`.

## Measured on an RTX 2080 (8 GB)

| Stage | Model | Time | Peak VRAM |
| --- | --- | --- | --- |
| concept, from a prompt | FLUX.2 klein 4B, nf4, fp16 compute | 23–26 s alone, 4.3 s per asset in a batch | 3.1 GiB |
| concept, redrawing an image | FLUX.2 klein 4B, edit | 12.5 s per asset in a batch | 3.9 GiB |
| views (back, left, right) | FLUX.2 klein 4B, edit | 45–63 s alone, 27–44 s per asset in a batch | 3.1 GiB |
| cutout | BiRefNet | 6 s | |
| shape | TripoSG 1.5B, fp16 | 71–76 s | 5.6 GiB |
| game | Blender 5.3 (bpy), CPU | 24–33 s | |

## Models and licences

| Model | Licence | Revision |
| --- | --- | --- |
| [FLUX.2 klein 4B](https://huggingface.co/black-forest-labs/FLUX.2-klein-4B) | Apache 2.0 | e7b7dc27 |
| [Z-Image-Turbo](https://huggingface.co/Tongyi-MAI/Z-Image-Turbo) (optional: `concept.model`) | Apache 2.0 | f332072a |
| [BiRefNet](https://huggingface.co/ZhengPeng7/BiRefNet) | MIT | e2bf8e44 |
| [TripoSG](https://github.com/VAST-AI-Research/TripoSG) | MIT | weights 2c1c516d, code fc5c4099 |

TripoSG's `diso` CUDA extension is replaced by scikit-image marching cubes, so no CUDA compiler is needed. TripoSG evaluates its field only in a band around the surface; the stand-in fills the other cells from the nearest evaluated value and takes the outside sign from the band's outer rim. A constant far-field fill (as the first stand-in did) draws the octree's blocks as stair-steps.

## Store contract

`core/` holds the contract of an asset store in TypeScript: a schema for each document, readers that validate what they load, and a `verify` command (`node core/src/cli.ts verify --store PATH`), which checks every file of a store against the sha256 its manifest records. A store is the production layout with one `manifest.json` per asset, not the `asset.json` work folder described above. See [docs/store-contract.md](docs/store-contract.md); its tests are `cd core && npm test`. The runner in `core/src/runner/` queues batches and runs their jobs on workers, with the `init`, `run`, `status` and `queue` commands of the same CLI; see [docs/runner.md](docs/runner.md).

`core/src/mesh/` holds the quality checks: `node core/src/cli.ts check mesh|uv|texture|silhouette|lod` measures a glTF model or PNG images and judges the numbers against the thresholds passed in. See [docs/quality-checks.md](docs/quality-checks.md).

The Blender worker in `workers/blender/` runs model code, review renders, UV unwrapping and a self-intersection count as jobs of the runner. See [docs/blender-worker.md](docs/blender-worker.md).

`workers/klein/` is the image worker, FLUX.2 klein behind the runner's HTTP job endpoint; see [docs/image-worker.md](docs/image-worker.md).

The cutout stage in `core/src/stages/cutout/` runs BiRefNet's ONNX export in the runner's process, on the CPU or on CUDA; see [docs/cutout.md](docs/cutout.md).

## Driving it from an agent

[AGENTS.md](AGENTS.md) holds the rules and the gate. `.agents/skills/assetgen/SKILL.md` tells an agent session how to run the pipeline, read `asset.json`, look at the previews and re-run a stage with new params.

## Tests

```sh
just gate
```

`just gate` runs every check CI runs; [docs/ci.md](docs/ci.md) lists them. `just python` runs the Python ones alone: they run the game stage and the UI on a generated fixture, on the CPU. The GPU stages are proven by running the pipeline. `just private-content` keeps a private project's names out of this public repository; see [docs/private-content.md](docs/private-content.md).

The dashboard has its own tests: `cd dashboard && npm test`. They include browser checks at six screen sizes, which drive an installed Chromium over the DevTools protocol and are skipped when none is found; `CHROME_BIN` names another browser.
