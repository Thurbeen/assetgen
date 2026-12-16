# CI and the gate

Every check is a recipe in the [justfile](../justfile). CI, the git hooks and a person at a terminal all run those recipes, so the command of a check is written once.

```text
                      justfile
          gate = workflows, large-files, lint, audit,
                 typescript, python, private-content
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
| `typescript` | `npm ci`, `npm run typecheck` and `npm test` in each of `core` and `dashboard` that has a `package.json`. `tsc` runs in strict mode. | `core (TypeScript)`, `dashboard (TypeScript)` |
| `lint` | Biome's linter over `core/` and `dashboard/`, configured in [biome.json](../biome.json). | `lint (TypeScript)` |
| `audit` | `npm audit` on every npm lockfile. | `audit (npm)` |
| `python` | `ruff check`, `ruff format --check` and `pytest`, each through `uv run --locked`, which fails on a stale lockfile. | `pipeline (Python)` |
| `workflows` | zizmor over `.github/workflows`: every action pinned to a commit, permissions, injection. | `workflows (zizmor)` |
| `large-files` | Fails on a file over 1024 KiB in the commit at `HEAD`. | `large files` |
| `private-content` | The [private content check](private-content.md). The gate gives it `--range origin/main..HEAD`, CI gives it the event. | `check` |

Two more checks run on a pull request:

- `PR Title` runs `just pr-title`, which is not in the gate because a checkout has no title. The title must be a Conventional Commit, `<type>(<scope>): <subject>`, with no `(#N)` at the end: a squash merge makes it the commit on `main`. Try one with `PR_TITLE='feat(core): a subject' just pr-title`.
- `All Checks` passes when every job of `ci.yml` passed or was skipped. It is the one name a branch rule needs for that workflow, so a new job needs no change to the repository settings.

A package of the TypeScript list that has no `package.json` is skipped, and its check passes with a line in the log saying so.

## Hooks

`prek install` installs three hooks from [.pre-commit-config.yaml](../.pre-commit-config.yaml):

| When | Runs |
| --- | --- |
| `git commit` | `just private-content` on the staged files, then on the commit message. |
| `git push` | `just gate`. |

The push hook checks the checkout, not the commits being pushed: push the branch that is checked out. It needs the network (`npm ci`, `npm audit`, `uvx`) and an `origin/main`, and it replaces `node_modules`. `git push --no-verify` skips it; CI runs the same recipes.

## Adding a check

1. Add a recipe to the justfile and name it in the dependencies of `gate`. A recipe that needs a tool only CI installs skips with a message when the tool is missing, as `typescript` does for a missing package.
2. Add a job to `.github/workflows/ci.yml` that installs what the recipe needs and runs `just <recipe>`. Copy the first three steps of an existing job. Give the job a `name`, a pinned runner and a `timeout-minutes`.
3. Add the job's id to `needs` of `all-checks`.

A check that belongs to an existing recipe, such as one more test command in `python`, is a line in that recipe and nothing else.

`tests/test_gate.py` fails when a recipe of the gate runs in no workflow, when a job of `ci.yml` runs no recipe of the gate, when a step that runs a recipe may fail or be skipped, when `all-checks` does not need a job or does not run after a failure, when the TypeScript matrix and the justfile name different packages, and when the hook or [AGENTS.md](../AGENTS.md) runs something other than `just gate`.

A new TypeScript package is one word in two places: `typescript_packages` in the justfile and `matrix.package` in `ci.yml`. Biome reads its folder once it is in `files.includes` of `biome.json`.

## Actions and tool versions

- Every `uses:` names a full commit sha, with the version in a comment: `actions/checkout@<sha> # v7.0.1`. zizmor fails an action pinned to a tag, and `tests/test_gate.py` fails one without the version comment.
- Tools the recipes fetch carry an exact version in the justfile (`uvx zizmor@1.33.1`), and the workflows install an exact `just`.
- [renovate.json](../renovate.json) keeps all of it current once the Renovate app is installed on the repository: actions by digest, the npm and uv lockfiles, the `uvx` versions and the `just` version. It waits 7 days after a release, 14 for npm, before it proposes an update, and merges an update whose checks pass.

## Rules left off

These need a change in source files, so they are off until someone makes it:

| Check | State |
| --- | --- |
| Biome `suspicious/noRedeclare` | Off. It reports the schema pattern of `core/src`, a `const` and a `type` of the same name, which is intended. |
| Biome `complexity/useLiteralKeys` | Off. `core/src` reads index signatures with brackets. |
| Biome `correctness/noUnsafeOptionalChaining`, `suspicious/noAssignInExpressions`, `suspicious/useIterableCallbackReturn` | Off. Open branches break them. |
| Biome formatter | Off. `core/` is not formatted to it. |
| A Python type check of `src/` | Not run. `src/` has no type configuration. |
| `uv audit` | Not run. It reports advisories with no fixed version in the pipeline's dependencies. |

## Repository settings

No file in the repository sets these; an owner does, under Settings:

- A ruleset on the default branch: no deletion, no force push, linear history, changes through a pull request with squash as the only merge method and every review thread resolved, and the required status checks `All Checks`, `PR Title` and `check`.
- Squash merging only, with the pull request title as the commit title.
- The Renovate app, for `renovate.json` to do anything.
