# Dashboard

`dashboard/` serves a web page for one or more projects, each an asset store. Every page and API route of a project lives under `/p/<project id>/`: `/p/harbor/review` is a page, `/p/harbor/api/review` its data, and `/img`, `/thumb`, `/events` and the POSTs follow the same pattern. `/api/projects` lists the projects. The bare URLs (`/review`, `/api/review`) answer for the first project: pages redirect to it, data is its own.

The `thurcast` command line calls the same operations as the API routes in-process (see [local pipeline](local-pipeline.md)), so `thurcast --help` lists what the page can do.

```sh
(cd core && npm ci)
cd dashboard
npm ci && npm run build
node src/server.ts --config dashboard.json --host 127.0.0.1 --port 8780 --allowed-host dashboard.example
npm test
```

It needs Node 26 or later, which runs the TypeScript server directly. `--port 0` binds a free port and the line the server prints once it listens names it; the tests start every server this way, so two test files never share a port.

The server answers only requests addressed to `--host`, a loopback name or a name given with `--allowed-host`, and answers any other `Host` with 421. This stops a web page from reaching it through DNS rebinding. Behind a proxy or on a tailnet, list every name people use, and send the port in the `Host` header.

## Config

The config is private: keep it outside the repository. The server reads `--config`, else `THURCAST_DASHBOARD_CONFIG`, else `$XDG_CONFIG_HOME/thurcast/dashboard.json` when it exists. A config with no `projects` list describes one project, id `default`, whose store is `--store`, else `THURCAST_STORE`, else the config's `store` key; with none of them the server refuses to start that project. Paths are relative to the store unless absolute, and `~/` is the home folder. Every section is optional.

```json
{
  "title": "Example project",
  "project_config": "example.json",
  "batch_a": "example-batch-a.json",
  "batch_b": "example-batch-b.json",
  "progress": { "coverage": "_pipeline/coverage.json", "manifests": "_pipeline/manifests", "done": "_pipeline/logs" },
  "qa": { "findings": "/path/to/findings.json", "reviewed": "/path/to/sheets/index-*.json" },
  "review": {
    "decisions": "_pipeline/approvals.json",
    "notify": [{ "name": "generator", "command": ["my-notifier", "send", "generator"], "intro": "Queue a redraw." }]
  },
  "fleet": { "command": ["fleet"], "labels": { "project": "example.dev/project" } },
  "palette": { "proposals": "_pipeline/palette-proposals.json", "notify": [{ "name": "generator", "command": ["my-notifier", "send", "generator"] }] }
}
```

The files other tools write or read:

