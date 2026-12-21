import json
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "private_content.py"


def git(repo: Path, *args: str) -> str:
    identity = ["-c", "user.name=tester", "-c", "user.email=tester@example.test"]
    return subprocess.run(["git", "-C", str(repo), *identity, *args], check=True, capture_output=True, text=True).stdout


def commit(repo: Path, name: str, text: str, message: str) -> str:
    path = repo / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", message)
    return git(repo, "rev-parse", "HEAD").strip()


def check(repo: Path, hashes: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(SCRIPT), "check", "--hashes", str(hashes), *args],
        cwd=repo,
        check=False,
        capture_output=True,
        text=True,
    )


@pytest.fixture
def hashes(tmp_path: Path) -> Path:
    private = tmp_path / "private"
    (private / "generators").mkdir(parents=True)
    (private / "generators" / "zorblat.py").write_text("")
    (private / "generators" / "lantern.py").write_text("")
    (private / "inventory.json").write_text(
        json.dumps(
            {
                "rows": [
                    {"id": "prop_moon_gate"},
                    {"id": "icon-quux-anvil"},
                    {"id": "lantern_gate"},
                    {"id": "glim"},
                    {"id": "anvil_gate2"},
                ]
            }
        )
    )
    (private / "ordinary.txt").write_text("lantern\nmoon\ngate\nprop\nicon\nanvil\nvelvet\n")
    (private / "private-content.toml").write_text(
        f"""
terms = ["Velvet Harbor", "velvet"]
ordinary = ["glim"]
ordinary_words = "{private / "ordinary.txt"}"

[[ids]]
file = "{private / "inventory.json"}"
list = "rows"
key = "id"

[[stems]]
glob = "{private / "generators"}/*.py"
"""
    )
    out = tmp_path / "hashes.txt"
    done = subprocess.run(
        [sys.executable, str(SCRIPT), "refresh", "--config", str(private / "private-content.toml"), "--out", str(out)],
        check=False,
        capture_output=True,
        text=True,
    )
    assert done.returncode == 0, done.stderr
    return out


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    folder = tmp_path / "repo"
    folder.mkdir()
    git(folder, "init", "-q", "-b", "main")
    commit(folder, "README.md", "A lantern by the gate, under the moon.\n", "docs: start")
    return folder


def test_the_hash_file_holds_no_private_name_in_clear(hashes: Path):
    text = hashes.read_text().lower()

    for name in ("zorblat", "velvet", "harbor", "quux", "moon"):
        assert name not in text


def test_a_clean_repository_passes(repo: Path, hashes: Path):
    done = check(repo, hashes, "--range", "HEAD")

    assert done.returncode == 0, done.stdout + done.stderr


@pytest.mark.parametrize(
    "text",
    [
        "the Zorblat walks",
        "see Velvet-Harbor for more",
        "VELVETHARBOR",
        "draw prop_moon_gate first",
        "a Prop Moon Gate",
        "quux",
        "lantern_gate",
        "the Lantern-Gate",
        "lanterngate",
        "class ZorblatRig",
        "zorblat2.png",
        "VelvetHarborAssets",
        "LanternGate",
        "XMLZorblat",
        "ZorBlat",
        "gate2",
    ],
)
def test_a_tracked_file_with_a_listed_name_fails(repo: Path, hashes: Path, text: str):
    commit(repo, "docs/notes.md", f"first line\n{text}\n", "docs: notes")

    done = check(repo, hashes)

    assert done.returncode == 1
    assert "docs/notes.md:2" in done.stdout
    assert text not in done.stdout


def test_a_tracked_file_named_after_a_listed_name_fails(repo: Path, hashes: Path):
    commit(repo, "models/zorblat.txt", "clean\n", "feat: a model")

    done = check(repo, hashes)

    assert done.returncode == 1
    assert "path of tracked file" in done.stdout


def test_a_commit_message_with_a_listed_name_fails(repo: Path, hashes: Path):
    start = git(repo, "rev-parse", "HEAD").strip()
    sha = commit(repo, "notes.md", "clean\n", "feat: draw the zorblat")
    commit(repo, "more.md", "clean\n", "feat: more")

    done = check(repo, hashes, "--range", f"{start}..HEAD")

    assert done.returncode == 1
    assert f"author or message of commit {sha[:12]}" in done.stdout


def test_ordinary_words_alone_or_two_of_them_apart_are_not_protected(repo: Path, hashes: Path):
    commit(repo, "notes.md", "a lantern, an anvil and a gate on the moon; a glim; the lantern gate\n", "feat: lantern")

    done = check(repo, hashes, "--range", "HEAD")

    assert done.returncode == 0, done.stdout


