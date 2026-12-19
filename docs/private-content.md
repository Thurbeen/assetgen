# Private content check

This repository is public. The projects that use assetsmith may be private. The check fails a push or a pull request that holds a private project's name or one of its asset names.

```text
private files (outside the repo)          this repository                       GitHub Actions
names, terms, word list  ──refresh──►  scripts/private-content-hashes.json  ──check──►  fail or pass
                                        salt + one hash per protected phrase
```

## What is checked

`python3 scripts/private_content.py check` reads the committed hashes and looks at:

- every tracked file as staged in the index, and its path, from any folder of the repository;
- with `--range A..B`, each commit in that range: its message, author and committer, the lines it adds and the paths it adds or changes, against each parent. A name added by one commit and removed by a later one still fails;
- with `--event <file>`, a GitHub event payload: the pull request's title, body, branch name and commits, or a push's branch name and pushed commits;

  | Push | Commits read |
  | --- | --- |
  | To the default branch | `before..after`. None when `before` is unusable: the first push, or a force-push whose earlier head is gone. |
  | To another branch, fast-forward | `before..after`, without the commits the default branch already holds. |
  | To another branch, forced, or a new branch, or `before` missing from the clone | Every commit of the pushed head that the default branch does not hold: from the merge base with it to the pushed head. |

  A branch's run never reads a commit the default branch already holds, so a rebase or a merge of the default branch brings none of its history into the check. The clone needs `origin/<default branch>`; without it the check reads `before..after`, or the whole history of the pushed head when `before` is unusable.

- with `--text-file <file>`, any other file, such as a commit message being written.

It prints the place and the line, never the name, and exits 1.

The workflow `.github/workflows/private-content.yml` runs it on every push and on every pull request, including when the title or the description is edited. Locally `just gate` runs it with `--range origin/main..HEAD` (see [AGENTS.md](../AGENTS.md)), and `prek install` runs it on every commit and commit message. Each of them calls the `private-content` recipe of the [justfile](../justfile), which passes its arguments to the script.

The check comes after the fact on GitHub: a name that reached a pushed commit or a pull request is already public. Run the gate before pushing.

## What is protected

The list of names is private, so the repository holds only salted SHA-256 hashes of lower-cased phrases. A phrase is one word or several words in a row. Every text is read twice: once as whole words of letters and digits (`StoneLantern2` is `stonelantern2`), once split at each change of case and at each digit (`stone`, `lantern`, `2`). Names are hashed in both readings.

| Source | Protected |
| --- | --- |
| A term (the project's name, its repository, its profile names) | Always, as written with any separators and as one joined word. |
| A word of an asset name that is not an ordinary English word, three letters or longer | Always, alone. |
| An asset name of three or more words | The whole name with any separators, and as one joined word. |
| An asset name of two ordinary words, such as `stone_lantern` | Only joined: `stone_lantern`, `stone-lantern`, `StoneLantern`, `stonelantern`. `stone lantern` in a sentence passes. |

Ordinary means: in the word list the private configuration points to, or in its `ordinary` list.

## What is not protected

- **An asset name that is one ordinary English word.** A check on such a word would fail normal prose and code. Such a word alone does not identify a project; keep made-up examples anyway.
- **Two ordinary words written apart**, for the same reason.
- **Words of one or two letters, and numbers**, alone.
- **Plurals, typos and translations** of a name, unless listed as terms. A name in lower case glued to other letters (`stonelanterns`) passes too.
- **Pixels.** A binary file is read as text, so a name in its bytes or its path fails, but a name drawn in an image does not.
- **Review comments on GitHub**, and the message of an annotated tag. The workflow sees the title, the body, the branch and the commits.
- **History and other branches.** The check reads the tracked files, the given range and the event. A name in an older commit, in another branch or in a closed pull request stays until someone rewrites or deletes it.
- **A force-push of the default branch** whose earlier head is gone: no range is left to read.
- **A pull request that edits the script or the hash file** runs its own version. Read such a diff by hand.
- **Anyone who wants the names.** The salt is public, so a short or guessable name is found by hashing a dictionary against the list in seconds. The hashes hide the names from casual reading only.

## Refreshing the hashes

Run it when the private project gains a name, from a machine that has the private files:

```sh
python3 scripts/private_content.py refresh
python3 scripts/private_content.py check
```

`refresh` reads `$XDG_CONFIG_HOME/assetsmith/private-content.toml` (`~/.config/assetsmith/private-content.toml`), or the file given by `--config`, and rewrites `scripts/private-content-hashes.json` with a new salt. `--list-unprotected` prints the ordinary words it left out. Commit the hash file.

The configuration, with made-up values:

```toml
terms = ["Velvet Harbor", "velvet-harbor-assets"]
ordinary_words = "~/.config/assetsmith/ordinary-words.txt"
ordinary = ["favicon"]

[[ids]]
file = "~/velvet/inventory.json"
list = "rows"
key = "id"

[[stems]]
glob = "~/velvet/generators/*.py"
```

- `terms`: phrases that are always protected, even when they are ordinary words.
- `ordinary_words`: a text file of ordinary words, any English word list.
- `ordinary`: more words to treat as ordinary, for a name that is a common technical word.
- `ids`: a JSON file whose `list` holds objects; each object's `key` is a name.
- `stems`: files whose names, without the extension, are names.
