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
