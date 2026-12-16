typescript_packages := "core dashboard"
largest_tracked_file_kib := "1024"

# Show the recipes.
default:
    @just --list

# Everything CI checks, on this checkout. Run it before pushing.
gate: workflows large-files lint audit typescript python (private-content "--range origin/main..HEAD")

# Type check and test each TypeScript package that exists.
typescript *PACKAGES=typescript_packages:
    #!/usr/bin/env bash
    set -euo pipefail
    for package in {{ PACKAGES }}; do
        if [ ! -f "$package/package.json" ]; then
            echo "typescript: SKIPPED $package, which has no package.json." >&2
            continue
        fi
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
    for package in . {{ typescript_packages }}; do
        if [ -f "$package/package-lock.json" ]; then
            (cd "$package" && npm audit)
        fi
    done

# Lint, format check and test the Python pipeline.
python:
    uv sync --locked
    uv run ruff check
    uv run ruff format --check
    uv run pytest

# Audit the GitHub Actions workflows: pinned actions, permissions, injection.
workflows:
    uvx zizmor@1.33.1 --offline .github/workflows

# Fail when a tracked file is larger than the limit.
large-files:
    #!/usr/bin/env bash
    set -euo pipefail
    large=$(git ls-files -z | xargs -0 sh -c 'find "$@" -maxdepth 0 -size +{{ largest_tracked_file_kib }}k 2>/dev/null' _)
    if [ -n "$large" ]; then
        printf 'Tracked files over {{ largest_tracked_file_kib }} KiB:\n%s\n' "$large" >&2
        exit 1
    fi

# Fail on a private project's name. No argument reads the staged files; see docs/private-content.md.
private-content *ARGS:
    python3 scripts/private_content.py check {{ ARGS }}

# Check that $PR_TITLE is a Conventional Commit.
pr-title:
    python3 scripts/pr_title.py
