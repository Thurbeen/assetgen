# Dashboard

`dashboard/` serves a web page for one or more projects, each an asset store: the folder with one sub-folder per asset. Every page of a project lives under `/p/<project id>/`, and each section has its own URL there:

- **Home**, `/home`, the landing page, answers what happens and what you do. Four blocks, each a list of items with a text, who acts (you, the runner, or an agent by name) and, where there is one, a link to the page that handles it. **Running now** opens with "n of m running on the local machine, k queued" while local work runs or waits, where m is the largest `slots` of those steps, then lists the runner's jobs in progress, grouped by stage, and the project's Fleet Tasks whose `agentState` is `working` and whose `sessionState` is `Running`. **Waiting on you** lists the assets at each user gate, stage reviews that wait for approval, open Fleet Questions and running Tasks whose `agentState` is `attention` and that have no open Question. **Blocked** names one cause per item: stopped by you (a batch stopped with `stop`, with its reason), rentals off (work queued on a rented lane while `rentals.enabled` is not true in `_pipeline/settings.json`), waiting on a gate (a finished stage that waits on its QA or checks gate, which belongs to the QA review or the checks, not to you), or failed (a failed stage or gate step, or a refused batch, which the runner does not retry). **Recent** lists the 7 latest finished or failed jobs, newest first, and the 3 first Fleet results in Fleet's list order. An empty block says what would fill it. With more than one project, Home also lists them, each linking to its own Home. `GET /api/home` returns `projects`, `running`, `waiting`, `blocked` and `recent`; `/` redirects to the first project's Home;
- **Overview**, `/overview`, reached from the "Counters: Overview" link at the end of Home rather than from the navigation, where Home stands in for it and stays marked on this page: coverage and review counts and, when `palette` is configured, the colour design. That covers the named swatches, how the glowing accents spread over assets and kinds with thumbnails, and palette proposals. A person proposes changes with a live preview: adjust, add or remove a colour, change an accent, reassign an accent for an asset or a kind, or state a spread rule. Each proposal also carries a note. The dashboard never edits the palette itself: a proposal is written to `palette.proposals` and announced through `palette.notify`. The generator records its status there: `proposed`, `sampled`, `accepted` or `rejected`;
- **Monitor**, `/monitor`: coverage by kind, the batch running now and its queue, images per hour, the latest images and whether the GPU is in use. When `device` is configured, it also shows device metrics with sparklines of the last 10 minutes, and the Overview shows a one-line summary. The metrics cover the GPU (load, VRAM, temperature, power), CPU (overall, per core, temperature), memory and swap, the asset store's disk, and uptime. When `nvidia-smi` fails, the GPU card says why and still shows which process holds the GPU;
- **Runs**, `/runs`, linked from the Monitor page: every step of every run of a runner store, as [steps.md](steps.md) defines them. A step shows its state, when it ran, its inputs and outputs with image previews and model downloads, metrics, checks, findings, decisions, error and log, and the progress of a running job. A gate that waits for a person is approved, passed or sent back for a redo from there. Rented GPUs show their pod, GPU type, state, cost against the ceiling and the outputs brought back from them (files, size, retries), and a step run on one shows the same; while a step's outputs are on their way back its progress names the file, and one left running while no runner works on its batch, or a rental record that cannot be read, raises an alert and a count on the Monitor link;
- **Workflow**, `/workflow`: the project's workflow. It opens on its stages, one row per lane of the [workflow](steps.md#workflow), named by the lane's label and listing its stages; a gate sits in the row of the stage it approves, and a stage outside every lane has a row of its own. A row shows the state chip of its most urgent state, its counts and why it is blocked. A row of local stages with work running or queued counts "n of m running", m being the most jobs its workers run at once. A step of a refused batch is failed and one of a stopped batch is blocked. Show steps opens the interactive graph, drawn left to right, and Show stages goes back; the browser keeps the choice. One state vocabulary holds on every row, node, panel and on the Runs page: queued, running, waiting for you, blocked, done and failed. A running stage shows its percent when the worker reports progress. A queued step that the runner can start says how many jobs are ahead of it ("queued · 2 ahead"); on the Runs page it also says, while a job runs, when it starts, as long as the running job and every job ahead of it (not the step itself) have a history of the same stage and worker, run locally one at a time, and the running job is not yet past its median ("starts in about 5 min", from the same medians as the estimate). Without that history it gives no time. `GET /api/workflow/graph` derives it from the steps of the queue's batches and the lanes and gates of the [workflow](steps.md#workflow), so a stage the lanes do not name has no node, and a project config's `workflow` changes the graph. A stage of the lanes that no batch has run yet is a planned node, drawn with a dashed outline, and so is a gate none of whose stages has run. A planned stage hangs after the stage before it in lane order, because the spec gives no `needs` before a batch exists, so an empty store shows every stage and gate in order (previews, gate 1, batch A and so on), and a lane such as the adapter loop hangs after the last stage of the lane above it until a batch says otherwise. A node is a stage, a user gate (after the stage it approves) or a rented batch (a stage in a rented lane); it says where it runs, `local` or `rental`, and counts the assets at it by their latest run in that vocabulary, with the reasons of the blocked ones. An asset that picked its design and waits for a rental (`waits-on-rental`) counts as blocked on the first stage after the previews in lane order, with the reason "rentals off" when `rentals.enabled` is not true, else "batch A waits for a rental", and the panel lists it. An edge is a stage's `needs`, routed through the gate that approves its stage; a node's rank is the longest path to it from a source. Agents show as chips on the node whose name, or label, a Fleet Task's `step` label holds (see `fleet.labels`).
  - Pan by dragging, zoom with the wheel or a pinch, or with the Zoom in, Zoom out and Fit buttons. Panning stops once the edge of the graph reaches the edge of the view, so the graph never leaves it. With focus on the canvas, `+` and `-` zoom, `0` fits and the arrow keys pan. Tab moves between the nodes, each a button whose label states its counts, and Enter or Space opens one. Fit never zooms out below a scale where a node's label is 12 px high: when the graph does not fit at that scale it opens at that scale from the first node, and you pan to the rest. This keeps the 45 px touch targets as well. A project whose store has no run says "Nothing has run yet: every stage is planned."
  - Opening a node shows its panel, beside the graph and below it on a narrow window: the assets at it with their state and a link to their run, its blocked reasons, its agents, and for a rented lane its pods and the cost of the lane, and for an adapter lane its rounds. At a user gate each waiting asset keeps its actions: approve and ask for a redo, and at gate 1 the designs of every preview round of the asset, newest round first and each round labelled, with the number of designs it drew and a Pick button that picks a design in its own round, which records the pick and queues batch A (`POST /api/designs/pick` with `asset`, `round`, `design` and optionally `replace`; the project needs a `project_config`). Once an asset has a pick, its run keeps the designs on offer: it lists the picks newest first, with a Restore button on each earlier one, and warns when the current pick already started a later stage, in which case a new pick is sent with `replace` and keeps that stage's outputs. Without a `batch_a` template or with rentals off, the pick is recorded, nothing is queued, the answer is `{"batch": null, "waiting": "batch A waits for a rental"}`, and the asset waits at batch A for a rental. Such a pick, from any round, is refused while the asset's newest batch A would still draw (queued, running, waiting or failed). The panel links to the assets in Review (`/review/all?assets=a,b`), to the Runs page and, at a gate, to the run of the first asset that waits on you, opened and scrolled to its approve action. A pick, a restore and a redo first ask for a confirm that shows the run's estimate: where it runs, about how long, and its rented-GPU cost, or "no history yet" ([estimates](rental.md#estimates-and-the-agent-cap)); `GET /api/estimate` gives it, with `asset` and `stage` for a redo, or `asset`, `round` and `design` for a pick, and `null` when a pick would queue nothing. Each stage node and stage row that would run (queued, blocked or planned) shows its estimate for one asset. A pick, an approval or a redo that carries the `x-assetsmith-task` header, or that does not come from the dashboard page (no same-origin `Origin`), counts as an agent's, and is refused with 409 when it would rent and its estimate is over `rentals.agentCap` or unknown. A failed or refused run on the Runs page shows what it cost. At a stage node, each asset that is not done or running has a Run only this stage button: it asks with the estimate of that stage alone, then queues that stage for that asset and nothing after it ([runner](runner.md#stopping-after-a-stage-and-running-one-stage-alone)). When the stage's inputs are not ready the button is greyed, with the blocked reason as its title. A graph node or stage row whose assets are blocked, with none queued, running, waiting for you or failed, is greyed and shows its reason. On the Runs page, a queued or waiting run whose shape is not done has a Stop after shape button when a stage comes after shape. A run that will stop says so, with a Don't stop button. A stopped run has a Release button, which runs its held stages at the next run. A warning shows once the rental spend passes 80 % of the ceiling. The Workflow link counts the assets that wait on you.
  - The graph refreshes on every live summary event while the page is shown (skipping one while the last fetch runs) and after an action, and keeps its pan, zoom, selection and focus; the page fetches the steps only while the panel of a user gate is open. A project with no batch in the queue shows its planned nodes only;
- **QA findings**, `/monitor/qa`: one card per finding, with filters, a before-and-after slider for redraws and the prompt each redraw used;
- **Gallery**, `/gallery`: every drawn asset by kind, each as its current front, with the same search and filters as `/review/all`. An asset opens with all its current views at large size, a fullscreen viewer, and its rounds as a timeline, newest first; an image a later round only copied is shown once, in the round that drew it. The gallery only shows: a link leads to the asset in Review. Tiles load lazily from `/thumb/<path>?w=160` (also 320 and 640), PNGs the server shrinks itself and keeps in memory, so a phone never downloads the full images of a grid. An image it cannot shrink (not 8-bit RGB or RGBA, or interlaced) is sent as it is.
- **Review**, `/review`: a person approves an asset's current views or comments on them. A comment names views with tags in its text: `@front`, `@back`, `@left`, `@right` or `@top`, among the views the asset has. Each tag applies to the text after it, up to the next tag. Consecutive tags share one text, and text before the first tag is about the whole asset. Typing `@` offers the asset's views, an unknown tag is flagged before sending, and clicking a thumbnail while a comment is being written inserts its tag. It is keyboard-driven: `A` approves, `C` comments, `J`/`K` move between assets, `1`–`5` switch views, `F` opens the lightbox and `U` undoes within 10 s. `/review/waiting` and `/review/approved` list the decided assets. `/review/all` lists every drawn asset, whatever its state, with a search by name and filters by review status (to review, partly approved, waiting on a redraw, approved, not through QA), by QA status (open findings, findings closed, no findings) and by kind. Any asset opens from there with its current views, its history and its open QA findings, and takes Approve and Comment like the queue does; `J`/`K` and the previous and next buttons walk the filtered list;
- **Fleet**, `/fleet`: the agents working on the project. Each Fleet Task shows its role, phase and current step, its open Questions with their text, its Findings, its latest result and its open changes, with links to the assets and runs it works on. The page is served only when the config names a Fleet command. By default it only reads: it runs `fleet list task --json` and `fleet list changerequest --json`. Two switches add more, each off unless set: actions on Tasks and an interactive view of a Task's terminal (see [Fleet actions and terminals](#fleet-actions-and-terminals)). The dashboard never writes Fleet's store: every action is a `fleet` command.

The page updates live over server-sent events. Its layout follows the screen:

| Screen | Navigation |
| --- | --- |
| Wider than 1100 px | A 240 px sidebar; `[` or its last button collapses it to a 64 px rail, and the choice is kept. |
| 761 to 1100 px wide, or at most 500 px tall (a phone held sideways) | The rail. |
| At most 760 px wide and taller than 500 px | A bottom tab bar; the Review tab carries a switch between To review, Waiting, Approved and All. |

The sidebar footer holds a live counter, "n running · m waiting for you", that opens Runs. The page title starts with the same counts while either is above zero, and the desktop app's window title follows it.

Every image preview shows the whole image, scaled to fit its box on a neutral grey, never cropped; the fullscreen viewer is there to zoom in.

The image detail in Review and the fullscreen viewer have a collapsible **Provenance** panel for the image shown: the exact prompt that drew it, with a Copy button, then the model and its revision, seed, steps, guidance, size, reference images, adapters with the start of their hash, and the profile or style the prompt was built with. `GET /p/<project>/api/provenance?path=<asset>/<file>` reads them from the stage that produced the file in the asset's `manifest.json`: the draw of a klein job (`params.draws`), the metrics of a Python stage (`prompt`, or `prompts` by output file), or the `prompt` of a version 1 stage. An image whose stage recorded no prompt, such as a cutout or a rig-pose image brought in from outside, says so. The panel also shows the provenance the file carries ([runner](runner.md#provenance-in-the-files)): its run, params hash and tools, and its stage and round when the manifest names no stage for the file. A PNG or `.glb` that carries none, because it was made before files carried it or saved again by another program, shows a notice. In a runner store the panel has a **Rerun from here** button, and so does each produced stage of a run on the Runs page: it asks with the estimate of that stage alone and the params of its record, each one editable, then queues the stage again as a new round ([runner](runner.md#stopping-after-a-stage-and-running-one-stage-alone)).

On a touch screen every control is at least 44 px, a sideways swipe on the review image changes the view, and the comment box moves to the top of the screen so it stays above the keyboard.

It needs Node 26 or later, which runs the TypeScript server directly. It reads runs through the core in `../core`, so the core's packages are installed too; TypeScript, the Node types and [Lucide](https://lucide.dev) icons (ISC) are used only to build. The build also copies [xterm.js](https://xtermjs.org) and its fit and WebGL addons (MIT) into the page for the terminal view. It exports the favicon and the web app icons from `brand/` with the Tauri CLI (see [desktop app](desktop-app.md#icon)); the web app manifest takes its name from `title`.

```sh
(cd core && npm ci)
cd dashboard
npm ci && npm run build
node src/server.ts --config dashboard.json --host 127.0.0.1 --port 8780 --allowed-host dashboard.example
npm test                      # builds, then runs the end-to-end tests on a fixture store
npm run typecheck
```

`--port 0` binds a free port, and the line the server prints once it listens names that port. The tests start every server this way, through `test/dashboard-server.ts`, so two test files never share a port.

The server answers only requests addressed to `--host`, a loopback name or a name given with `--allowed-host`, so a web page cannot reach it through DNS rebinding. Bound to `0.0.0.0`, it needs every name or address people use listed with `--allowed-host`.

The config is private: keep it outside the repository. The server reads `--config`, else the file named by `ASSETSMITH_DASHBOARD_CONFIG`, else `$XDG_CONFIG_HOME/assetsmith/dashboard.json` (`~/.config/assetsmith/dashboard.json`) when it exists.

A config with no `projects` list describes one project, with id `default`, named after its `title`. Its store is `--store`, else `ASSETSMITH_STORE`, else `store` in the config. Paths in a project are relative to its store unless absolute, and `~/` means the home folder. Every section is optional: a missing one leaves its panel empty.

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
  "fleet": {
    "command": ["fleet"],
    "request_label": "example.dev/request",
    "labels": { "project": "example.dev/project", "role": "example.dev/role", "step": "example.dev/step", "asset": "example.dev/asset", "run": "example.dev/run" }
  },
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
| `batch_a` | The path of the batch A template that a pick at gate 1 queues: a JSON object with `name`, `project`, `rental`, and optionally `image` and `cutout`, as `pickDesign` takes it ([gate 1](image-worker.md#designs-and-gate-1)). A relative path is read from the private profile folder, like `project_config`. Without it, a pick is recorded and batch A waits for a rental. |
| `batch_b` | The path of the batch B template, a batch without `assets`, that approving [gate 2](steps.md#gate-2) on the Runs page queues with the kept seed. A relative path is read from the private profile folder, as `project_config` is. With none, gate 2 is approved with `assetsmith gate-2 approve`. |
| `project_config` | The path of the project's [project config](project-config.md); a relative path is read from the private profile folder (`$ASSETSMITH_PROFILES`, else `~/.config/assetsmith/profiles`). Its kinds give the icon style (`humanoid` is `character`, `creature` is `creature`, `object` is `prop`), its views per kind and per asset replace `review.views`, its `steps` are used when the dashboard config has none, and each review item carries the asset's view rules. |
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
| `fleet.command` | The `fleet` command and its leading arguments, such as `["fleet", "--config", "/path/fleet.toml"]`. Without it, the Fleet page is off. |
| `fleet.request_label` | The Task label shown as the request a Task works on. |
| `fleet.labels` | The Task label keys the agent view reads. `project`, by default `assetsmith.dev/project`: the dashboard shows and acts on a Task only when this label holds the project's id. Every other Task on the machine is never listed, and a message, pause, wake or terminal for one is refused with 404. A Task started from a template gets the label. `role`, by default `assetsmith.dev/role`: such as generation, review, coordinator or training. `step`: the workflow step. When a Task has no `step` label, its latest Artifact, Decision, Ruling or Draft is shown instead. `asset` and `run`: comma-separated asset ids (spaces around a comma are ignored) and batch names, linked to the asset in Review and to the Runs page. Set them when the Task is created, or later with `fleet label task <task> KEY=VALUE`. |

## Several projects

Each project may name a `bulk` folder next to its `store`: the bulk root its runner writes new outputs to (see [bulk storage](runner.md#bulk-storage)). A top-level `bulk_root` is the machine's default: a project with no `bulk` uses `<bulk_root>/<project id>`, and a single-store config uses `bulk_root` as it is. The runner of that project takes the same folder as `--bulk` or `BULK_ROOT`. The dashboard serves files from both places and labels each file of a run with where it lives, synced store or bulk disk.

A `projects` list makes one dashboard for several stores. Each entry takes the keys above plus `id` (lower-case letters, digits and dashes; it is the URL), `name` (shown in the switcher), `store` and `profile` (the style profile, shown with the project). `fleet` and `device` sit at the top level and are shared; the device metrics, the disk included, follow the first project's store. The top-level `title` names the dashboard and defaults to `assetsmith`. A single-store config's `title` names its one project, and the dashboard is called `assetsmith`. `--store` and `ASSETSMITH_STORE` apply only to a single-store config: with a `projects` list, `--store` is an error and the variable is ignored.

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

## Fleet actions and terminals

Two switches under `fleet`, both off by default, add controls to the Fleet page (`terminal_input` is a third, for typing):

```json
"fleet": {
  "command": ["fleet"],
  "orchestration": true,
  "terminal_view": true,
  "templates": { "review step": "~/.config/assetsmith/fleet-templates/review-step.json" },
  "access": { "secret_file": "~/.config/assetsmith/fleet-secret", "tailnet_logins": ["someone@example.test"] },
  "audit": "~/.local/state/assetsmith/fleet-actions.jsonl"
}
```

| Key | What it does |
| --- | --- |
| `orchestration` | Adds the actions in the table below. |
| `terminal_view` | Adds a view of a Task's terminal. It is read-only except for the desktop app, and for everyone allowed when `terminal_input` is `true`. |
| `terminal_input` | Lets every allowed caller type into a Task's terminal, not only the app. Off unless `true`. |
| `templates` | Names the Task templates a step starts from. Each is a JSON file: `budget` (text shown before a start), `variables` (names filled in on the page) and `tasks` (Fleet Task manifests, where `{{name}}` stands for a variable). |
| `access.tailnet_logins` | Logins that may act when `tailscale serve` is in front of the dashboard. The `Tailscale-User-Login` header is trusted only on a connection from loopback, which is where `tailscale serve` connects from. |
| `access.secret_file` | A file holding a secret. A caller who sends it as `X-Assetsmith-Secret` may act. The page asks for it once and keeps it in the tab's session storage. The file is read on every request, so it can be changed without a restart. |
| `audit` | A JSON Lines file. Each action appends when, who, the command with the message text left out, and the exit code. |

The [desktop app](desktop-app.md) passes a random launch token in `ASSETSMITH_APP_TOKEN` and puts it in its window's session storage; the server takes it like the secret, as the caller `app`.

Without an allowed login, the secret or the launch token, every action and the terminal answer 401. Every Fleet request must also carry the header `X-Assetsmith-Fleet: 1`, which the page sends. Another site cannot send it without a CORS preflight, which the dashboard never answers. Actions are POSTs that need JSON and the same origin as the page. Task names and Question ids are checked before Fleet is called. Arguments go to `fleet` as separate arguments, never through a shell. At most 20 actions run in a minute, or `actions_per_minute`.

| Action | Command |
| --- | --- |
| Answer a Question | `fleet send <task> --answers <id> -- <text>` |
| Message | `fleet send <task> -- <text>` |
| Pause | `fleet pause <task>` |
| Wake | `fleet attach --wake --json <task>` (the stream it names is not opened) |
| Start a step's agents | `fleet apply --create-only -f -` for each of the template's Tasks, set `dispatch: false` |
| Dispatch | `fleet apply -f -` with the same Tasks set `dispatch: true` |
| Cancel a start | `fleet delete task <name>` for each Task |

A message, an answer, a wake and a start each ask for confirmation first, since each can spend tokens. A start shows each Task's harness, model, host, idle pause and the template's budget, and creates the Tasks undispatched. `--create-only` makes Fleet refuse a Task name that already exists, so a start never changes a Task it did not create. When one name is refused, the Tasks the start already created are deleted. A start belongs to its project and is dispatched or cancelled once. An undispatched start left for more than 15 minutes stays in Fleet, undispatched, until it is deleted with `fleet delete task`. A second confirmation dispatches them; cancelling deletes them before anything ran. A dispatch or cancel that fails can be tried again for 15 minutes. Fleet has no token or spend ceiling on a Task, so the budget is a note, not a limit.

The terminal view runs `fleet attach --json <task>`, starts the stream it names, and relays the session's snapshot and output to the page, where [xterm.js](https://xtermjs.org) (MIT) draws it with its WebGL renderer (falling back to the DOM renderer when the context is lost or unavailable) and fits it to the dialog. The first event of a view is `ready`, with `{"id", "typing"}`: a random 128-bit id for that view and whether the caller may type. The first frame written to the stream is a `resize`, which sizes the session's screen for every viewer, as attaching from a terminal does. At most four terminal views are open at once, and a slow viewer slows the relay rather than filling memory.

**Typing.** The desktop app (the `app` caller) may type. Any other caller may only when `fleet.terminal_input` is `true`, a new key that is off by default. Typing has one route: `POST /api/fleet/terminal/input` with the body `{"id", "input"?, "paste"?, "resize"?: {"rows", "cols"}}`, which needs the `X-Assetsmith-Fleet` header and an allowed identity like every Fleet request. It writes `input` as an input frame (`0x81`), `paste` as a paste frame (`0x82`) and `resize` as a resize frame (`0x83`) to that view's stream, and nothing else is ever written to a session. A caller who may not type gets 403 for `input` and `paste` but may still resize; an unknown or closed id is 404; rows and cols outside 10 to 500 are 400; a body over 1 MiB is 413. `GET /api/summary` carries `fleetControl.typing`: `"app"` (only the app), `"config"` (every allowed caller) or `false`; the Fleet button says "Terminal" when typing is available to the page and "Terminal (read-only)" otherwise.

| Key | What it does |
| --- | --- |
| Click, or opening the view in the app | Focuses the terminal. A ring marks it and the status line reads "Typing into <task> · Shift+Esc to leave"; unfocused it reads "Not focused · click to type". |
| Shift+Esc | Leaves the terminal and moves focus to Close. Plain Esc goes to the agent. |
| Ctrl+Shift+C | Copies the selection. |
| Ctrl+Shift+V, or a native paste | Pastes through the terminal, which brackets it when the program asks for that. |

Keystrokes are sent once per animation frame, in order. Typed text waits in one buffer of at most 64 KiB, sent by one request at a time; past the cap new input is dropped with one toast. A send that gets 429 or 503 is retried after 200 ms, doubling up to 3 s, with one toast, because the server wrote nothing. A network error, a 5 s timeout or any other failure stops typing, so a keystroke is never sent twice, and the status line reads "Typing stopped: <reason> · reopen the terminal". A session that stops reading its stream gets 429 while more than 1 MiB waits to be written. The view resizes the session when the window or dialog changes size, after a short pause.

**Waiting on you.** A Task whose `agentState` is `attention` shows "<task> waits on you: a permission prompt. Answer in the terminal." above the terminal and a badge on its card. The Fleet page re-reads the Tasks every 3 seconds, so the banner appears and clears without reloading. Fleet's Task JSON names no rule for it, so the text is always "a permission prompt".

The trust boundary is the machine's user account. Any process that runs as that user can already run `fleet` and read the secret file, so the dashboard adds nothing to what it can do. `GET /api/settings` shows the store paths and the config file path to whoever can reach the port, as the other read routes show store contents; it is loopback by default. Another user on the same machine could connect over loopback and send a `Tailscale-User-Login` header, though. On a machine shared with other users, leave `tailnet_logins` empty and use the secret alone. Only `tailscale serve` may forward to the dashboard over loopback: another proxy there would pass on a `Tailscale-User-Login` header its client wrote.

## Setup wizard

`/welcome` walks someone with no terminal habit from a fresh install to a working project. With no dashboard config, no `--store` and no `ASSETSMITH_STORE`, the server still starts, sends `/` there and answers nothing else but static files. Settings links to it later ("Open the setup wizard"). Every step shows what it found and one action, and can be skipped; the step and the skipped steps are kept in `onboarding.json` beside the dashboard config, so the wizard resumes where it stopped.

| Step | What it checks | Its action |
| --- | --- | --- |
| Fleet | `fleet` on the `PATH`, then in `~/.local/bin`, `~/.local/lib/thurbox/current/bin`, `~/.cargo/bin` and `~/.npm-global/bin`; its `--version`; `fleet doctor`, with its `warn` and `fail` lines | Not found: the official fleet-only install command and the address of Fleet's install page, each with a Copy button, and Check again. The app never downloads or runs an installer. |
| Agent harness | `claude` and `codex` in the same places, and whether each is signed in by the exit code of its own `claude auth status --json` or `codex login status` | Not signed in: the harness's own login command (`claude auth login`, `codex login`) with a Copy button. The status output is not kept or shown, and the app never sees a credential. |
| First project | The profiles, bundled and private, and the config's `bulk_root` | Name, id, kind of game asset (a style profile), synced store folder and bulk folder, which is `<bulk_root>/<id>` when `bulk_root` is set and the field is left empty. |
| Done | | Open Home for the new project. Rentals stay off. |

Creating a project marks its store with `_pipeline/store.json`, as `node core/src/cli.ts init` does, creates the bulk folder, appends `{id, name, profile, store, bulk}` to the `projects` list of the config (`--config`, else `ASSETSMITH_DASHBOARD_CONFIG`, else `~/.config/assetsmith/dashboard.json`, written whole and renamed) and reloads the projects. It is refused, and nothing is written, when the id is listed already, the store or bulk folder is inside a store or a folder of another project, or holds one, or is not empty, or when the config describes one store without a `projects` list or the dashboard runs one store from `--store` or `ASSETSMITH_STORE`. Folders are compared after following symbolic links.

`GET /api/onboarding` returns the detection, `POST /api/onboarding/progress` takes `{step, skipped}` and `POST /api/onboarding/project` takes `{id, name, profile, store, bulk}`. They need the `X-Assetsmith-Fleet` header and the app's launch token, or, once a project has `fleet.access`, an allowed login or the secret; a browser without them is asked for the secret.

## Settings

Settings, `/settings`, opens from the gear next to "Collapse sidebar" in the sidebar footer (the rail's footer on narrow screens, the app bar on phones), not from the navigation, which keeps its size. The gear is marked current on this page.

`/p/<id>/settings` has two sections.

**Storage roots** lists every project in the config with its synced store and its bulk folder, whether each exists, the free space of each disk and the number of asset folders, then the default bulk root (`bulk_root`) and the path of the dashboard config file. A project whose id is `default` shows a hint to set a real id, because bulk outputs land in `<bulk root>/<project id>/`.

Change, next to each folder, opens a dialog. It checks the new folder first and shows the free space, what the old folder holds and what the new one holds. A folder is refused when it cannot be created or written, when a store would be inside another project's store, when a bulk folder would be inside a store or hold one, and while a run of the project holds the runner lock of its current or new store or one of its batches is running or waiting. A single-store config whose store comes from `--store` or `ASSETSMITH_STORE` refuses every change, since the config file does not name that store. When the new folder is empty while the old one holds files, the person confirms that they will move the files themselves. Save writes `store`, `bulk` or `bulk_root` in the config file and creates the new folder. It never moves, copies or deletes a file: the files already in the old folder stay there, and a synced store (a Nextcloud folder, for example) loses its server copy of any file moved out of it. Before each write the previous config is copied to `$XDG_STATE_HOME/<config folder name>/config-backups/`, never next to the config. The dashboard uses the new folder at once, a runner from its next start. The action is `POST /p/<id>/api/settings/roots` with one of `store`, `bulk` or `bulkRoot`, and `confirmEmpty`; with `check: true` it only answers the check.

**GPU rental** shows the provider (RunPod), whether a key is stored in the OS keychain through libsecret (Linux; the key is never shown). Without `secret-tool` the page says the keychain is unavailable, and when it does not answer within 2 seconds, unknown. One keychain entry serves every project, so Save key and Remove key apply to all of them, whether rentals are enabled and the ceiling, both from the store's `_pipeline/settings.json`. Its actions:

| Action | What it does |
| --- | --- |
| Save key | `secret-tool store --label "assetsmith rental key" service assetsmith kind rental provider runpod`, with the key on stdin. It is never in an argument, a file, a log or the audit file. |
| Remove key | `secret-tool clear service assetsmith kind rental provider runpod`. |
| Test | Lists the account's pods with the key stored in the keychain, never `RUNPOD_API_KEY` (`GET /pods`, read-only) on `rentals.baseUrl` or the RunPod API. It creates nothing. |
| Turn rentals on or off | Writes `rentals.enabled` in `_pipeline/settings.json` and keeps the other keys. Rentals are off until switched on, and turning them on asks for confirmation that shows the ceiling. Turning them off asks for none. |

`secret-tool` is the command line tool of libsecret, the keychain interface on Linux. The dashboard runs it asynchronously, so a locked keyring stalls no other route; `ASSETSMITH_SECRET_TOOL` names another program in its place. The same keychain entry is the key `assetsmith run` uses when `RUNPOD_API_KEY` is unset (see [rental](rental.md#settings)).

The actions are `POST /api/settings/<action>` and need the same identity, header, JSON and origin as the [Fleet actions](#fleet-actions-and-terminals), and are written to the same `audit` file and counted in `actions_per_minute`. They need `fleet.access` (and so `fleet.command`) but not `fleet.orchestration`. With no allowed login or secret configured they answer 401 and the page shows them disabled.

## Run it as a service

A systemd user unit, `~/.config/systemd/user/assetsmith-dashboard.service`:

```ini
[Unit]
Description=assetsmith dashboard

[Service]
WorkingDirectory=%h/src/assetsmith/dashboard
ExecStart=/usr/bin/node src/server.ts --host 127.0.0.1 --port 8780 --reuse-port
Restart=always

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now assetsmith-dashboard
```

`--reuse-port` binds with `SO_REUSEPORT`, which Node supports on Linux and a few other systems, not on macOS. Two instances that both pass it share the port. So a unit under a new name can replace one already started with the flag, with no gap: start the new unit, check that it answers (`curl -fsS http://127.0.0.1:8780/api/projects`), then stop the old one. On SIGTERM the dashboard closes its listener at once, so the kernel sends new connections to the other instance. It answers the requests already in flight, ends its event streams, which the page reopens on the other instance, stops any terminal relay it runs, and exits within 10 seconds. A terminal view stops there and is opened again by hand. A restart of one unit stops it before it starts again, so it leaves a short gap. While both run, the kernel spreads connections between them, and each serialises writes to the decisions file only within its own process, so keep the overlap short. Without the flag a second instance fails with `EADDRINUSE`.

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

## Tests

`cd dashboard && npm test` builds the page, then runs the end-to-end tests on a fixture store. They include browser checks at six screen sizes, which drive an installed Chromium over the DevTools protocol and are skipped when none is found; `CHROME_BIN` names another browser.
