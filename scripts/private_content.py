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
JOINED_WORDS = re.compile(r"[^\W_]+(?:[_-][^\W_]+)+")
JOINT = "_"
NO_COMMIT = "0" * 40


def words(text: str) -> list[str]:
    return WORD.findall(text.lower())


def joined_pairs(text: str) -> list[str]:
    pairs = []
    for joined in JOINED_WORDS.findall(text.lower()):
        parts = words(joined)
        pairs += [JOINT.join(pair) for pair in itertools.pairwise(parts)]
    return pairs


def digest(salt: str, phrase: str) -> str:
    return hashlib.sha256(f"{salt}:{phrase}".encode()).hexdigest()[:16]


def default_config() -> Path:
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "assetgen" / "private-content.toml"


def private_names(config: dict) -> list[str]:
    found = []
    for source in config.get("ids", []):
        rows = json.loads(Path(source["file"]).expanduser().read_text())[source["list"]]
        found += [row[source["key"]] for row in rows]
    for source in config.get("stems", []):
        found += [Path(path).stem for path in glob.glob(os.path.expanduser(source["glob"]))]
    return found


def phrases_to_protect(config: dict) -> tuple[set[str], set[str]]:
    ordinary = set(words(Path(config["ordinary_words"]).expanduser().read_text())) | set(config.get("ordinary", []))
    protected, unprotected = set(), set()
    for term in config.get("terms", []):
        protected |= {" ".join(words(term)), "".join(words(term))}
    for name in private_names(config):
        parts = words(name)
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
                "longest_name": max(len(phrase.split()) for phrase in protected),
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
        spotted = [(word, number) for number, line in enumerate(text.splitlines(), 1) for word in words(line)]
        hits = {number for number, line in enumerate(text.splitlines(), 1) if any(map(self.holds, joined_pairs(line)))}
        for start in range(len(spotted)):
            for length in range(1, self.longest_name + 1):
                if self.holds(" ".join(word for word, _ in spotted[start : start + length])):
                    hits.add(spotted[start][1])
        return sorted(hits)


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True, errors="ignore").stdout


def has_commit(ref: str) -> bool:
    return (
        subprocess.run(["git", "cat-file", "-e", f"{ref}^{{commit}}"], check=False, capture_output=True).returncode == 0
    )


def pushed_range(event: dict) -> str:
    before, after = event.get("before", NO_COMMIT), event["after"]
    if before != NO_COMMIT and has_commit(before):
        return f"{before}..{after}"
    default = f"origin/{event.get('repository', {}).get('default_branch', 'main')}"
    return f"{default}..{after}" if has_commit(default) else after


def texts_to_check(args: argparse.Namespace) -> list[tuple[str, str]]:
    texts = []
    ranges = [args.range] if args.range else []
    for path in git("ls-files", "-z").split("\0"):
        if path:
            texts.append((f"path of tracked file {path}", path))
            if Path(path).is_file():
                texts.append((path, Path(path).read_text(errors="ignore")))
    for path in args.text_file:
        texts.append((str(path), path.read_text(errors="ignore")))
    if args.event:
        event = json.loads(args.event.read_text())
        pull = event.get("pull_request")
        if pull:
            texts.append(("pull request title", pull["title"]))
            texts.append(("pull request body", pull.get("body") or ""))
            texts.append(("branch name", pull["head"]["ref"]))
            ranges.append(f"{pull['base']['sha']}..{pull['head']['sha']}")
        elif event.get("after", NO_COMMIT) != NO_COMMIT:
            texts.append(("branch name", event.get("ref", "")))
            ranges.append(pushed_range(event))
    for commits in ranges:
        for entry in git("log", "--format=%H%x1f%B%x1e", commits).split("\x1e"):
            sha, _, message = entry.strip().partition("\x1f")
            if sha:
                texts.append((f"message of commit {sha[:12]}", message))
    return texts


def check(args: argparse.Namespace) -> int:
    listed = Listed(args.hashes)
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
