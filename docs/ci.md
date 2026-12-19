# CI and the gate

Every check is a recipe in the [justfile](../justfile). CI, the git hooks and a person at a terminal all run those recipes, so the command of a check is written once.

```text
                      justfile
          gate = workflows, large-files, lint, audit, app,
                 python-audit, typescript, python,
                 python-types, blender, klein,
                 quadwild, private-content
             ▲              ▲                  ▲
             │              │                  │
   just gate │    just gate │                  │ just <recipe>, one per job
             │              │                  │
     a terminal      prek, on git push     GitHub Actions
```

## Recipes

`just gate` runs all of them. `just <recipe>` runs one.

| Recipe | What it runs | Check on a pull request |
| --- | --- | --- |
| `typescript` | `npm ci`, `npm run typecheck` and `npm test` in each of `core` and `dashboard`. `tsc` runs in strict mode. | `core (TypeScript)`, `dashboard (TypeScript)` |
| `app` | `npm ci` in `core`, `npm ci` and `npm run build` in `dashboard`, then `npm ci`, `npm run typecheck` and `npm test` in `app`, and `cargo test --locked` in `app/src-tauri`: it builds the [desktop app](desktop-app.md) with Cargo and launches it against a temporary store. It needs Rust through rustup and WebKitGTK 4.1; CI installs the Debian packages Tauri documents and Xvfb. | `desktop app (Tauri)` |
| `lint` | Biome's linter and formatter check over `app/`, `core/` and `dashboard/`, configured in [biome.json](../biome.json): 2 spaces, 120 columns. An error, a warning or a file the formatter would change fails it; `npx biome format --write` fixes the format. It also fails on the project's former name in any tracked file outside the list `former_name_files` of the justfile, see [Rename](rename.md). | `lint (TypeScript)` |
| `audit` | `npm audit` on every tracked `package-lock.json`. Any advisory fails it. | `audit (npm)` |
| `python-audit` | `uv audit --locked` on `uv.lock`. Any advisory fails it, except the four listed under [uv audit](#uv-audit), and those only until a fixed version is out. | `audit (Python)` |
| `python-types` | [ty](https://docs.astral.sh/ty/) over `src/` and `workers/`, configured under `[tool.ty]` in [pyproject.toml](../pyproject.toml). Any diagnostic fails it. | `types (Python)` |
| `python` | `ruff check` and `ruff format --check` through `uv run --locked`, which fails on a stale lockfile; `npm ci` in `core`, because the pipeline builds a project's prompts with the core; `pytest`; then `npm run test:python` in `core`, which runs a Python stage through the runner. | `pipeline (Python)` |
| `blender` | In `workers/blender`: `ruff check`, `ruff format --check` and `mypy` in strict mode through `uv run --locked`, then a fresh generation of the Python contract types, which must leave no diff. Then `npm run test:blender` in `core`, which runs the [Blender worker](blender-worker.md) behind the runner. It needs Blender 5.3.1 and Mesa, on the path or in `ASSETSMITH_BLENDER`. | `Blender worker (Python)` |
| `klein` | In `workers/klein`: `ruff check`, `ruff format --check` and strict `mypy` through `uv run --locked`, and the generated contract types compared with the JSON Schemas; then `npm run test:klein` in `core`, which runs the worker with its stand-in model through the runner. | `klein worker (Python)` |
| `quadwild` | Builds the QuadWild-BiMDF image with `just quadwild-image` (podman, or the engine `ASSETSMITH_CONTAINER` names), then `npm run test:quadwild` in `core`, which runs the [retopo stage](retopology.md) with the real container through the runner. | `QuadWild retopology (container)` |
| `workflows` | zizmor over `.github/workflows`: every action pinned to a commit, permissions, injection. | `workflows (zizmor)` |
| `large-files` | Fails on a file over 1024 KiB in the commit at `HEAD`. | `large files` |
| `private-content` | The [private content check](private-content.md). The gate gives it `--range origin/main..HEAD`, CI gives it the event. | `check` |

Two more checks run on a pull request:

- `PR Title` runs `just pr-title`, which is not in the gate because a checkout has no title. The title must be a Conventional Commit, `<type>(<scope>): <subject>`, with no `(#N)` at the end: a squash merge makes it the commit on `main`. Try one with `PR_TITLE='feat(core): a subject' just pr-title`.
- `All Checks` passes when every job of `ci.yml` passed or was skipped. It is the one name a branch rule needs for that workflow, so a new job needs no change to the repository settings.

The dashboard's browser checks skip themselves when they find no Chromium (`CHROME_BIN` names one). The runner image has Chrome, and the job fails before the tests when it does not. Locally they run when a `chromium` or `google-chrome` is on the path.

## Hooks

`prek install` installs three hooks from [.pre-commit-config.yaml](../.pre-commit-config.yaml):

| When | Runs |
| --- | --- |
| `git commit` | `just private-content` on the staged files, then on the commit message. |
| `git push` | `just gate`. |

The push hook checks the checkout, not the commits being pushed: push the branch that is checked out. It needs the network (`npm ci`, `npm audit`, `uvx`) and an `origin/main`, and it replaces `node_modules`. `git push --no-verify` skips it; CI runs the same recipes.

## Adding a check

1. Add a recipe to the justfile and name it in the dependencies of `gate`.
2. Add a job to `.github/workflows/ci.yml` that installs what the recipe needs and runs `just <recipe>`. Copy the first three steps of an existing job. Give the job a `name`, a pinned runner and a `timeout-minutes`.
3. Add the job's id to `needs` of `all-checks`.

A check that belongs to an existing recipe, such as one more test command in `python`, is a line in that recipe and nothing else.

`tests/test_gate.py` fails when a recipe of the gate runs in no workflow, when a job of `ci.yml` runs no recipe of the gate, when a job or a step may fail or be skipped without failing the run, when `all-checks` does not need a job, does not run after a failure or stops failing on a failed or cancelled job, when the TypeScript matrix and the justfile name different packages, and when the hook or [AGENTS.md](../AGENTS.md) runs something other than `just gate`.

A new TypeScript package is one word in three places: `typescript_packages` in the justfile, `matrix.package` in `ci.yml`, and `files.includes` in `biome.json` for the linter.

## Actions and tool versions

- Every `uses:` names a full commit sha, with the version in a comment: `actions/checkout@<sha> # v7.0.1`. zizmor fails an action pinned to a tag, and `tests/test_gate.py` fails one without the version comment.
- Tools the recipes fetch carry an exact version in the justfile (`uvx zizmor@1.33.1`), and the workflows install an exact `just`.
- [renovate.json](../renovate.json) keeps all of it current once the Renovate app is installed on the repository: actions by digest, the npm and uv lockfiles, the `uvx` versions and the `just` version. It waits 7 days after a release, 14 for npm, before it proposes an update, and merges an update whose checks pass.

## uv audit

`orjson`, which `gradio` pulls in, has four advisories with no fixed version: `PYSEC-2026-4403`, `PYSEC-2026-4404`, `PYSEC-2026-4405` and `PYSEC-2026-4406`. `orjson_advisories_with_no_fixed_version` in the justfile lists them, and `python-audit` passes them to `--ignore-until-fixed`: the recipe fails again as soon as a fixed version is published, and on any other advisory. Once `uv.lock` holds the fixed version, empty the list: `orjson_advisories_with_no_fixed_version := ""`.

## Type check

ty cannot read some modules, and treats them as follows, under `[tool.ty.analysis]`:

- `bpy`, `bmesh` and `pymeshlab` are compiled modules with no type information, so their members are `Any`.
- `gpu` and `mathutils` exist only inside Blender, so their members are `Any` here too. The `blender` recipe checks the worker against Blender's type stubs with mypy in strict mode.
- `image_process` and `triposg` come from the TripoSG checkout that `assetsmith.stages.shape` puts on `sys.path` at run time, so they need not resolve.

## Rules left off

These need a change in source files, so they are off until someone makes it:

| Check | State |
| --- | --- |
| Biome `style/noDescendingSpecificity` | Off. Its 18 findings in `dashboard/web/app.css` compare selectors that style different elements, such as `.nav a[aria-current] .ic` and `.empty .ic`. |

## Repository settings

No file in the repository sets these; an owner does, under Settings:

- A ruleset on the default branch: no deletion, no force push, linear history, changes through a pull request with squash as the only merge method and every review thread resolved, and the required status checks `All Checks`, `PR Title` and `check`.
- Squash merging only, with the pull request title as the commit title.
- The Renovate app, for `renovate.json` to do anything.
