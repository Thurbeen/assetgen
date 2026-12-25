# CI and the gate

Every check is a recipe in the [justfile](../justfile). CI, the git hooks and a person at a terminal all run those recipes, so the command of a check is written once.

```text
                      justfile
          gate = workflows, large-files, lint, audit, app,
                 python-audit, typescript, python,
                 python-types, blender, klein,
                 dense, quadwild, private-content
             ▲              ▲                  ▲
             │              │                  │
   just gate │    just gate │                  │ just <recipe>, one per job
             │              │                  │
     a terminal      prek, on git push     GitHub Actions
```

## Recipes

`just gate` runs all of them, `just <recipe>` one. Each CI job is named after what it checks and runs one recipe. What a recipe needs beyond the [AGENTS.md](../AGENTS.md#gate) list:

- `app`: Rust through rustup and WebKitGTK 4.1, and a display or Xvfb. It builds and launches the [desktop app](desktop-app.md).
- `blender`: Blender 5.3.1 and Mesa, on the path or in `THURCAST_BLENDER`. It runs the [Blender worker](blender-worker.md).
- `dense`: nothing more. It tests the [dense shape worker](dense-shapes.md) with a stand-in for ComfyUI. `just dense-comfyui`, outside the gate, posts the workflows to the real one.
- `quadwild`: podman, or the container engine `THURCAST_CONTAINER` names. It builds the QuadWild-BiMDF image and runs the [retopo stage](retopology.md) in it.
- The gate gives `private-content` `--range origin/main..HEAD`; CI gives it the event. See [private content](private-content.md).

Two more checks run on a pull request:

- `PR Title` runs `just pr-title`, which is not in the gate because a checkout has no title. The title must be a Conventional Commit, `<type>(<scope>): <subject>`, with no `(#N)` at the end: a squash merge makes it the commit on `main`. Try one with `PR_TITLE='feat(core): a subject' just pr-title`.
- `All Checks` passes when every job of `ci.yml` passed or was skipped. It is the one name a branch rule needs for that workflow, so a new job needs no change to the repository settings.

The dashboard's tests run as four parallel jobs, `dashboard 1/4` to `dashboard 4/4`. Each sets `TEST_PART`, which the `test` script passes to Node as [`--test-shard`](https://nodejs.org/api/cli.html#--test-shard). Node deals the sorted test files out in turn, so every file is in exactly one part and a new file lands in one with no list to edit. `TEST_PART=2/4 just typescript dashboard` runs one part locally, and without `TEST_PART` all of them run. When a part comes near its `timeout-minutes`, add one to `matrix.include` in `ci.yml` and renumber: `tests/test_gate.py` fails when a part is missing or listed twice.

The dashboard's browser checks skip themselves when they find no Chromium (`CHROME_BIN` names one). The runner image has Chrome, and the job fails before the tests when it does not. Locally they run when a `chromium` or `google-chrome` is on the path.

## Evals

`just evals [SCENARIO...]` checks that a fresh agent with only the [thurcast skill](../.agents/skills/thurcast/SKILL.md) gets plain requests done from the command line, without the page. It is not in `just gate` and no CI job runs it: it needs `claude`, the agent program, signed in, and it spends the tokens of that account. It also needs Linux with `bwrap`, `unshare`, `nsenter` and `curl`. `just typescript` and `just lint` check its code in [evals/](../evals).

Each scenario gets a copy of the skill, `thurcast` on its path, its own made-up project, a fake GPU provider and the stand-in image model, on a network of its own that reaches nothing else. The agent may run `thurcast`, `echo`, `printf` and the commands Claude Code itself allows because they only read, and read that project's files. Your store, config and keychain are not mounted where it runs. The agent program's own folder, `~/.claude`, is, because it signs in from there: the agent is denied it, and nothing `thurcast` starts can see it. The checks read the store, the queue, what the provider was asked and the final reply, never which commands were typed, so a failed check is a finding about the tool or the skill. Each run prints, per scenario, the checks, the commands in order, the errors and where the agent stumbled, and keeps the report and the transcripts in a new temporary folder, or in `--out FOLDER`, which must be outside the checkout.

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

`tests/test_gate.py` fails when the justfile, `ci.yml`, the hooks and AGENTS.md disagree.

The dashboard tests include `test/skills.test.ts`: it fails when a capability of `core/src/capabilities.ts` has no `thurcast` command, or when no file under `.agents/skills/` names its command, unless the test lists the capability with a reason.

A new TypeScript package goes in three places: `typescript_packages` in the justfile, `matrix.include` in `ci.yml`, with `part: 1/1`, and `files.includes` in `biome.json` for the linter.

## Actions and tool versions

- Every `uses:` names a full commit sha, with the version in a comment: `actions/checkout@<sha> # v7.0.1`. zizmor fails an action pinned to a tag, and `tests/test_gate.py` fails one without the version comment.
- Tools the recipes fetch carry an exact version in the justfile (`uvx zizmor@1.33.1`), and the workflows install an exact `just`.
- [renovate.json](../renovate.json) keeps all of it current once the Renovate app is installed on the repository.

## uv audit

Some Python dependencies have advisories with no fixed version: `orjson`, which `gradio` pulls in, and Pillow's `ImageMath`, which no code here uses. `python_advisories_with_no_fixed_version` in the justfile lists them, and `python-audit` passes them to `--ignore-until-fixed`, so the recipe fails again as soon as a fixed version is published. Once `uv.lock` holds it, drop the advisory from that list.

## Former names

`former-names`, which `lint` runs, fails on a name in `former_names` in the justfile in any tracked file outside `former_name_files`, except where it matches `former_name_tokens`. Those files keep the previous release's names working, or test that they still work. [Deprecations](deprecations.md) lists what they keep and when it goes.

## Repository settings

No file in the repository sets these; an owner does, under Settings:

- A ruleset on the default branch: no deletion, no force push, linear history, changes through a pull request with squash as the only merge method and every review thread resolved, and the required status checks `All Checks`, `PR Title` and `check`.
- Squash merging only, with the pull request title as the commit title.
- The Renovate app, for `renovate.json` to do anything.
