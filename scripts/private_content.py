"""Keep private project names out of this public repository.

  private_content.py check [--range A..B] [--event event.json] [--text-file FILE]...
  private_content.py refresh [--config private-content.toml] [--out FILE] [--list-unprotected]

check reads the salted hashes committed next to this script and fails when a tracked file, its
path, a commit message in the range, or the pull request title, body or branch name of the event
holds a listed name. refresh rebuilds the hashes from a private configuration file that lives
outside the repository. docs/private-content.md explains both.
"""

import argparse
import glob
import hashlib
import itertools
import json
import os
import re
import secrets
import subprocess
import sys
import tomllib
from pathlib import Path

HASHES = Path(__file__).resolve().parent / "private-content-hashes.json"
WORD = re.compile(r"[^\W_]+")
JOINED_WORDS = re.compile(r"[^\W_]+(?:[_-][^\W_]+)*")
JOINT = "_"
NO_COMMIT = "0" * 40


def split_at_case_and_digit_changes(token: str) -> list[str]:
    pieces = [token[0]]
    for before, char, after in zip(token, token[1:], token[2:] + " ", strict=False):
        starts_a_word = (
            (before.islower() and char.isupper())
            or (before.isdigit() != char.isdigit())
            or (before.isupper() and char.isupper() and after.islower())
        )
        if starts_a_word:
            pieces.append(char)
        else:
            pieces[-1] += char
    return [piece.lower() for piece in pieces]


def whole_words(text: str) -> list[str]:
    return [token.lower() for token in WORD.findall(text)]


def split_words(text: str) -> list[str]:
    return [piece for token in WORD.findall(text) for piece in split_at_case_and_digit_changes(token)]


READINGS = (whole_words, split_words)


def joined_pairs(text: str) -> list[str]:
    pairs = []
    for joined in JOINED_WORDS.findall(text):
        pairs += [JOINT.join(pair) for pair in itertools.pairwise(split_words(joined))]
    return pairs


def digest(salt: str, phrase: str) -> str:
    return hashlib.sha256(f"{salt}:{phrase}".encode()).hexdigest()[:16]


def default_config() -> Path:
    folder = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    current = folder / "thurcast" / "private-content.toml"
    legacy = folder / "assetsmith" / "private-content.toml"
    return legacy if legacy.exists() and not current.exists() else current


def private_names(config: dict) -> list[str]:
    found = []
    for source in config.get("ids", []):
        rows = json.loads(Path(source["file"]).expanduser().read_text())[source["list"]]
        found += [row[source["key"]] for row in rows]
    for source in config.get("stems", []):
        found += [Path(path).stem for path in glob.glob(os.path.expanduser(source["glob"]))]
    return found


def phrases_to_protect(config: dict) -> tuple[set[str], set[str]]:
    word_list = Path(config["ordinary_words"]).expanduser().read_text()
    ordinary = set(whole_words(word_list)) | set(config.get("ordinary", []))
    protected, unprotected = set(), set()
    for term, read in itertools.product(config.get("terms", []), READINGS):
        protected |= {" ".join(read(term)), "".join(read(term))}
    for name, read in itertools.product(private_names(config), READINGS):
        parts = read(name)
        distinctive = [part for part in parts if part not in ordinary and len(part) >= 3 and not part.isdigit()]
        protected |= set(distinctive)
        unprotected |= set(parts) - set(distinctive)
        if len(parts) == 2 and not distinctive:
            protected |= {JOINT.join(parts), "".join(parts)}
        elif len(parts) > 1:
            protected |= {" ".join(parts), "".join(parts)}
    return protected, unprotected - protected


def refresh(args: argparse.Namespace) -> int:
    config = tomllib.loads(args.config.read_text())
    protected, unprotected = phrases_to_protect(config)
    salt = secrets.token_hex(16)
    args.out.write_text(
        json.dumps(
            {
                "salt": salt,
                "longest_name": max((len(phrase.split()) for phrase in protected), default=1),
                "hashes": sorted(digest(salt, phrase) for phrase in protected),
            },
            indent=1,
        )
        + "\n"
    )
    print(f"{len(protected)} hashes written to {args.out}; {len(unprotected)} ordinary words left unprotected")
    if args.list_unprotected:
        print("\n".join(sorted(unprotected)))
    return 0


class Listed:
    def __init__(self, path: Path):
        stored = json.loads(path.read_text())
        self.salt = stored["salt"]
        self.longest_name = stored["longest_name"]
        self.hashes = set(stored["hashes"])
        self.known: dict[str, bool] = {}

    def holds(self, phrase: str) -> bool:
        if phrase not in self.known:
            self.known[phrase] = digest(self.salt, phrase) in self.hashes
        return self.known[phrase]

    def lines_with_a_name(self, text: str) -> list[int]:
        lines = list(enumerate(text.split("\n"), 1))
        hits = {number for number, line in lines if any(map(self.holds, joined_pairs(line)))}
        for read in READINGS:
            spotted = [(word, number) for number, line in lines for word in read(line)]
            for start in range(len(spotted)):
                for length in range(1, self.longest_name + 1):
                    if self.holds(" ".join(word for word, _ in spotted[start : start + length])):
                        hits.add(spotted[start][1])
        return sorted(hits)


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout.decode(errors="ignore")


