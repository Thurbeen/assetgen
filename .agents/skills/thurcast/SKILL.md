---
name: thurcast
description: Drive the thurcast pipeline from the command line - create a project, queue and run batches, pick designs at gate 1, approve or redo stages, read runs and settings - or generate a single 3D asset (.glb) from a prompt or a concept image and tune its stages. Use when asked to make, regenerate or tune a 3D model, prop or character, or to do from a terminal what the thurcast app does.
---

# thurcast

Every command below is `uv run thurcast`, run from the repository root; it is written `$` here. The app commands do what the dashboard and the desktop app do, through the same functions. Use only these commands: never call the app's HTTP routes or edit the store's files.

Each command prints JSON on stdout when stdout is not a terminal, or with `--json`; `--text` prints the lines a person reads instead. With `--json`, an error is `{"error": "..."}` on stderr. Exit codes: 0 done, 1 refused (the app would refuse it too; the error says why) or a `batch run` whose report says `"ok": false`, 2 wrong usage or a config that cannot be read, 3 a crash. `--help` after any noun or command shows its usage.

## Start here

Run `$ status --text` first, and again whenever asked what runs, what waits, what failed or what it cost. It answers in one go: what runs and where, what waits for the person and the command that decides it, each failed stage with its error and the command that tries it again, each batch that is ready to start, on hold, stopped, waiting for a rented machine, or refused with the reason the provider gave, and what rentals cost against their limits. A refused or failed batch names the command that tries it again. Do not read queue files, event logs or process lists for this.

Run `$ capabilities --json` to find a command. It lists everything the tool can do, by area, each with the page a person uses, the file it writes, its command and its route. Pick the command from there.

## A project

The app commands act on the first project of the dashboard config; `--project ID` picks another, `--config FILE` another config.

1. `$ project list`, then `$ project show` for its kinds and what waits for review.
2. A new project: `$ project create <id> --name <name> --profile <profile> --store <empty folder>`. Then fill its ideas, as the next section says: a project with no asset shows a person the same three steps on its Ideas page (add ideas, confirm the direction, create the first assets).

## Ideas, direction and new assets

1. `$ reference list` shows the project's ideas, their groups and what is missing. Add drafts with `$ reference add <file> --title "<title>" --group "<idea>" --note "<what to take>"`, a text idea with `--note` and no file, or `$ reference add-asset <asset>`. Change or remove only drafts: `$ reference edit <id>`, `$ reference remove <id>`.
2. A person marks an idea ready and pins it. Drafts never feed an image.
3. `$ direction show`, then `$ direction draft` for a starting point; write the rules as JSON and `$ direction propose <rules.json>`. Only a person confirms it: report that it waits, and do not look for a way around it.
4. `$ asset propose` lists one asset per ready group and written idea; `$ asset propose <rows.json>` adds your own rows, and `$ asset edit-proposal <id>` corrects one. Only a person creates assets from the list, in the app: report that it waits.
5. `$ asset create <name> --kind <kind> --prompt "<what it is>" [--use <id>] [--subject <id>] [--pose two-legs|four-legs|as-drawn]` queues the first designs, drawn with the direction in force. Every picture lends its style only, unless `--subject` names the one ready picture whose form and colours the asset keeps. With a subject, a character is drawn in a rest pose on two legs to rig from; pass `--pose four-legs` for a four-legged creature, and `--pose as-drawn` to keep the pose of the subject. Name the subject in the prompt and leave the style to the direction. Then run the batch it names, and gate 1 follows.

## Batches

1. `$ batch add <batch.json>` checks a batch file and queues it. `$ batch list` shows the queue.
2. `$ batch run [<batch>]` runs every job that can start. A job whose key already has a record is skipped. Only one GPU stage runs at a time on an 8 GB card: never start two runs at once.
3. `$ batch stop <batch> --reason "<why>"` stops a batch and keeps its job folders; `$ batch resume <batch>` lets the next run start it again.
4. `$ batch stop-after <batch> [<stage>]` ends the batch's run once that stage (default `shape`) is done; the later stages stay held, shown blocked with "stopped after shape", until `$ batch resume <batch>` releases them. Before the stop is reached, `$ batch resume <batch>` cancels the hold.
5. `$ batch only <asset> <stage>` queues one stage of one asset alone, from the newest batch that runs it. It is refused, naming the missing input, when an earlier stage is not produced, and nothing after it is queued. `$ estimate only <asset> <stage>` gives its estimate first. `$ batch rerun-params <asset> <stage> [round]` shows the params a rerun starts from, and `$ batch rerun <asset> <stage> [round] --set seed=8` queues the stage again with them and each `--set` edit, as a new round; the same params are refused.
6. `$ run list` shows every run and the state of its steps; `$ run show <asset>` one asset's timeline.

