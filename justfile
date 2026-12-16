typescript_packages := "core dashboard"
largest_tracked_file_kib := "1024"

# Show the recipes.
default:
    @just --list

# Everything CI checks, on this checkout. Run it before pushing.
gate: workflows large-files lint audit typescript python (private-content "--range" "origin/main..HEAD")

# Type check and test each TypeScript package.
typescript *PACKAGES=typescript_packages:
    #!/usr/bin/env bash
    set -euo pipefail
    for package in {{ PACKAGES }}; do
        (cd "$package" && npm ci && npm run typecheck && npm test)
    done

# Lint the TypeScript packages.
lint:
    npm ci
    npx biome ci

# Fail on a known vulnerability in an npm dependency.
audit:
    #!/usr/bin/env bash
    set -euo pipefail
    git ls-files -z 'package-lock.json' '*/package-lock.json' | while IFS= read -r -d '' lockfile; do
        (cd "$(dirname "$lockfile")" && npm audit)
    done

# Lint, format check and test the Python pipeline, and run one of its stages through the runner.
python:
    uv run --locked ruff check
    uv run --locked ruff format --check
    uv run --locked pytest
    cd core && npm ci && ASSETGEN_PYTHON="{{ justfile_directory() }}/.venv/bin/python" npm run test:python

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
