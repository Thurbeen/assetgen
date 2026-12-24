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
| `thurcast reference <verb>` | Prints `thurcast: thurcast reference is deprecated, use thurcast idea`, then runs `thurcast idea <verb>`. The line is plain text on stderr, before any JSON error. Routes, files and the `references` fields keep their names. | Next release |
| `assetgen_commit` in job and manifest documents | The field keeps its name. | When a store schema version renames it |

Gone in this release: the assetgen command, the `ASSETGEN_*` variables, the copy of `~/.config/assetgen` and `~/.local/state/assetgen`, the `assetgen` keychain service, `assetgen.dev/*` labels and `X-Assetgen-*` headers. The QuadWild image default is now `localhost/thurcast-quadwild:0.0.2`: run `just quadwild-image`, or tag the old image, before the retopo stage. The desktop app's identifier is now `dev.thurbeen.thurcast`, so its window preferences start fresh once. Events, labels, the GPU lock (`thurcast-gpu`), the store locks and the Fleet board (`thurcast`) are written under the new name only, so a runner of the previous release does not block one of this release: stop every old runner before the switch.

The URLs of the earlier dashboard pages answer 302 with their new place, keeping the query except the keys the new place sets itself, so old bookmarks and links still open.

To drop a row, delete its code and tests, then remove the file from `former_name_files` or the token from `former_name_tokens` in the justfile.
