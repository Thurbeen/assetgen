# A project and its folders

## The machine

`thurcast setup` downloads the models a work folder needs, once; `thurcast ui` opens the small web interface for one work folder. Neither is needed for a project.

## A project

1. `thurcast project list`, then `thurcast project show` for its kinds and what waits for review.
2. A new project: `thurcast project create ID --name NAME --profile PROFILE --store EMPTY_FOLDER [--bulk FOLDER]`. `thurcast profiles` lists the profiles.
3. Then add ideas and a direction ([direct.md](direct.md)). A new project is not the first of the config: pass `--project ID` to every command meant for it.

## Steps

- Nothing is defined first: a project has no list of stages to write.
- Run a step ([stages.md](stages.md)) and it is recorded; `thurcast asset steps ASSET --text` lists what ran.
- To redo an asset, regenerate it: `thurcast asset regenerate` ([regenerate.md](regenerate.md)).

## Folders

`thurcast store verify` checks every file of the store against its recorded hash and names each one that is missing or changed.

`thurcast settings get` shows each project's storage roots. To move a store, a bulk folder or the default bulk root: `thurcast settings set store FOLDER --check`, `thurcast settings set bulk FOLDER --check` or `thurcast settings set bulk-root FOLDER --check` reports what the move finds and changes nothing. Run it again without `--check` to apply; `--confirm-empty` is needed when the new folder is empty and the old one is not: it states that the person will move the files, so add it only after the person said so. A check that finds a problem exits 1. Moving the files themselves is the person's job.
