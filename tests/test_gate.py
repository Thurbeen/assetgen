import json
import re
import subprocess
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
WORKFLOWS = sorted((ROOT / ".github" / "workflows").glob("*.yml"))
AGGREGATE_JOB = "all-checks"
PINNED_ACTION = re.compile(r"^\S+@[0-9a-f]{40} # v\d+(\.\d+){0,2}$")


def justfile() -> dict:
    dump = subprocess.run(
        ["just", "--justfile", str(ROOT / "justfile"), "--dump", "--dump-format", "json"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(dump)


def gate_recipes() -> set[str]:
    return {dependency["recipe"] for dependency in justfile()["recipes"]["gate"]["dependencies"]}


def workflow(name: str) -> dict:
    return yaml.safe_load((ROOT / ".github" / "workflows" / name).read_text())


def recipes_run_by(job: dict) -> set[str]:
    commands = [step.get("run", "") for step in job.get("steps", [])]
    return {match for command in commands for match in re.findall(r"^just ([a-z-]+)", command, re.MULTILINE)}


def recipes_run_by_workflows() -> set[str]:
    jobs = [job for path in WORKFLOWS for job in workflow(path.name)["jobs"].values()]
    return {recipe for job in jobs for recipe in recipes_run_by(job)}


def test_every_gate_recipe_runs_in_a_workflow():
    assert gate_recipes() - recipes_run_by_workflows() == set()


def test_every_ci_job_runs_a_gate_recipe():
    jobs = workflow("ci.yml")["jobs"]
    without_gate_recipe = [
        name for name, job in jobs.items() if name != AGGREGATE_JOB and not recipes_run_by(job) & gate_recipes()
    ]
    assert without_gate_recipe == []


def test_the_aggregate_check_needs_every_ci_job():
    jobs = workflow("ci.yml")["jobs"]
    assert set(jobs[AGGREGATE_JOB]["needs"]) == set(jobs) - {AGGREGATE_JOB}


def test_the_aggregate_check_runs_when_a_job_failed():
    assert workflow("ci.yml")["jobs"][AGGREGATE_JOB]["if"] == "always()"


def test_the_aggregate_check_fails_on_a_failed_or_cancelled_job():
    steps = workflow("ci.yml")["jobs"][AGGREGATE_JOB]["steps"]
    assert steps == [
        {
            "name": "Fail unless every job passed or was skipped",
            "env": {"FAILED": "${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') }}"},
            "run": 'test "$FAILED" = false',
        }
    ]


def test_no_gate_job_or_step_is_allowed_to_fail_or_be_skipped():
    jobs = {
        f"{path.name}:{name}": job
        for path in WORKFLOWS
        for name, job in workflow(path.name)["jobs"].items()
        if name != AGGREGATE_JOB
    }
    lenient = [name for name, job in jobs.items() if "if" in job or "continue-on-error" in job]
    lenient += [
        name
        for name, job in jobs.items()
        for step in job["steps"]
        if "run" in step and ("if" in step or "continue-on-error" in step)
    ]
    assert lenient == []


def typescript_parts() -> dict[str, list[str]]:
    parts: dict[str, list[str]] = {}
    for job in workflow("ci.yml")["jobs"]["typescript"]["strategy"]["matrix"]["include"]:
        parts.setdefault(job["package"], []).append(job["part"])
    return parts


def test_the_typescript_matrix_is_the_gate_package_list():
    assert list(typescript_parts()) == justfile()["assignments"]["typescript_packages"]["value"].split()


def test_the_parts_of_a_package_are_all_of_its_tests_once():
    for package, parts in typescript_parts().items():
        assert parts == [f"{number}/{len(parts)}" for number in range(1, len(parts) + 1)], package


def test_each_typescript_job_runs_its_own_part():
    job = workflow("ci.yml")["jobs"]["typescript"]
    assert job["steps"][-1] == {
        "run": 'just typescript "$PACKAGE"',
        "env": {"PACKAGE": "${{ matrix.package }}", "TEST_PART": "${{ matrix.part }}"},
    }
    for package in typescript_parts():
        script = json.loads((ROOT / package / "package.json").read_text())["scripts"]["test"]
        assert "node --test --test-shard=${TEST_PART:-1/1} " in script, package


def test_the_pre_push_hook_runs_the_gate():
    hooks = [
        hook
        for repo in yaml.safe_load((ROOT / ".pre-commit-config.yaml").read_text())["repos"]
        for hook in repo["hooks"]
    ]
    pre_push = [hook["entry"] for hook in hooks if "pre-push" in hook.get("stages", [])]
    assert len(pre_push) == 1
    assert pre_push[0].endswith("just gate")


def test_the_agent_guide_documents_the_gate_as_one_command():
    gate_section = (ROOT / "AGENTS.md").read_text().split("## Gate")[1].split("\n## ")[0]
    commands = re.findall(r"```sh\n(.*?)```", gate_section, re.DOTALL)
    assert commands[0].strip() == "just gate"


def test_every_action_is_pinned_to_a_commit_with_its_version():
    references = [
        f"{path.name}: {line.split('uses:', 1)[1].strip()}"
        for path in WORKFLOWS
        for line in path.read_text().splitlines()
        if line.lstrip("- ").startswith("uses:")
    ]
    assert references
    assert [reference for reference in references if not PINNED_ACTION.match(reference.split(": ", 1)[1])] == []