def test_a_term_is_protected_even_when_it_is_an_ordinary_word(repo: Path, hashes: Path):
    commit(repo, "notes.md", "soft velvet\n", "feat: cloth")

    assert check(repo, hashes).returncode == 1


def test_a_pull_request_title_body_and_branch_are_checked(repo: Path, hashes: Path, tmp_path: Path):
    head = git(repo, "rev-parse", "HEAD").strip()
    for field, location in (("title", "pull request title"), ("body", "pull request body"), ("ref", "branch name")):
        pull = {
            "title": "feat: clean",
            "body": "clean",
            "base": {"sha": head},
            "head": {"sha": head, "ref": "feat/clean"},
        }
        if field == "ref":
            pull["head"]["ref"] = "feat/zorblat-views"
        else:
            pull[field] = "about the zorblat"
        event = tmp_path / f"event-{field}.json"
        event.write_text(json.dumps({"pull_request": pull}))

        done = check(repo, hashes, "--event", str(event))

        assert done.returncode == 1
        assert location in done.stdout


def test_a_push_event_checks_the_pushed_commits(repo: Path, hashes: Path, tmp_path: Path):
    before = git(repo, "rev-parse", "HEAD").strip()
    after = commit(repo, "notes.md", "clean\n", "feat: the quux")
    event = tmp_path / "event.json"
    event.write_text(json.dumps({"ref": "refs/heads/main", "before": before, "after": after}))

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 1
    assert "author or message of commit" in done.stdout


def test_a_name_added_then_removed_inside_the_range_fails(repo: Path, hashes: Path):
    start = git(repo, "rev-parse", "HEAD").strip()
    added = commit(repo, "notes.md", "the zorblat\n", "feat: notes")
    commit(repo, "notes.md", "clean\n", "fix: notes")

    done = check(repo, hashes, "--range", f"{start}..HEAD")

    assert done.returncode == 1
    assert f"changes of commit {added[:12]}" in done.stdout


@pytest.mark.parametrize("message", ["ok\x1fzorblat here", "ok\x1ezorblat here"])
def test_a_commit_message_with_control_characters_is_read_whole(repo: Path, hashes: Path, message: str):
    commit(repo, "notes.md", "clean\n", message)

    done = check(repo, hashes, "--range", "HEAD~1..HEAD")

    assert done.returncode == 1
    assert "author or message of commit" in done.stdout


def test_an_empty_file_with_a_listed_name_added_then_removed_inside_the_range_fails(repo: Path, hashes: Path):
    start = git(repo, "rev-parse", "HEAD").strip()
    added = commit(repo, "zorblat", "", "feat: placeholder")
    git(repo, "rm", "-q", "zorblat")
    git(repo, "commit", "-q", "-m", "fix: placeholder")

    done = check(repo, hashes, "--range", f"{start}..HEAD")

    assert done.returncode == 1
    assert f"path changed by commit {added[:12]}" in done.stdout
    assert done.stdout.count("commit") == 1


@pytest.mark.parametrize("line", ["ok\x0czorblat", "ok\rzorblat", "++ zorblat"])
def test_a_name_in_an_unusual_added_line_fails(repo: Path, hashes: Path, line: str):
    start = git(repo, "rev-parse", "HEAD").strip()
    (repo / "notes.md").write_bytes(f"{line}\n".encode())
    commit(repo, "other.md", "clean\n", "feat: notes")
    commit(repo, "notes.md", "clean\n", "fix: notes")

    assert check(repo, hashes, "--range", f"{start}..HEAD").returncode == 1


