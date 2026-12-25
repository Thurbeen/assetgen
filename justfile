typescript_packages := "core dashboard"
largest_tracked_file_kib := "1024"
former_names := "assetgen|assetsmith"
former_name_files := "justfile docs/deprecations.md core/schemas/event.schema.json core/src/compat.ts src/thurcast/compat.py workers/klein/thurcast_klein/compat.py app/src-tauri/src/compat.rs workers/quadwild/retopo.sh scripts/private_content.py dashboard/web/ask.ts core/test/compat.test.ts core/test/runner/journal.test.ts core/test/rental/keychain.test.ts core/test/quadwild-env.test.ts core/test-klein/turns.test.ts dashboard/test/migration.test.ts dashboard/test/access.test.ts dashboard/test/no-agents-place-browser.test.ts tests/test_compat.py tests/test_private_content.py"
former_name_tokens := 'assetgen_commit|assetsmith = "thurcast\.cli:legacy_main"|"assetsmith": "src/legacy-cli\.ts\"'
python_advisories_with_no_fixed_version := "PYSEC-2026-4403 PYSEC-2026-4404 PYSEC-2026-4405 PYSEC-2026-4406 GHSA-rr9w-vmjp-9cg9"

# Show the recipes.
default:
    @just --list

# Everything CI checks, on this checkout. Run it before pushing.
gate: workflows large-files lint audit python-audit typescript app python python-types blender klein dense quadwild (private-content "--range" "origin/main..HEAD")

# Type check and test each TypeScript package. The dashboard imports the core, so the core is installed first. $TEST_PART, such as 2/4, runs one part of the test files; without it all run.
typescript *PACKAGES=typescript_packages:
    #!/usr/bin/env bash
    set -euo pipefail
    for package in {{ PACKAGES }}; do
        if [ "$package" = dashboard ]; then (cd core && npm ci); fi
        (cd "$package" && npm ci && npm run typecheck && npm test)
    done

# Build the desktop app and launch it against a temporary store. Needs Rust (rustup) and WebKitGTK 4.1; it starts its own Xvfb when no display is set.
app:
    cd core && npm ci
    cd dashboard && npm ci && npm run build
    cd app && npm ci && npm run typecheck && npm test
    cd app/src-tauri && cargo test --locked

# Lint the TypeScript packages, and fail on a former project name.
lint: former-names
    npm ci
    npx biome ci --error-on-warnings

# Fail on a former project name outside the files that keep the previous release's names working. docs/deprecations.md lists them.
former-names:
    #!/usr/bin/env bash
    set -euo pipefail
    excluded=()
    for file in {{ former_name_files }}; do excluded+=(":!$file"); done
    (git grep -iInE '{{ former_names }}' -- . "${excluded[@]}" || true) | TOKENS='{{ former_name_tokens }}' NAMES='{{ former_names }}' perl -ne 's/$ENV{TOKENS}//gi; if (/$ENV{NAMES}/i) { print; $found = 1 } END { exit $found }' || {
        echo "a former name appears outside the files that keep it: add it to former_name_tokens or former_name_files in the justfile only if it keeps an old name working, and list it in docs/deprecations.md" >&2
        exit 1
    }

# Fail on a known vulnerability in an npm dependency.
audit:
    #!/usr/bin/env bash
    set -euo pipefail
    git ls-files -z 'package-lock.json' '*/package-lock.json' | while IFS= read -r -d '' lockfile; do
        (cd "$(dirname "$lockfile")" && npm audit)
    done

# Fail on a known vulnerability in a Python dependency. See "uv audit" in docs/ci.md for the advisories it skips.
python-audit:
    #!/usr/bin/env bash
    set -euo pipefail
    ignored=()
    for advisory in {{ python_advisories_with_no_fixed_version }}; do
        ignored+=(--ignore-until-fixed "$advisory")
    done
    uv audit --locked "${ignored[@]}"

# Type check the Python pipeline and its workers.
python-types:
    uv run --locked ty check

# Lint, format check and test the Python pipeline, and run one of its stages through the runner.
python:
    uv run --locked ruff check
    uv run --locked ruff format --check
    cd core && npm ci
    uv run --locked pytest
    cd core && THURCAST_PYTHON="{{ justfile_directory() }}/.venv/bin/python" npm run test:python

# Lint, type check and test the Blender worker. Needs Blender on the path or in $THURCAST_BLENDER.
blender:
    cd workers/blender && uv run --locked ruff check
    cd workers/blender && uv run --locked ruff format --check
    cd workers/blender && uv run --locked mypy
    cd workers/blender && ./generate-contract.sh && git diff --exit-code -- thurcast_blender/contract
    cd core && npm ci && npm run test:blender

# Lint and type check the klein image worker, check its generated types, and run it through the runner with its stand-in model.
klein:
    cd workers/klein && uv run --locked ruff check
    cd workers/klein && uv run --locked ruff format --check
    cd workers/klein && uv run --locked mypy
    cd workers/klein && ./generate-contract.sh && test -z "$(git status --porcelain -- thurcast_klein/contract)"
    cd core && npm ci && npm run test:klein

# Lint, type check and test the dense shape worker, its two ComfyUI workflows against the interface of the pinned nodes, and its stage against the fake GPU provider. Downloads no model.
dense:
    cd workers/dense && uv run --locked ruff check
    cd workers/dense && uv run --locked ruff format --check
    cd workers/dense && uv run --locked mypy
    cd workers/dense && ./generate-contract.sh && test -z "$(git status --porcelain -- thurcast_dense/contract)"
    cd workers/dense && uv run --locked python -m unittest
    cd core && npm ci && npm run test:dense

# Post the dense shape workflows to the pinned ComfyUI on the CPU, with empty model files, and write the interface of its nodes. Not in the gate: it installs 6 GB. Run it after a change of ComfyUI's commit or of a workflow.
dense-comfyui:
    cd workers/dense && UV_PROJECT_ENVIRONMENT=.venv-comfyui uv run --locked --no-dev --group comfyui check_comfyui.py

# Build the QuadWild-BiMDF image the retopo stage runs. $THURCAST_CONTAINER names the engine, podman by default.
quadwild-image:
    "${THURCAST_CONTAINER:-podman}" build --tag localhost/thurcast-quadwild:0.0.2 workers/quadwild

# Build the QuadWild-BiMDF image and run the retopo stage with it through the runner.
quadwild: quadwild-image
    cd core && npm ci && npm run test:quadwild

# Give a fresh agent the thurcast skill and a made-up project per scenario, and check what it reached. Not in the gate: it needs claude, the agent program, and spends its tokens. See "Evals" in docs/ci.md.
[positional-arguments]
evals *ARGS:
    uv sync --locked
    cd workers/klein && uv sync --locked
    cd core && npm ci
    node --test "evals/**/*.test.ts"
    node evals/run.ts "$@"

# Audit the GitHub Actions workflows: pinned actions, permissions, injection.
workflows:
    uvx zizmor@1.33.1 --offline .github/workflows

# Fail when a file committed at HEAD is larger than the limit.
large-files:
    #!/usr/bin/env bash
    set -euo pipefail
    git ls-tree -r -l HEAD | awk -v limit={{ largest_tracked_file_kib }} '$4 != "-" && $4 > limit * 1024 { print "over " limit " KiB: " $0; found = 1 } END { exit found }'

# Fail on a private project's name. No argument reads the staged files; see docs/private-content.md.
[positional-arguments]
private-content *ARGS:
    python3 scripts/private_content.py check "$@"

# Check that $PR_TITLE is a Conventional Commit.
pr-title:
    python3 scripts/pr_title.py
