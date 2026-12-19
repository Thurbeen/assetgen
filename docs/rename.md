# Rename: assetgen to assetsmith

The project was called assetgen. It is now assetsmith. This page lists what changed, what keeps working for one release, how the config moves, and the steps that stay once this change has merged. The former name still appears in the repository in the files that keep the old names working, and in the GitHub URLs until the repository is renamed. `just lint` fails on it anywhere else.

## What changed

| Was | Is |
| --- | --- |
| Python package `src/assetgen`, command `assetgen` | `src/assetsmith`, command `assetsmith` |
| `ASSETGEN_*` variables | `ASSETSMITH_*` |
| `~/.config/assetgen`, `~/.local/state/assetgen`, `~/.local/share/assetgen` | the same paths under `assetsmith` |
| `~/.cache/assetgen` (model cache) | `~/.cache/assetsmith` |
| Fleet labels `assetgen.dev/*` | `assetsmith.dev/*` |
| Event types `assetgen.stage.*`, `assetgen.batch.*`, `assetgen.rental.*` | `assetsmith.*` |
| Headers `X-Assetgen-Fleet`, `X-Assetgen-Secret` | `X-Assetsmith-Fleet`, `X-Assetsmith-Secret` |
| Session storage key `assetgen-fleet-secret` | `assetsmith-fleet-secret` |
| libsecret service `assetgen` | `assetsmith` |
| Desktop app with a working product name and the title "(working name)", identifier `dev.thurbeen.assetgen`, crate `assetgen-app` | product `assetsmith`, identifier `dev.thurbeen.assetsmith`, crate `assetsmith-app` |
| Skill `assetgen` | skill `assetsmith` (`.agents/skills/assetsmith`, linked from `.claude/skills/assetsmith`) |
| Schema ids `https://assetgen.invalid/...`, container image `localhost/assetgen-quadwild` | `assetsmith.invalid`, `localhost/assetsmith-quadwild` |

The desktop window title is the product name alone.

Unchanged for this release: the GPU lock `assetgen-gpu` and the store lock prefix `assetgen-runner-` (an old and a new runner exclude each other on the 8 GB card), and the Fleet board `assetgen` that events are published to (subscribers keep working). Both move with the service switch below. Also unchanged: the field `assetgen_commit` in store documents. It is part of the store format, and a rename needs a store schema version of its own. The Node command (`core/package.json` `bin`) is now `assetsmith` with no old alias.

## Compatibility for one release

Remove each of these in the release after this one.

- **Command.** The Python package installs `assetgen` too. It prints `assetsmith: assetgen is deprecated, use assetsmith` on stderr and runs the same command.
- **Variables.** The new name is read first, then the old one. The old one prints `ASSETGEN_X is deprecated, use ASSETSMITH_X` once per variable per process. The helpers are `envVar` in `core/src/compat.ts` (the core and the dashboard), `env_var` in `src/assetsmith/compat.py` and in `workers/klein/assetsmith_klein/compat.py` (a worker is its own package), `env_var` in `app/src-tauri/src/compat.rs`, and a shell default in `workers/quadwild/retopo.sh`.
- **Config and state folders.** At the start of the Python command, the core command and the dashboard server, for each of `$XDG_CONFIG_HOME` (`~/.config`) and `$XDG_STATE_HOME` (`~/.local/state`): when `assetgen` exists and `assetsmith` does not, the old folder is copied to the new name (modes kept, symlinks kept as symlinks and never followed), `.migrated-from-assetgen` with the time is written inside, and a line on stderr says so. The old folder is never changed or deleted (an old root that is a symlink is copied as a symlink and never followed). A hidden staging folder `.assetsmith.migrating-<pid>` whose process is gone, left by a crashed copy, is removed on the next start. When both exist, the new one is used and nothing is copied. The copy goes to a hidden folder first and is renamed, so a failed copy leaves no half folder.
- **Data and cache folders.** `~/.local/share/assetgen` is not copied: nothing in the code reads it. `~/.cache/assetgen` holds model weights and is not copied either: when `assetsmith` does not exist and `assetgen` does, the old folder is used, with a warning. Move it to the new name to stop the warning.
- **Fleet labels.** New Tasks get every label under both `assetsmith.dev/*` and `assetgen.dev/*`, so a dashboard of the previous release still lists them. Selection accepts either.
- **Events.** This release still writes the old names (`assetgen.stage.*`, `assetgen.batch.*`, `assetgen.rental.*`) to the store journal and to Fleet, because a dashboard of the previous release reads those. Readers map old names to new ones, and the event schema accepts both. Writes switch to `assetsmith.*` in the next release.
- **Headers and storage.** The server accepts the old headers. The page sends the new ones, and reads the old session storage key when the new one is empty. The desktop app sets the new key.
- **Keychain.** The rental key is looked up under service `assetsmith` first, then `assetgen`. It is stored under both services, so the previous release finds it. Clearing it clears both.
- **Private-content configuration.** `scripts/private_content.py` reads `~/.config/assetgen/private-content.toml` until `~/.config/assetsmith/private-content.toml` exists.

## Checklist after the merge

Order matters: (a) Switch the live dashboard service to the new code first. (b) Then use the new command line and the desktop app. After the migration, edit only the new config folder: the old folders are the backup, and nothing reads them. Editing the old config changes nothing.

1. Rename the GitHub repository from `Thurbeen/assetgen` to `Thurbeen/assetsmith`. GitHub redirects the old URL. Then change the URLs in `README.md` and the docs in one commit; the release asset behind the demo image keeps its link.
2. Update the remotes of every checkout.
3. Switch the dashboard service. The old unit is `assetgen-dashboard.service` under `~/.config/systemd/user/`; the new one is `assetsmith-dashboard.service` (see [Dashboard](dashboard.md#run-it-as-a-service)). Write the new unit, start it next to the old one (both pass `--reuse-port`), check `/api/projects`, stop and disable the old one, delete its file, run `systemctl --user daemon-reload`.
4. Move the environment: change `ASSETGEN_*` in unit files, shell profiles and scripts to `ASSETSMITH_*`, then check stderr for no deprecation line.
5. Check the migrated folders (`~/.config/assetsmith`, `~/.local/state/assetsmith`), then delete the old ones by hand once nothing reads them. Rename `~/.cache/assetgen` to `~/.cache/assetsmith`.
6. Point Fleet subscribers at the event types `assetsmith.*`. The board name `assetgen` stays until a later change renames it together with the lock names; switch the subscribers in the same step. Tasks already running keep their old labels and stay visible.
7. Rebuild the QuadWild image: `just quadwild-image` tags `localhost/assetsmith-quadwild`.
8. Reinstall the desktop app under its new identifier. The old install is a separate app.
9. In the release after this one, delete the compatibility code listed above. `former_name_files` in the [justfile](../justfile) then shrinks to this page.

## The check

`just lint` runs `git grep -i assetgen` over the tracked files and fails on any match outside `former_name_files` in the justfile. Anywhere, a match of `former_name_tokens` in the justfile does not count: the old variable names, the lock and board names, the old label, event and header names, the old storage key, `assetgen_commit`, and `github.com/Thurbeen/assetgen`. Whole files are exempt only where they are a compatibility helper or exercise one. The list holds this page, the compatibility helpers, the generated event schema, and the tests that exercise them.
