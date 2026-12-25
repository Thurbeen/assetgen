import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { pipelineOf, savePipeline } from "../../core/src/pipeline.ts";
import type { PathsReport } from "../../core/src/paths.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import type { Status } from "../src/status.ts";
import { answer, emptyProject, fileOf, lines, type Side } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

type Gate = {
  id: string;
  waiting: { asset: string; batch: string; round: string; stage: string; pictures: { file: string }[] }[];
};

const drawn = { params: { files: ["a.png"] } };

describe("a decision in a batch whose step a later batch does again", () => {
  test("status, gate list and board show name it, as the Review queue counts it", () => {
    const at = emptyProject();
    const queue = (name: string, round: string, file: string) => {
      const weave = stage("weave", { gate: "owner", params: { files: [file] } });
      const spec = batch(at.world, name, ["lamp"], [weave], { round });
      answer(at, "batch", "add", fileOf(`${name}.json`, spec));
    };
    queue("old", "r1", "a.png");
    answer(at, "batch", "run");
    queue("new", "r2", "b.png");
    const waits = [["lamp", "old", "r1"]];
    assert.deepEqual(
      answer<Status>(at, "status").waiting.map(({ asset, batch: name, round }) => [asset, name, round]),
      waits,
    );
    const weave = answer<Gate[]>(at, "gate", "list").find(({ id }) => id === "weave");
    assert.deepEqual(
      weave?.waiting.map(({ asset, batch: name, round }) => [asset, name, round]),
      waits,
    );
    const { paths, answers } = answer<PathsReport>(at, "board", "show");
    assert.equal(answers.waitingForYou, 1);
    assert.equal(paths[0]?.batches.find(({ name }) => name === "old")?.standing, "waiting for you");
    assert.deepEqual(answers.next, { batch: "old", standing: "waiting for you" });
    assert.match(
      lines(at, "board", "show"),
      /^ {4}Weave for lamp {2}waiting for you, .*1 taken over by a later batch$/m,
    );
  });

  test("two batches that share one finished job ask for one decision", () => {
    const at = emptyProject();
    for (const name of ["first", "same-again"]) {
      const spec = batch(at.world, name, ["lamp"], [stage("weave", { gate: "owner", ...drawn })]);
      answer(at, "batch", "add", fileOf(`${name}.json`, spec));
    }
    answer(at, "batch", "run");
    assert.deepEqual(
      answer<Status>(at, "status").waiting.map(({ asset, batch: name }) => [asset, name]),
      [["lamp", "same-again"]],
    );
  });
});

describe("batches of steps the pipeline does not name", () => {
  let at: Side;
  const queue = (name: string, assets: string[], stages: ReturnType<typeof stage>[]) =>
    answer(at, "batch", "add", fileOf(`${name}.json`, batch(at.world, name, assets, stages)));

  before(() => {
    at = emptyProject();
    queue("weave-1", ["rug"], [stage("weave", { gate: "owner", ...drawn })]);
    queue("concepts", ["lamp"], [stage("concept", { gate: "owner", ...drawn })]);
    answer(at, "batch", "run");
    queue("knit-1", ["scarf"], [stage("knit"), stage("knot", { needs: ["knit"] })]);
  });

  test("gate list has the step that waits for the person, with its picture, and agrees with status", () => {
    const gates = answer<Gate[]>(at, "gate", "list");
    const weave = gates.find(({ id }) => id === "weave");
    assert.deepEqual(
      weave?.waiting.map(({ asset, stage: step, pictures }) => [asset, step, pictures.length]),
      [["rug", "weave", 1]],
    );
    const listed = gates.flatMap(({ waiting }) => waiting.map(({ asset, stage: step }) => `${asset} ${step}`));
    const inStatus = answer<Status>(at, "status").waiting.map(({ asset, stage: step }) => `${asset} ${step}`);
    assert.deepEqual(listed.sort(), inStatus.sort());
    assert.match(lines(at, "gate", "list"), /^gate-2: lamp$/m);
    assert.match(lines(at, "gate", "list"), /^weave: rug$/m);
  });

  test("a gate that an agent decides is listed as the agent's", () => {
    const { pipeline } = pipelineOf(at.world.store);
    const stages = pipeline.stages.map((each) =>
      each.id === "gate-2" ? { ...each, decides: "agent" as const } : each,
    );
    savePipeline(at.world.store, { ...pipeline, stages });
    assert.match(lines(at, "gate", "list"), /^gate-2, an agent decides: lamp$/m);
    savePipeline(at.world.store, pipeline);
  });

  test("board show prints a block per path with its steps, counts and batches", () => {
    const shown = lines(at, "board", "show");
    assert.match(shown, /^knit, knot\n {2}no approval asked\n/m);
    assert.match(shown, /^ {4}knit {2}1 queued, local$/m);
    assert.match(shown, /^ {4}knot {2}1 blocked, local$/m);
    assert.match(shown, /^ {4}Knit, Knot for scarf {2}ready to start, 0 of 2 jobs done$/m);
    assert.match(shown, /^ {4}weave {2}1 waiting for you, local$/m);
    assert.match(shown, /^Batch A: concept and views$/m);
    assert.match(shown, /^ {2}next in the pipeline: views$/m);
  });

  test("status says that a batch asks for no approval, and says nothing on one that does", () => {
    const shown = lines(at, "status");
    assert.match(shown, /Knit, Knot for scarf .*no approval asked/);
    assert.doesNotMatch(shown, /Weave for rug .*no approval asked/);
    const { batches } = answer<Status>(at, "status");
    assert.equal(batches.find(({ name }) => name === "knit-1")?.approval, "none asked");
    assert.equal(batches.find(({ name }) => name === "weave-1")?.approval, undefined);
  });

  test("the route serves the report that board show prints, and waits for the Review queue's number", async () => {
    const dashboard = await startDashboard(["--config", at.config]);
    try {
      const get = async <Body>(path: string) =>
        (await (await fetch(`${dashboard.base}/p/demo/api/${path}`)).json()) as Body;
      const served = await get<PathsReport>("paths");
      assert.deepEqual(served, answer<PathsReport>(at, "board", "show"));
      assert.equal(served.answers.waitingForYou, (await get<{ total: number }>("inbox")).total);
      assert.equal(served.answers.waitingForYou, 2);
    } finally {
      dashboard.server.kill();
    }
  });
});