def has_commit(ref: str) -> bool:
    return (
        subprocess.run(["git", "cat-file", "-e", f"{ref}^{{commit}}"], check=False, capture_output=True).returncode == 0
    )


def pushed_commits(event: dict) -> list[str]:
    before, after = event.get("before", NO_COMMIT), event["after"]
    default_branch = event.get("repository", {}).get("default_branch", "main")
    default = f"refs/remotes/origin/{default_branch}"
    before_is_known = before != NO_COMMIT and has_commit(before)
    pushes_the_default_branch = event.get("ref") == f"refs/heads/{default_branch}"
    if before_is_known and (pushes_the_default_branch or not has_commit(default)):
        return [f"{before}..{after}"]
    if not has_commit(default):
        return [after]
    if before_is_known and not event.get("forced"):
        return [f"{before}..{after}", f"^{default}"]
    return [f"{default}..{after}"]


SUBMODULE = "160000"


def staged_files() -> list[tuple[str, str]]:
    entries = [entry.split("\t", 1) for entry in git("ls-files", "-s", "-z").split("\0") if entry]
    blobs = [(path, meta.split()[1]) for meta, path in entries if not meta.startswith(SUBMODULE)]
    listing = "".join(f"{sha}\n" for _, sha in blobs).encode()
    stream = subprocess.run(["git", "cat-file", "--batch"], input=listing, check=True, capture_output=True).stdout
    files, offset = [(path, "") for meta, path in entries if meta.startswith(SUBMODULE)], 0
    for path, _ in blobs:
        header_end = stream.index(b"\n", offset)
        size = int(stream[offset:header_end].split()[2])
        files.append((path, stream[header_end + 1 : header_end + 1 + size].decode(errors="ignore")))
        offset = header_end + size + 2
    return files


def commits_to_check(commits: list[str]) -> list[tuple[str, str]]:
    texts = []
    against_each_parent = ["diff-tree", "--root", "-m", "-r", "--no-renames", "--no-commit-id", "--no-color"]
    for sha in git("rev-list", *commits).split():
        patch = git(*against_each_parent, "--no-ext-diff", "--patch", "--unified=0", sha)
        added = [line[1:] for line in patch.split("\n") if line.startswith("+")]
        changed = git(*against_each_parent, "--name-status", "-z", sha).split("\0")
        kept = [path for status, path in zip(changed[::2], changed[1::2], strict=False) if status != "D"]
        texts.append(
            (f"author or message of commit {sha[:12]}", git("log", "-1", "--format=%an%n%ae%n%cn%n%ce%n%B", sha))
        )
        texts.append((f"changes of commit {sha[:12]}", "\n".join(added)))
        texts.append((f"path changed by commit {sha[:12]}", "\n".join(kept)))
    return texts


def texts_to_check(args: argparse.Namespace) -> list[tuple[str, str]]:
    texts = []
    rev_list_arguments = [[args.range]] if args.range else []
    for path, text in staged_files():
        texts.append((f"path of tracked file {path}", path))
        texts.append((path, text))
    for path in args.text_file:
        texts.append((str(path), path.read_text(errors="ignore")))
    if args.event:
        event = json.loads(args.event.read_text())
        pull = event.get("pull_request")
        if pull:
            texts.append(("pull request title", pull["title"]))
            texts.append(("pull request body", pull.get("body") or ""))
            texts.append(("branch name", pull["head"]["ref"]))
            rev_list_arguments.append([f"{pull['base']['sha']}..{pull['head']['sha']}"])
        elif event.get("after", NO_COMMIT) != NO_COMMIT:
            texts.append(("branch name", event.get("ref", "")))
            rev_list_arguments.append(pushed_commits(event))
    for commits in rev_list_arguments:
        texts += commits_to_check(commits)
    return texts


def check(args: argparse.Namespace) -> int:
    listed = Listed(args.hashes)
    args.event = args.event and args.event.resolve()
    args.text_file = [path.resolve() for path in args.text_file]
    os.chdir(git("rev-parse", "--show-toplevel").strip())
    failures = [f"{where}:{line}" for where, text in texts_to_check(args) for line in listed.lines_with_a_name(text)]
    for failure in failures:
        print(f"{failure}: holds a listed private name")
    if failures:
        print(f"{len(failures)} places hold a private name; see docs/private-content.md")
    return 1 if failures else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    checking = commands.add_parser("check")
    checking.add_argument("--hashes", type=Path, default=HASHES)
    checking.add_argument("--range", help="commits whose messages are checked, as git log takes them")
    checking.add_argument("--event", type=Path, help="the GitHub event payload of a push or a pull request")
    checking.add_argument("--text-file", type=Path, action="append", default=[], help="another file to check")
    refreshing = commands.add_parser("refresh")
    refreshing.add_argument("--config", type=Path, default=default_config())
    refreshing.add_argument("--out", type=Path, default=HASHES)
    refreshing.add_argument("--list-unprotected", action="store_true")
    args = parser.parse_args()
    return refresh(args) if args.command == "refresh" else check(args)


if __name__ == "__main__":
    sys.exit(main())