| Key | The file |
| --- | --- |
| `project_config`, `batch_a`, `batch_b` | The [project config](project-config.md) and the batch templates a pick at [gate 1](image-worker.md#designs-and-gate-1) and an approval at [gate 2](steps.md#gate-2) queue. A relative path is read from the private profile folder (`$THURCAST_PROFILES`, else `~/.config/thurcast/profiles`). Without `batch_a`, a pick is recorded and batch A waits for a rental. |
| `progress.coverage` | Written by a live store's generator: `rows` of `id`, `kind`, `status`, `round` (a round plus single-view rounds, such as `r1+r1-top`) and the `present` views. In a single-view round, `views/<round>/concept_<view>.png` wins over `concept.png`. |
| `progress.manifests`, `progress.done` | `<name>.json` with `round` and `assets` (`id`, `views`, `description`, optionally `accent`), and `<name>.done` once it ran. |
| `progress.running`, `driver`, `driver_env`, `queue_file` | A regular expression on process command lines whose group 1 names the manifest running now; the process that runs the queue and its environment variable that lists it; the queue file read when the driver is not running. |
| `qa.findings`, `qa.reviewed` | Written by the QA agent: findings (`asset`, `view`, `round`, `file`, `severity`, `status`, `what`, `fix`, `queued_as`; a finding with no `view` covers every view of its round), and a glob of files listing the images it looked at as `asset`, `view`, `round`. An asset whose views QA has not all listed never reaches the review queue. |
| `review.decisions` | Written by the dashboard, read by the generator: see [review decisions](#review-decisions). |
| `review.notify`, `palette.notify` | Commands run on every comment or proposal, with `intro` and the message as the last argument. |
| `palette.assign` | `crc32`: an asset with no drawn accent is planned to get `accents[crc32(id) % count]`. A manifest asset's `accent` records the accent it was drawn with, and wins. |
| `palette.proposals` | `{"version": 1, "proposals": [{"id", "at", "status", "note", "changes", "notified"}]}`. The dashboard never edits the palette: it appends a proposal, and the generator records its status (`proposed`, `sampled`, `accepted`, `rejected`). |
| `fleet.labels`, `fleet.request_label` | `project`, by default `thurcast.dev/project`: the dashboard lists and acts on a Task only when this label holds the project's id; any other Task on the machine is refused with 404; a Task started from a template gets the label. `role` (by default `thurcast.dev/role`) and the top-level `fleet.request_label` name the labels shown as a Task's role and the request it works on. `step`, `asset` and `run`, keys with no default that the config names, are set by whoever starts the Task, or later with `fleet label task <task> KEY=VALUE`: the pipeline step the Task's chip sits on, and comma-separated asset ids and batch names it links to. |

## Several projects

A `projects` list makes one dashboard for several stores. Each entry takes the keys above plus `id` (lower-case letters, digits and dashes; it is the URL), `name`, `store`, `bulk` and `profile`. `fleet` and `device` sit at the top level and are shared. A top-level `bulk_root` gives a project with no `bulk` the folder `<bulk_root>/<project id>` ([bulk storage](runner.md#bulk-storage)); its runner must take the same folder. With a `projects` list, `--store` is an error and `THURCAST_STORE` is ignored.

```json
{
  "projects": [
    { "id": "meadow", "name": "Meadow", "store": "~/stores/meadow", "profile": "meadow-style" },
    { "id": "harbor", "name": "Harbor", "store": "~/stores/harbor", "profile": "harbor-style" }
  ],
  "bulk_root": "~/bulk"
}
```

## Fonts

The page sets its titles in Space Grotesk, its text in Inter and its numbers and paths in JetBrains Mono. The dashboard serves all three itself, so the browser and the desktop app draw the same type without a network. They are in `dashboard/web/fonts/`, each with its SIL Open Font License, and the build copies them to `dist/`: Inter 4.1 and Space Grotesk 2.0.0 as variable fonts, and JetBrains Mono 2.304 in regular and bold. To update one, take the woff2 and the licence from the font's latest release and keep the file names.

## Navigation and states

The left menu is always shown on a wide window. It holds the project switcher, then the seven places, then the machine panel (local GPU, rented GPU, runner; a rented GPU left running after its batch shows as forgotten, with a link to the Activity page that lists it):

| Place | URL | Holds |
| --- | --- | --- |
| Pipeline | `/pipeline` | one card per stage with its assets, and the selected stage's settings; a project opens here |
| Review | `/review` | every gate where a person decides, grouped by gate stage |
| Assets | `/assets` | one grid of every asset, drawn or only queued, each with a strip of one cell per pipeline stage (`/api/board`); filters by the six state tokens, review status, QA status, kind and name; `?filter=waiting` and `approved` preset the review status. `?asset=ID` opens the asset panel: each stage's steps with their files, provenance, rerun and run only, and Open in Review for a gate |
| Agents | `/agents` | Fleet Tasks, or how to set Fleet up when it is not configured |
| Activity | `/activity` | one page: the runs (`#runs`), the GPU and queue (`#gpu`), and the rented GPUs with spend per account (`#rentals`); `?tab=qa` for the QA findings |
| Capabilities | `/capabilities` | everything the tool can do, with its page, file, command and route |
| Settings | `/settings` | opens Compute; the older anchors `/settings#compute` and `/settings#project` open GPU rental and Projects. One page per concern: `/settings/projects` lists the projects and creates one through the setup wizard, `/settings/agents` switches what the Agents page may do through Fleet and shows who may act, the agent cap and the audit, `/settings/style` holds the profile, the views and the palette with its proposals |

Each place's title is its menu label, and a Settings page's title is its entry in the Settings list. The browser tab reads the page, then the project, then the app's title, with what runs and waits first.

The project switcher tops the menu: the project's name and its colour chip, one of eight hues given by the project's place in the list. Opening it, by click or by Enter or Space on the button, lists every project with what waits and what runs in it (`/api/start`, fetched again while it stays open and the counts change), then New project, which opens the setup wizard. Picking a project opens the same kind of page and section in it, so Review leads to that project's Review; Escape or a click outside closes the list. Every page and its data live under `/p/<project id>/`, so switching loads the other project afresh and nothing from the first shows; what the page remembers in the browser (the Pipeline view: stages or steps) is kept per project; a choice saved before this, for every project at once, moves to the first project opened. Settings lists this project's sections (Pipeline, its concerns and Style) under the project's name, and the sections every project shares (GPU rental, Projects, Agents and access) under All projects. A switch on Agents and access copies the dashboard config to `$XDG_STATE_HOME/<config folder>/config-backups/` before it writes `fleet.orchestration`, `fleet.terminal_view` or `fleet.terminal_input` (`POST /api/settings/fleet`, a person only). On a window 760 px wide or 500 px tall or less, a menu button opens the menu, and following an entry closes it.

The Pipeline page draws every stage of the saved pipeline, in its order: its number, icon, label, compute or decider, counts, agent chips and up to three of the assets that stand at it, the most urgent first (failed, waiting for you, running, queued, blocked, done), then how many more with a link to Assets. A gate's card is dashed. The page header shows what runs now and what waits on you (`/api/home`) and Start a run; Show steps and Edit stages sit under the stages, beside the legend. Start a run shows the `batch add` and `batch run` commands, with a copy button where the browser allows it (https or localhost). Under the stages is the panel of the selected stage, the first one until another is picked: four cards (what it does, where it runs, who decides, where it lands), each with the same choices as its Settings page and a link to it; a change shows Discard and Save as version N+1 in the panel's head, and saves through the same check and versioning as the Settings pages. Then come its limits and routing, linking to Settings › Limits and routing, then the stage's file, CLI and API from the capabilities registry. Show steps swaps the stages for the step graph.

Every earlier URL answers 302 with its new place, keeping its query except the keys the new place sets itself: `/`, `/start`, `/home` and `/workflow` go to `/pipeline`; `/gallery` to `/assets`; `/review/waiting`, `/review/approved` and `/review/all` to `/assets?filter=…`; `/runs` to `/activity#runs`; `/monitor` and `/overview` to `/activity#gpu`; `/monitor/qa` to `/activity?tab=qa`; `/fleet` to `/agents`. Without a project in the path they go to the first project.

Review is the one place where a person decides. `GET /api/inbox` lists each asset that waits on a person at most once, at the waiting gate of its first run in the report, grouped by gate; images waiting in the review queue form one more group. Its `total` is the Review badge (`counts.review` in `/api/summary`). A gate an agent decides is not listed. Run rows and the graph's node panels link to the asset in Review instead of deciding there, naming their batch, so an asset that waits in two batches opens at the gate of the run it was opened from; picking a design again or restoring an earlier pick stays on the run row.

An asset's state is the first of failed, waiting for you, running, queued, blocked and done among the steps of its latest run (`assetChip` in `core/src/workflow-graph.ts`, built on `stepChip`). `counts.states` in `/api/summary` and each project in `/api/start` count assets this way, so every project shows the same numbers wherever they are listed. Each state's colours and mark are four tokens in `:root` of `web/app.css` (`--state-<state>-ink`, `-fill`, `-line`, `-mark`); `test/state-tokens.test.ts` fails on a state rule with a colour of its own.

## Capabilities

`CAPABILITIES` in `core/src/capabilities.ts` lists each capability once: its area (pipeline, review, assets, agents, rental, storage or projects), a plain line of what it does, the pages that do it, the file it writes, its `thurcast` and `node core/src/cli.ts` commands, its routes and its limit. `GET /api/capabilities`, `thurcast capabilities [--json]` and `node core/src/cli.ts capabilities [--json]` print the table, and the Capabilities page shows it with a search, a filter per area and a copy button per command and route. The "for an agent" panels on the Settings pages, the pipeline editor and each Review decision build their File, CLI and API text from the same entries. `POST_BODIES` gives the JSON body of every POST route an entry names, and the API tab prints it under the route; a test fails when a POST route has none.

`test/capabilities.test.ts` reads the routes from `src/server.ts` and its Fleet, Settings and setup sub-routes, and the verbs from the `thurcast` and core command lines. It fails when a route or a verb has no entry, or when an entry names a route, a verb or a page that does not exist. A route only the page itself uses goes in `PAGE_PLUMBING` instead, with what it serves.

## Agents and spend

A pick, an approval, a redo or a stage run counts as an agent's when it carries the `x-thurcast-task` header or does not come from the page (no same-origin `Origin`). An agent's request is refused with 409 when it would rent and its estimate is over `rentals.agentCap` or unknown ([estimates](rental.md#estimates-and-the-agent-cap)). A person on the page is asked to confirm with the estimate instead.

## Fleet actions and terminals

The Agents page only reads (`fleet list task --json`, `fleet list changerequest --json`) unless the config switches more on. The dashboard never writes Fleet's store: every action is a `fleet` command, with its arguments passed separately, never through a shell.

```json
"fleet": {
  "command": ["fleet"],
  "orchestration": true,
  "terminal_view": true,
  "terminal_input": false,
  "templates": { "review step": "~/.config/thurcast/fleet-templates/review-step.json" },
  "spawn": { "harness": "claude", "workspace": ["git+https://example.test/tools.git#main"] },
  "access": { "secret_file": "~/.config/thurcast/fleet-secret", "tailnet_logins": ["someone@example.test"] },
  "audit": "~/.local/state/thurcast/fleet-actions.jsonl"
}
```

Who may act:

- A login in `access.tailnet_logins`, read from `Tailscale-User-Login` only on a connection from loopback, which is where `tailscale serve` connects from.
- A caller sending the content of `access.secret_file` as `X-Thurcast-Secret`. The file is read on every request, so it changes without a restart.
- The [desktop app](desktop-app.md), with the launch token it passes in `THURCAST_APP_TOKEN`. Only the app may type into a terminal unless `terminal_input` is `true`.

Every Fleet and settings request also needs `X-Thurcast-Fleet: 1`, which another site cannot send without a CORS preflight the dashboard never answers, plus JSON and the page's origin. At most 20 actions run a minute (`actions_per_minute`), and each is appended to `audit` without its message text.

A message, an answer and a wake ask for a confirm first, since each can spend tokens, and a start is created undispatched before a second step dispatches it; Fleet has no spend ceiling on a Task, so a template's `budget` is a note, not a limit. A start runs `fleet apply --create-only` with `dispatch: false`, so it never changes a Task it did not create, and deletes what it created when one name is refused. Dispatch or Cancel follows within 15 minutes and before the dashboard restarts; after that the page says the Task is left in Fleet undispatched, to dispatch or delete with `fleet`. A config template that cannot be read is left out of the list and logged.

Spawn an agent opens three steps on the Agents page: choose a template, see what the agent starts with and fill in its assets, stage and Task name, then create it undispatched and dispatch it or cancel, which deletes it. Three templates are built in: Asset generator, Stage fixer and QA reviewer. Each writes one Task whose brief names the skill and command line of this tool, the project id and store, the stage, the assets and the store's agent cap (`rentals.agentCap`, which the template reads and never changes). The Task gets the project label, the `role` label with the template's name, and the `step` and `asset` labels when the config names them, so it shows on its Pipeline stage. Fleet needs a workspace for every Task, so a built-in template needs `fleet.spawn.workspace`, the workspace URLs its Task gets, shown in the panel, so give URLs with no credentials in them; `fleet.spawn.harness` names its harness, else Fleet's default TaskConfig gives one. Without a workspace the panel says what to set and Create stays off. Model and host are Fleet's defaults. When Fleet refuses a Task, the page shows Fleet's own reason. The config's `templates` follow the built-in ones in the same panel.

A template is a JSON file: `budget` (text shown before a start), `variables` (names the page asks for) and `tasks` (Fleet Task manifests, where `{{name}}` stands for a variable). A placeholder with no variable of that name is left as it is.

The Agents page lists the project's Tasks on the left; `/agents?task=<name>` selects one. The selected agent shows its role, links to its stage (the `step` label, matched against the pipeline's stage ids and labels) and its assets, each open Question with an answer button, Message, and Pause or Wake. Accept its recommendation shows when the Question's text names a recommendation, and answers it with "Go with your recommendation.". A Task whose `step` label names a stage shows as a chip on that stage of the Pipeline page, linking back here.

"It may" and "It is refused" are read from the store's `rentals.agentCap` and `rentals.enabled` and from the pipeline's gates (`GET /api/fleet` carries them as `access`), so they say what the dashboard enforces, not what the agent was told.

With `terminal_view` on, the selected agent's screen is docked in the page: the stream of `fleet attach --json`, with copy (Ctrl+Shift+C), Escape sent to the agent, Shift+Escape to leave the terminal, and the WebGL renderer falling back to the DOM when its context is lost. When the caller may type, the header says "typing on · sent through Fleet" and a line field under the screen sends a line with Enter; otherwise the header says "read-only" and there is no field. When the stream ends or does not open, or typing stops, the header says why and offers Reconnect. Leaving the page or selecting another agent closes the stream. The terminal view writes nothing to a session but the input, paste and resize frames of `POST /api/fleet/terminal/input`.

The trust boundary is the machine's user account: any process of that user can already run `fleet` and read the secret file. Another user on the same machine could connect over loopback and forge `Tailscale-User-Login`, so on a shared machine leave `tailnet_logins` empty and use the secret alone. Only `tailscale serve` may forward to the dashboard over loopback. `GET /api/settings` shows store and config paths to whoever reaches the port.

## Setup wizard

With no config, no `--store` and no `THURCAST_STORE`, the server starts anyway and serves only the wizard at `/welcome`. It shows install and login commands to copy and never downloads or runs an installer or sees a credential. Its progress is kept in `onboarding.json` beside the config. Creating a project appends it to the config's `projects` list, written whole and renamed, and is refused when the folders overlap another project's, are not empty, or the config describes a single store.

## Settings

A folder change writes `store`, `bulk` or `bulk_root` in the config and never moves, copies or deletes a file: a synced store loses its server copy of any file moved out of it, so moving is left to the person. The previous config is first copied to `$XDG_STATE_HOME/<config folder name>/config-backups/`, never beside it. A change is refused while a run of the project holds the runner lock or one of its batches runs or waits.

Settings › GPU rental (`/settings/rental`) lists the provider adapters and the [accounts](rental.md#accounts): add one, save its key, test it, switch it on or off, change the order they are asked in, set its own ceiling, see what it spent, or remove it. Test asks the provider to check the key and rents nothing. An account cannot be switched on without a key, and one with an instance not deleted on record cannot be removed. The routes are `GET /api/settings/rental`, `POST /api/settings/rental/accounts`, `POST /api/settings/rental/accounts/<id>/key|test|enable|disable|remove|ceiling` and `POST /api/settings/rental/order`. Saving an account writes the settings as version 3. Renting itself is switched on only by a person on the page: `POST /api/settings/rentals` with `enabled: true` is refused with 403 when it names a Fleet Task or does not come from the dashboard page. Settings › Compute names the account each rented stage would ask.

Each account's key is its own keychain entry; the older single key lives under `service thurcast kind rental provider runpod` and still serves the first RunPod account. `thurcast run` reads the same entry when `RUNPOD_API_KEY` is unset ([rental](rental.md#settings)). The key goes to `secret-tool` on stdin, never in an argument, file or log; `THURCAST_SECRET_TOOL` names another program. The settings actions need `fleet.access` like the Fleet actions, but not `fleet.orchestration`.

## Review decisions

An asset is images told apart by the sha256 hashes in its `manifest.json`. It enters the review queue once QA has reviewed every current view with no open finding. It stays approved while every current image has a hash its approved round had, whatever the round is called now, so a round must never be redrawn in place. A comment on approved views reopens only the views it tags (`@front`, `@back`, …); a comment with no tag, or with text before the first tag, reopens all of them. A view missing at approval time can still be drawn in a new round: the asset comes back to the queue with that view new, and the approval stays in its history.

The decisions file is the record the generator reads. It is written to a temporary file and renamed, and a file that does not parse is never overwritten:

```json
{"version": 1, "entries": [
  {"asset": "rock", "round": "r2", "views": ["front", "back"], "decision": "comment",
   "comment": "make it bigger", "view_comments": {"back": "no face on the back"},
   "text": "make it bigger @back no face on the back", "reopens": ["back"],
   "at": "2026-12-15T17:02:29+00:00", "notified": {"generator": true}}
]}
```

The latest entry for an asset and round decides. A comment is written first without `notified`, which is added once the notify commands ran. The page has no login: serve it on a private network only.

## Run it as a service

A systemd user unit, `~/.config/systemd/user/thurcast-dashboard.service`:

```ini
[Unit]
Description=thurcast dashboard

[Service]
WorkingDirectory=%h/src/thurcast/dashboard
ExecStart=/usr/bin/node src/server.ts --host 127.0.0.1 --port 8780 --reuse-port
Restart=always

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now thurcast-dashboard
```

A restart leaves a short gap. To redeploy with none, use `--reuse-port`, which binds with `SO_REUSEPORT` (Linux, not macOS) so two instances share the port:

1. Start a second instance with the same arguments under another unit name, such as `systemd-run --user --unit=thurcast-dashboard-bridge`. `systemd-run` does not expand `%h`: give absolute paths.
2. Wait until `ss -ltn` shows two listeners on the port.
3. Restart the main unit and wait for two listeners again.
4. Stop the bridge.

On SIGTERM the dashboard closes its listener at once, so the kernel sends new connections to the other instance, answers the requests in flight, ends its event streams (the page reopens them) and exits within 10 seconds. An open terminal view stops and must be reopened. Keep the overlap short: each instance serialises writes to the decisions file only within its own process.
