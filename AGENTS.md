# Agent guide

Thurcast turns a prompt or a concept image into a game-ready 3D model. [README.md](README.md) describes the pipeline and [docs/](docs/README.md) everything else.

## Rules

- **This repository is public. Nothing from a private project goes in it:** no generated asset or image, no asset, unit or class name, no project-specific prompt, style profile, palette or store path, and no project or repository name. That covers code, docs, tests, commit messages, branch names, and the titles, descriptions and review threads of pull requests. Examples use made-up names. [docs/private-content.md](docs/private-content.md) describes the check that enforces it.
- A profile that belongs to one project lives in the private profile folder (`$THURCAST_PROFILES`, else `~/.config/thurcast/profiles`), never in `src/thurcast/profiles/`.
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

- [.agents/skills/thurcast](.agents/skills/thurcast/SKILL.md): drive thurcast from an agent's chat with the `thurcast` command. Its body holds the rules for every request, and `references/` one file per journey: troubleshoot, set up, direct the art, make images, review, 3D stages, rent.
- A new capability needs a `thurcast` command and a line in the skill that names it: `dashboard/test/skills.test.ts` fails otherwise, unless the capability is listed there with the reason it has no command. The skill never gives a page click as the only way.
- Another project installs the skill with the skills installer: `npx skills add Thurbeen/thurcast`.
