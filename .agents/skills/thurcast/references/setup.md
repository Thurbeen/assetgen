# A project, its stages and its folders

## The machine

`thurcast setup` downloads the models a work folder needs, once; `thurcast ui` opens the small web interface for one work folder. Neither is needed for a project.

## A project

1. `thurcast project list`, then `thurcast project show` for its kinds and what waits for review.
2. A new project: `thurcast project create ID --name NAME --profile PROFILE --store EMPTY_FOLDER [--bulk FOLDER]`. `thurcast profiles` lists the profiles.
3. Then add ideas and a direction ([direct.md](direct.md)). A new project is not the first of the config: pass `--project ID` to every command meant for it.

## Stages

A project's stages are its own: their names, order, gates, steps, machine and limits.

1. `thurcast pipeline show` lists the stages in order, the version in use and any problem.
2. To change them, write the whole pipeline as JSON (`{"stages": [...]}`, the `pipeline` member of what `pipeline show --json` prints), check it with `thurcast pipeline check FILE`, which saves nothing, and run `thurcast pipeline save FILE --base N`, N being the version it was read from. A pipeline with an error is refused with the error; so is a save whose base is no longer the newest. Each save is a new version, and assets keep their results.
3. Moving a stage between this machine and a rented one changes what runs cost: say so before saving.

## Folders

`thurcast store verify` checks every file of the store against its recorded hash and names each one that is missing or changed.

`thurcast settings get` shows each project's storage roots. To move a store, a bulk folder or the default bulk root: `thurcast settings set store FOLDER --check`, `thurcast settings set bulk FOLDER --check` or `thurcast settings set bulk-root FOLDER --check` reports what the move finds and changes nothing. Run it again without `--check` to apply; `--confirm-empty` is needed when the new folder is empty and the old one is not: it states that the person will move the files, so add it only after the person said so. A check that finds a problem exits 1. Moving the files themselves is the person's job.