Rentals spend money. They run only when the store's settings allow them, and only a person turns them on, in the app. `$ settings get` shows whether they are on, and each project's storage roots. `$ settings set rentals off` switches them off. `$ rental account list` shows each rental account, its key and what it spent; `$ rental account test ID` checks a key and rents nothing.

To move a project's store, bulk folder or the default bulk root: `$ settings set store <folder> --check` reports what the move finds, without changing anything. Run it again without `--check` to apply the move; `--confirm-empty` is needed when the new folder is empty and the old one is not. A check that finds a problem exits 1. Moving the files is the person's job, and a dashboard that is already running shows the new root after its next start.

## Stages

A project's stages are its own: their names, order, gates, steps, machine and limits. The board, the counts and the gate queues follow them.

1. `$ pipeline show` lists the stages in board order, the version in use and any problem.
2. To change them, write the whole pipeline as JSON (`{"stages": [...]}`, as `pipeline show --json` prints it) and `$ pipeline save <pipeline.json> --base <N>`, N being the version it was read from. A pipeline with an error is refused, naming it, and so is a save whose base is no longer the newest; each save is a new version, and assets keep the results they have.
3. `$ board show` gives each stage's count per state and where each asset is.

## Gates and reviews

Before a pick or a redo, read what it would cost: `$ estimate pick <asset> <round> <design>` or `$ estimate redo <asset> <stage>`. A run that would rent more than `rentals.agentCap` is refused for an agent, and every call from this command line counts as an agent's. When that happens, report the refusal to the person; do not look for a way around it.

1. `$ gate list` shows each gate and the assets waiting at it.
2. Gate 1: show the sheet, as the next paragraph says, then `$ gate pick <asset> <round> <design>`. When rentals are off, the pick is recorded and batch A waits for a rental.
3. To change a pick that already started: `$ gate repick <asset> <round> <design>`. It stops that pick's batch A and keeps its outputs. `$ gate restore <asset> <round> <design>` makes an earlier pick current again.
4. Another stage: `$ review approve <asset> <round> <stage> [--comment "<note>"]`, or `$ review redo <asset> <round> <stage> --comment "<what to change>"`. Gate 2 takes `--seed N`, the winner `--try N`. A QA gate: `$ review pass <asset> <round> <stage>`, as the app's QA button does.

Before you ask a person to choose, show them the pictures: `$ sheet previews [<asset>...] [--round <round>]` for the designs, `$ sheet compare <asset> <round> <round>` for two preview rounds, `$ sheet asset <asset>` for the concept, views and renders. Each writes one PNG and prints its absolute path: show that file in the chat, and name a cell by its asset and number, as in "lantern 2". The legend in `cells` gives the round to pick from and the path of each original.

## One asset in a work folder

1. Create and run: `$ asset new <name> --prompt "<what it is>" [--image <concept.png>] [--profile <profile>] [--project <project.json> --kind <kind>] --run`. The asset folder is `work/<name>/`. With `--project`, the concept and view prompts and the views come from that project config's rules.
2. Look before judging. Read `work/<name>/concept.png`, then `concept_back.png`, `concept_left.png` and `concept_right.png`, and the renders `preview_front.png`, `preview_three_quarter.png`, `preview_side.png` and `preview_back.png`. When a render looks wrong, find the first stage whose image is wrong.
3. Fix that stage, then re-run from it:
   - concept: change the prompt wording or `concept.seed`.
   - views: `views.seed`; the view prompts are in `asset.json` under `params.views`.
   - shape: `shape.seed`, `shape.steps`, `shape.guidance`.
   - game: `game.triangles`, `game.voxel` (a fraction of the height; 0 skips the voxel remesh), `game.smooth`, `game.texture_size`, `game.normal_map`, `game.outline` (metres, 0 = off), `game.colours` (a flat palette of that many colours instead of the texture, 0 = off), `game.posterize`, `game.view_sharpness`. The `detailed` profile keeps a 10,000-triangle mesh with no normal map or outline.
   Run `$ asset stage <stage> work/<name> --set <stage>.<key>=<value>`, then `$ asset run work/<name> --from <next stage>`.
4. `$ asset show work/<name>` gives each stage's status, metrics, time and VRAM. A failed stage names its log: `work/<name>/<stage>.log`.