def test_a_name_added_by_a_merge_resolution_fails(repo: Path, hashes: Path):
    git(repo, "checkout", "-q", "-b", "side")
    commit(repo, "side.md", "clean\n", "feat: side")
    git(repo, "checkout", "-q", "main")
    commit(repo, "main.md", "clean\n", "feat: main")
    git(repo, "merge", "-q", "--no-ff", "--no-commit", "side")
    (repo / "merged.md").write_text("the zorblat\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "merge side")
    commit(repo, "merged.md", "clean\n", "fix: merged")

    done = check(repo, hashes, "--range", "HEAD~2..HEAD")

    assert done.returncode == 1
    assert "changes of commit" in done.stdout


def test_an_author_with_a_listed_name_fails(repo: Path, hashes: Path):
    (repo / "notes.md").write_text("clean\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "feat: notes", "--author", "Zorblat Fan <fan@example.test>")

    done = check(repo, hashes, "--range", "HEAD~1..HEAD")

    assert done.returncode == 1
    assert "author or message of commit" in done.stdout


def test_the_staged_content_is_checked_not_the_working_copy(repo: Path, hashes: Path):
    (repo / "notes.md").write_text("the zorblat\n")
    git(repo, "add", "notes.md")
    (repo / "notes.md").write_text("clean\n")

    done = check(repo, hashes)

    assert done.returncode == 1
    assert "notes.md:1" in done.stdout


def test_the_whole_repository_is_checked_from_a_subfolder(repo: Path, hashes: Path):
    commit(repo, "top.md", "the zorblat\n", "docs: top")
    commit(repo, "sub/clean.md", "clean\n", "docs: sub")

    done = check(repo / "sub", hashes)

    assert done.returncode == 1
    assert "top.md:1" in done.stdout


def test_a_pull_request_event_checks_the_commits_between_base_and_head(repo: Path, hashes: Path, tmp_path: Path):
    base = git(repo, "rev-parse", "HEAD").strip()
    commit(repo, "notes.md", "clean\n", "feat: the quux")
    head = commit(repo, "more.md", "clean\n", "feat: more")
    pull = {"title": "feat: clean", "body": None, "base": {"sha": base}, "head": {"sha": head, "ref": "feat/clean"}}
    event = tmp_path / "event.json"
    event.write_text(json.dumps({"pull_request": pull}))

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 1
    assert "author or message of commit" in done.stdout


@pytest.mark.parametrize("before", ["0" * 40, "1" * 40])
def test_a_push_without_a_usable_before_checks_the_commits_not_on_the_default_branch(
    repo: Path, hashes: Path, tmp_path: Path, before: str
):
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    commit(repo, "notes.md", "clean\n", "feat: the quux")
    after = commit(repo, "more.md", "clean\n", "feat: more")
    event = tmp_path / "event.json"
    event.write_text(
        json.dumps(
            {"ref": "refs/heads/feat/clean", "before": before, "after": after, "repository": {"default_branch": "main"}}
        )
    )

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 1
    assert "author or message of commit" in done.stdout


def test_a_deleted_branch_event_checks_only_the_tree(repo: Path, hashes: Path, tmp_path: Path):
    event = tmp_path / "event.json"
    event.write_text(json.dumps({"ref": "refs/heads/feat/gone", "before": "1" * 40, "after": "0" * 40}))

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 0, done.stdout + done.stderr


def test_a_text_file_outside_the_tree_is_checked(repo: Path, hashes: Path, tmp_path: Path):
    message = tmp_path / "COMMIT_EDITMSG"
    message.write_text("feat: draw the zorblat\n")

    done = check(repo, hashes, "--text-file", str(message))

    assert done.returncode == 1
    assert f"{message}:1" in done.stdout


def test_the_committed_hash_file_passes_on_this_repository():
    root = SCRIPT.parent.parent

    done = subprocess.run([sys.executable, str(SCRIPT), "check"], cwd=root, check=False, capture_output=True, text=True)

    assert done.returncode == 0, done.stdout + done.stderr


def push_event(tmp_path: Path, ref: str, before: str, after: str, forced: bool = False) -> Path:
    event = tmp_path / "event.json"
    payload = {"ref": ref, "before": before, "after": after, "forced": forced, "repository": {"default_branch": "main"}}
    event.write_text(json.dumps(payload))
    return event


@pytest.fixture
def branch_cut_before_a_listed_name_reached_main(repo: Path) -> str:
    git(repo, "checkout", "-q", "-b", "feat/clean")
    tip_before_the_rebase = commit(repo, "feature.md", "clean\n", "feat: clean work")
    git(repo, "checkout", "-q", "main")
    commit(repo, "notes.md", "the zorblat\n", "docs: notes")
    commit(repo, "notes.md", "clean\n", "docs: remove a name")
    git(repo, "update-ref", "refs/remotes/origin/main", "main")
    return tip_before_the_rebase


def test_a_forced_push_of_a_rebased_clean_branch_passes(
    repo: Path, hashes: Path, tmp_path: Path, branch_cut_before_a_listed_name_reached_main: str
):
    git(repo, "checkout", "-q", "feat/clean")
    git(repo, "rebase", "-q", "main")
    after = git(repo, "rev-parse", "HEAD").strip()
    event = push_event(
        tmp_path, "refs/heads/feat/clean", branch_cut_before_a_listed_name_reached_main, after, forced=True
    )

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 0, done.stdout + done.stderr


@pytest.mark.parametrize("before", ["0" * 40, "1" * 40])
def test_a_push_without_a_usable_before_skips_the_commits_of_the_default_branch(
    repo: Path, hashes: Path, tmp_path: Path, branch_cut_before_a_listed_name_reached_main: str, before: str
):
    git(repo, "checkout", "-q", "-B", "feat/clean", "main")
    after = commit(repo, "feature.md", "clean\n", "feat: clean work")
    event = push_event(tmp_path, "refs/heads/feat/clean", before, after)

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 0, done.stdout + done.stderr


def test_a_forced_push_that_adds_a_listed_name_fails(
    repo: Path, hashes: Path, tmp_path: Path, branch_cut_before_a_listed_name_reached_main: str
):
    git(repo, "checkout", "-q", "feat/clean")
    git(repo, "rebase", "-q", "main")
    added = commit(repo, "more.md", "clean\n", "feat: the quux")
    event = push_event(
        tmp_path, "refs/heads/feat/clean", branch_cut_before_a_listed_name_reached_main, added, forced=True
    )

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 1
    assert done.stdout.count("commit") == 1
    assert f"author or message of commit {added[:12]}" in done.stdout


def test_a_forced_push_reads_again_the_branch_commits_it_keeps(
    repo: Path, hashes: Path, tmp_path: Path, branch_cut_before_a_listed_name_reached_main: str
):
    git(repo, "checkout", "-q", "-B", "feat/clean", "main")
    kept = commit(repo, "more.md", "clean\n", "feat: the quux")
    after = commit(repo, "feature.md", "clean\n", "feat: clean work")
    event = push_event(tmp_path, "refs/heads/feat/clean", kept, after, forced=True)

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 1
    assert f"author or message of commit {kept[:12]}" in done.stdout


def test_a_branch_named_like_the_remote_default_branch_hides_no_commit(
    repo: Path, hashes: Path, tmp_path: Path, branch_cut_before_a_listed_name_reached_main: str
):
    git(repo, "checkout", "-q", "-B", "origin/main", "main")
    before = commit(repo, "feature.md", "clean\n", "feat: clean work")
    added = commit(repo, "more.md", "clean\n", "feat: the quux")
    event = push_event(tmp_path, "refs/heads/origin/main", before, added)

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 1
    assert f"author or message of commit {added[:12]}" in done.stdout


def test_a_normal_push_that_adds_a_listed_name_fails(
    repo: Path, hashes: Path, tmp_path: Path, branch_cut_before_a_listed_name_reached_main: str
):
    git(repo, "checkout", "-q", "feat/clean")
    added = commit(repo, "more.md", "clean\n", "feat: the quux")
    event = push_event(tmp_path, "refs/heads/feat/clean", branch_cut_before_a_listed_name_reached_main, added)

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 1
    assert f"author or message of commit {added[:12]}" in done.stdout


def test_a_normal_push_that_merges_the_default_branch_skips_its_commits(
    repo: Path, hashes: Path, tmp_path: Path, branch_cut_before_a_listed_name_reached_main: str
):
    git(repo, "checkout", "-q", "feat/clean")
    git(repo, "merge", "-q", "--no-ff", "-m", "merge main", "main")
    after = git(repo, "rev-parse", "HEAD").strip()
    event = push_event(tmp_path, "refs/heads/feat/clean", branch_cut_before_a_listed_name_reached_main, after)

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 0, done.stdout + done.stderr


def test_a_push_to_the_default_branch_checks_the_pushed_commits(
    repo: Path, hashes: Path, tmp_path: Path, branch_cut_before_a_listed_name_reached_main: str
):
    before = git(repo, "rev-parse", "main~2").strip()
    after = git(repo, "rev-parse", "main").strip()
    event = push_event(tmp_path, "refs/heads/main", before, after, forced=True)

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 1
    assert "changes of commit" in done.stdout


def test_a_push_in_a_clone_without_the_default_branch_checks_only_the_pushed_commits(
    repo: Path, hashes: Path, tmp_path: Path
):
    commit(repo, "notes.md", "the zorblat\n", "docs: notes")
    before = commit(repo, "notes.md", "clean\n", "docs: remove a name")
    git(repo, "checkout", "-q", "-b", "feat/clean")
    after = commit(repo, "feature.md", "clean\n", "feat: clean work")
    event = push_event(tmp_path, "refs/heads/feat/clean", before, after, forced=True)

    done = check(repo, hashes, "--event", str(event))

    assert done.returncode == 0, done.stdout + done.stderr


def default_config(home: Path) -> Path:
    environment = {"PATH": "/usr/bin:/bin", "HOME": str(home), "XDG_CONFIG_HOME": str(home / ".config")}
    code = f"import runpy; print(runpy.run_path({str(SCRIPT)!r})['default_config']())"
    return Path(
        subprocess.run(
            [sys.executable, "-c", code], env=environment, check=True, capture_output=True, text=True
        ).stdout.strip()
    )


def test_the_configuration_is_read_from_the_old_folder_until_the_new_one_has_it(tmp_path: Path):
    old = tmp_path / ".config" / "assetsmith" / "private-content.toml"
    old.parent.mkdir(parents=True)
    old.write_text("terms = []\n")
    assert default_config(tmp_path) == old
    new = tmp_path / ".config" / "thurcast" / "private-content.toml"
    new.parent.mkdir(parents=True)
    new.write_text("terms = []\n")
    assert default_config(tmp_path) == new
