import assert from "node:assert/strict";
import { test } from "node:test";
import { failedStepNext } from "../web/failed-next.ts";

const made = { kind: "stage" as const, stage: "shape", state: "done" };
const check = { kind: "gate" as const, stage: "shape", state: "failed" };

test("a check that did not pass names the rerun with other settings, not the next run", () => {
  const said = failedStepNext("lamp", { name: "lamps-1" }, check, [made, check]);
  assert.match(said, /A new run does not repeat a check that did not pass/);
  assert.match(said, /<code class="mono">thurcast batch rerun lamp shape --set KEY=VALUE<\/code>/);
  assert.doesNotMatch(said, /batch run/);
});

test("a step that did not fail gets no next step", () => {
  assert.equal(failedStepNext("lamp", { name: "lamps-1" }, made, [made]), "");
});

test("a failed job in a stopped batch does not promise a retry", () => {
  const failed = { kind: "stage" as const, stage: "shape", state: "failed" };
  const said = failedStepNext("lamp", { name: "lamps-1", standing: "stopped" }, failed, [failed]);
  assert.match(
    said,
    /Its batch lamps-1 is stopped: no run tries it again until that changes\. The batch says how, at the top of Activity\./,
  );
  assert.doesNotMatch(said, /batch run/);
});

const torn = { kind: "stage" as const, stage: "shape", state: "failed" };

test("a run that rents says so with its cost, and names the dry run that shows it first", () => {
  const said = failedStepNext(
    "lamp",
    { name: "lamps-1", standing: "failed", rents: { cost: 0.354, steps: ["shape"] } },
    torn,
    [torn],
  );
  assert.match(said, /The next run of lamps-1 tries it again\. In the chat: .*thurcast batch run lamps-1<\/code>/);
  assert.match(said, /It rents a machine for shape and costs money, about \$0\.35\./);
  assert.match(said, /thurcast batch run lamps-1 --dry-run<\/code>/);
});

test("a cost that is not known is not invented", () => {
  const said = failedStepNext("lamp", { name: "lamps-1", rents: { cost: null, steps: ["shape"] } }, torn, [torn]);
  assert.match(said, /It rents a machine for shape and costs money; cost: see the dry run\./);
  assert.doesNotMatch(said, /\$/);
});

test("a rerun of a check on a rented machine says that it rents", () => {
  const said = failedStepNext("lamp", { name: "lamps-1", rents: { cost: null, steps: ["shape"] } }, check, [
    made,
    check,
  ]);
  assert.match(said, /batch rerun lamp shape.*It rents a machine for shape and costs money when the new batch runs\./);
});

test("a batch that was replaced is not offered at all", () => {
  for (const step of [torn, check]) {
    const failed = {
      name: "lamps-1",
      standing: "failed",
      rents: { cost: 1, steps: ["shape"] },
      replaced_by: "lamps-2",
    };
    const said = failedStepNext("lamp", failed, step, [made, step]);
    assert.match(said, /Batch lamps-2 replaced it, so the old one is not offered again\./);
    assert.doesNotMatch(said, /<code|rents/);
  }
});

test("a step that ran here says why its next run rents", () => {
  const rents = { cost: 0.3, steps: ["shape"] };
  const next = (ran: string, steps = rents.steps) =>
    failedStepNext("lamp", { name: "lamps-1", rents: { ...rents, steps } }, { ...torn, ran }, [torn]);
  assert.match(next("local"), /shape last ran on this machine; its batch now asks for a rented one\./);
  assert.doesNotMatch(next("rented"), /last ran/);
  assert.match(next("local", ["bake"]), /rents a machine for bake and/);
  assert.doesNotMatch(next("local", ["bake"]), /last ran/);
});

test("a batch whose work has newer results names their batches, with no command and no cost", () => {
  const failed = { name: "lamps-1", standing: "failed", rents: { cost: 0.3, steps: ["shape"] } };
  for (const step of [torn, check]) {
    const saidOf = (redone_by: string[]) => failedStepNext("lamp", { ...failed, redone_by }, step, [made, step]);
    const said = saidOf(["lamps-2"]);
    assert.match(
      said,
      /All that lamps-1 has left has a newer result, in batch lamps-2: there is nothing to run again\./,
    );
    assert.doesNotMatch(said, /<code|rents|\$/);
    assert.match(saidOf(["a", "b", "c", "d", "e"]), /in batches a, b, c and 2 more:/);
  }
});
