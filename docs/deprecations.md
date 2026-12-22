# Deprecations

The project was called assetsmith, and assetgen before that. The names below still work for one release and go in the release after. The commands, variables and folders warn on stderr; the other fallbacks are silent. New names come from the one name setting: `NAME` and `FORMER_NAME` in `core/src/compat.ts`, with peers in `src/thurcast/compat.py`, `workers/klein/thurcast_klein/compat.py` and `app/src-tauri/src/compat.rs`.

| Kept | How it works | Goes |
| --- | --- | --- |
| The `assetsmith` command (Python and Node) | Prints `thurcast: assetsmith is deprecated, use thurcast`, then runs `thurcast`. | Next release |
| `ASSETSMITH_*` variables | Read when the `THURCAST_*` variable is unset or empty; warns once per variable, except in `workers/quadwild/retopo.sh`, which reads them silently. | Next release |
| `~/.config/assetsmith` and `~/.cache/assetsmith` (XDG-aware) | Used, writes included, while the `thurcast` folder is missing; warns once. Never copied or moved. Create or move in the `thurcast` folder to switch: from then on the old one is ignored as a whole. | Next release |
| `$ASSETSMITH_PROFILES`, and `~/.config/assetsmith/private-content.toml` | As above. | Next release |
| Keychain service `assetsmith` (rental key) | Looked up when `thurcast` holds no key. New keys are stored under `thurcast` only; old entries are never rewritten. Clearing the key from the app clears both. | Next release |
| `assetsmith.dev/*` Task labels and `X-Assetsmith-*` headers | Read when the `thurcast` one is missing. | Next release |
| `assetsmith-fleet-secret` in sessionStorage | Read when `thurcast-fleet-secret` is missing. | Next release |
| `assetsmith.*` and `assetgen.*` event types | Read from `events.jsonl` as `thurcast.*`. Stores keep journals from earlier releases. | When a store schema version rewrites the journal |
| `thurcast new`, `thurcast run <folder>` and the other asset commands without `asset` | Print a line naming the `asset` form, then run it. | Next release |
| `assetgen_commit` in job and manifest documents | The field keeps its name. | When a store schema version renames it |

Upgrading from the previous release: run `just quadwild-image`, or tag the old image as `localhost/thurcast-quadwild:0.0.2`, before the retopo stage; stop every old runner before the switch, since the GPU lock, the store locks, events and labels are written under the new name only. The desktop app's window preferences start fresh once.

The URLs of the earlier dashboard pages answer 302 with their new place, keeping the query, so old bookmarks and links still open.

To drop a row, delete its code and tests, then remove the file from `former_name_files` or the token from `former_name_tokens` in the justfile.
