# Agent guide

assetsmith turns a prompt or a concept image into a game-ready 3D model. [README.md](README.md) describes the pipeline and [docs/](docs/README.md) the production design.

## Rules

- **This repository is public. Nothing from a private project goes in it:** no generated asset or image, no asset, unit or class name, no project-specific prompt, style profile, palette or store path, and no project or repository name. That covers code, docs, tests, commit messages, branch names, and the titles, descriptions and review threads of pull requests. Examples use made-up names. [docs/private-content.md](docs/private-content.md) describes the check that enforces it.
- A profile that belongs to one project lives in the private profile folder (`$ASSETSMITH_PROFILES`, else `~/.config/assetsmith/profiles`), never in `src/assetsmith/profiles/`.
- Agent files are agent-neutral. This file and `.agents/skills/` are the only copies. `.claude/skills/<name>` is a symlink to `.agents/skills/<name>`, because Claude Code loads project skills only from `.claude/skills/`. There is no `CLAUDE.md`: Claude Code reads `AGENTS.md` when no `CLAUDE.md` exists.
- Python runs through `uv`. Squash merges only; the pull request title is a Conventional Commit.
- Only one GPU stage runs at a time on an 8 GB card.

## Gate

Run it before pushing:

```sh
just gate
```

The [justfile](justfile) is the only place a check's command is written. CI runs one recipe of the gate per job, and `prek install` runs the private-content check on every commit and commit message and the whole gate on every push. [docs/ci.md](docs/ci.md) lists the recipes and the checks, and says how to add one.

The gate needs `just`, `uv`, Node 26 or later, `python3`, and for the desktop app Rust through rustup and WebKitGTK 4.1.

## Skills

- [.agents/skills/assetsmith](.agents/skills/assetsmith/SKILL.md): run the pipeline, inspect a stage's output, re-run a stage with new params.
