# Agent guide

assetgen turns a prompt or a concept image into a game-ready 3D model. [README.md](README.md) describes the pipeline and [docs/](docs/README.md) the production design.

## Rules

- **This repository is public. Nothing from a private project goes in it:** no generated asset or image, no asset, unit or class name, no project-specific prompt, style profile, palette or store path, and no project or repository name. That covers code, docs, tests, commit messages, branch names, and the titles, descriptions and review threads of pull requests. Examples use made-up names. [docs/private-content.md](docs/private-content.md) describes the check that enforces it.
- A profile that belongs to one project lives in the private profile folder (`$ASSETGEN_PROFILES`, else `~/.config/assetgen/profiles`), never in `src/assetgen/profiles/`.
- Agent files are agent-neutral. This file and `.agents/skills/` are the only copies. `.claude/skills/<name>` is a symlink to `.agents/skills/<name>`, because Claude Code loads project skills only from `.claude/skills/`. There is no `CLAUDE.md`: Claude Code reads `AGENTS.md` when no `CLAUDE.md` exists.
- Python runs through `uv`. Squash merges only; the pull request title is a Conventional Commit.
- Only one GPU stage runs at a time on an 8 GB card.

## Gate

Run all of it before pushing:

```sh
uv run pytest
uv run ruff check
uv run ruff format --check
python3 scripts/private_content.py check --range origin/main..HEAD
```

A change under `core/` also runs `npm ci`, `npm run typecheck` and `npm test` in `core/` (Node 26 or later).

`prek install` adds the private-content check to every commit and commit message.

## Skills

- [.agents/skills/assetgen](.agents/skills/assetgen/SKILL.md): run the pipeline, inspect a stage's output, re-run a stage with new params.
