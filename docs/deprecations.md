# Deprecations

The project was called assetsmith, and assetgen before that. The names below still work for one release, with a warning on stderr, and go in the release after. New names come from the one name setting: `NAME` and `FORMER_NAME` in `core/src/compat.ts`, with peers in `src/thurcast/compat.py`, `workers/klein/thurcast_klein/compat.py` and `app/src-tauri/src/compat.rs`.

| Kept | How it works | Goes |
| --- | --- | --- |
| The `assetsmith` command (Python and Node) | Prints `thurcast: assetsmith is deprecated, use thurcast`, then runs `thurcast`. | Next release |
| `ASSETSMITH_*` variables | Read when the `THURCAST_*` variable is unset or empty; warns once per variable. | Next release |
| `~/.config/assetsmith` and `~/.cache/assetsmith` (XDG-aware) | Read when the `thurcast` folder is missing; warns once. Never written, copied or moved. | Next release |
| `$ASSETSMITH_PROFILES`, and `~/.config/assetsmith/private-content.toml` | As above. | Next release |
| Keychain service `assetsmith` (rental key) | Looked up when `thurcast` holds no key. New keys are stored under `thurcast` only; old entries are never rewritten. Clearing the key from the app clears both. | Next release |
| `assetsmith.dev/*` Task labels and `X-Assetsmith-*` headers | Read when the `thurcast` one is missing. | Next release |
| `assetsmith-fleet-secret` in sessionStorage | Read when `thurcast-fleet-secret` is missing. | Next release |
| `assetsmith.*` and `assetgen.*` event types | Read from `events.jsonl` as `thurcast.*`. Stores keep journals from earlier releases. | When a store schema version rewrites the journal |
| `assetgen_commit` in job and manifest documents | The field keeps its name. | When a store schema version renames it |

Gone in this release: the assetgen command, the `ASSETGEN_*` variables, the copy of `~/.config/assetgen` and `~/.local/state/assetgen`, the `assetgen` keychain service, `assetgen.dev/*` labels and `X-Assetgen-*` headers. Events, labels, the GPU lock (`thurcast-gpu`), the store locks and the Fleet board (`thurcast`) are written under the new name only.

To drop a row, delete its code and tests, then remove the file from `former_name_files` or the token from `former_name_tokens` in the justfile.
