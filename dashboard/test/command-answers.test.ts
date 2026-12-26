import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import {
  enabled,
  PRICE_PER_HOUR,
  RTX_4090,
  rentedBatch,
  startProvider,
  writeSettings,
} from "../../core/test/rental/support.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import {
  answer,
  emptyProject,
  fileOf,
  lines,
  projectWithRules,
  refusal,
  type Side,
  thurcast,
  shownNow,
} from "./command-support.ts";

const DESIGNS = ["design-1.png", "design-2.png"];
const LAUNCHER = join(import.meta.dirname, "..", "src", "launch.mjs");

function withPreviews(): Side {
  const at = projectWithRules();
  const lantern = { id: "lantern", kind: "hero", brief: { prompt: "One lantern", seed: 7 }, params: {} };
  const preview = stage("preview", { gate: "owner", params: { files: DESIGNS } });
  answer(at, "batch", "add", fileOf("previews.json", batch(at.world, "previews-lantern", [lantern], [preview])));
  return at;
}

type Shown = { asset: string; kind: string; rounds: unknown[]; current: unknown[]; runs: { batch: string }[] };

describe("an asset, a project and the settings are described in the lines for a person", () => {
  let at: Side;
  before(() => {
    at = withPreviews();
  });

  test("run show answers for an asset before and after its first run", () => {
    const queued = answer<Shown>(at, "run", "show", "lantern");
    assert.deepEqual([queued.asset, queued.kind, queued.rounds, queued.current], ["lantern", "hero", [], []]);
    assert.deepEqual(
      queued.runs.map(({ batch }) => batch),
      ["previews-lantern"],
    );
    assert.match(lines(at, "run", "show", "lantern"), /Preview for lantern\s+preview queued/);

    answer(at, "batch", "run");

    const said = lines(at, "run", "show", "lantern");
    assert.match(said, /^lantern {2}hero$/m);
    assert.match(said, /Preview for lantern\s+preview done, owner approval waiting for you/);
    assert.ok(said.includes(join(at.world.store, "lantern/preview/r1/design-1.png")), said);
    const unknown = refusal(at, "run", "show", "robot");
    assert.equal(unknown.code, 1);
    assert.match(unknown.error, /no asset robot.*thurcast run list/);
  });

  test("run show says what ran each step, and what an older record does not hold", () => {
    const facts = () => lines(at, "run", "show", "lantern").match(/^ {4}preview: .*$/m)?.[0] ?? "";
    assert.match(facts(), /model not recorded · this computer \(CPU\) · \d+\.\d s · \$0\.0000$/);

    const path = join(at.world.store, "lantern", "manifest.json");
    const recorded = readFileSync(path, "utf8");
    const manifest = JSON.parse(recorded);
    delete manifest.rounds.r1.stages.preview.run;
    writeFileSync(path, JSON.stringify(manifest));
    assert.match(facts(), /model not recorded · place not recorded · time not recorded · cost not recorded$/);
    assert.equal(thurcast(at, "store", "verify").code, 0);
    writeFileSync(path, recorded);
  });

  test("run list says where each run stands", () => {
    const said = lines(at, "run", "list");
    assert.match(said, /^lantern {2}hero$/m);
    assert.match(said, /Preview for lantern\s+preview done, owner approval waiting for you/);
  });

  test("project show gives the kinds, the assets by state and what waits", () => {
    const said = lines(at, "project", "show");
    assert.match(said, /project\s+demo: Demo, profile generic/);
    assert.match(said, /kinds\s+hero, crate/);
    assert.match(said, /assets\s+1 waiting for you/);
    assert.match(said, /rentals\s+off/);
  });

  test("settings get gives rentals, the ceiling, the agent cap and each project's folders", () => {
    writeSettings(at.world, { enabled: true, ceiling: 5 });
    const said = lines(at, "settings", "get");
    assert.match(said, /rentals\s+on, ceiling \$5\.00, agent cap \$0\.00 per machine/);
    assert.match(said, /key\s+unavailable/);
    assert.ok(said.includes(`store ${at.world.store}, no bulk folder`), said);
    assert.ok(said.includes(at.config), said);
  });
});

describe("a pick takes a design by number or file name and says why nothing is queued", () => {
  test("gate pick and estimate pick read design-2.png as 2, and refuse anything else in the same words", () => {
    const at = withPreviews();
    answer(at, "batch", "run");
    for (const noun of ["gate", "estimate"]) {
      const wrong = refusal(at, noun, "pick", "lantern", "r1", "blue");
      assert.equal(wrong.code, 2);
      assert.match(wrong.error, /blue is not a design: type its number, such as 2/);
    }
    assert.deepEqual(
      answer(at, "estimate", "pick", "lantern", "r1", "design-2.png"),
      answer(at, "estimate", "pick", "lantern", "r1", "2"),
    );
    const picked = answer<{ batch: null; waiting: string }>(
      at,
      "gate",
      "pick",
      "lantern",
      "r1",
      "design-2.png",
      ...shownNow(at, "lantern", "preview", "previews"),
    );
    assert.equal(picked.batch, null);
    assert.match(
      picked.waiting,
      /project demo names no batch A template: set its batch_a in the dashboard config.*thurcast settings get/,
    );
  });
});

describe("errors name the fix", () => {
  test("asset propose reads a bare list and the body of the route, and shows the shape it wants", () => {
    const at = emptyProject();
    const row = (name: string) => ({ name, kind: "prop", prompt: `A clay ${name}`, entries: [] });
    const added = (rows: unknown) =>
      answer<{ added: { name: string }[] }>(at, "asset", "propose", fileOf("rows.json", rows)).added;
    assert.deepEqual(
      [...added([row("crate")]), ...added({ rows: [row("robot")] })].map(({ name }) => name),
      ["crate", "robot"],
    );
    const wrong = refusal(at, "asset", "propose", fileOf("rows.json", row("crate")));
    assert.equal(wrong.code, 2);
    assert.match(wrong.error, /\[\{"name":/);
  });

  test("asset propose with no ready idea says so and what makes one ready", () => {
    const at = emptyProject();
    assert.match(lines(at, "asset", "propose"), /no idea yet: thurcast \S+ add/);
    answer(at, "idea", "add", "--title", "Robot", "--note", "A robot");
    assert.match(lines(at, "asset", "propose"), /no idea is ready: 1 draft waits.*a person marks/i);
  });

  test("with no config, a command says how to create the first project", () => {
    const { world } = emptyProject();
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [LAUNCHER, ...args], { env: world.env, encoding: "utf8" });
    const none = run("project", "list");
    assert.equal(none.status, 2);
    assert.match(none.stderr, /no project yet.*thurcast project create ID --name NAME --profile PROFILE --store PATH/);
    const missing = run("project", "list", "--config", "/nonexistent/dashboard.json");
    assert.match(missing.stderr, /cannot be read.*\/nonexistent\/dashboard\.json.*thurcast project create ID/);
  });

  test("work over the agent cap is queued, and its warning says what lets it start", async (t) => {
    const at = emptyProject();
    writeSettings(at.world, enabled(await startProvider(t), { prices: { [RTX_4090]: PRICE_PER_HOUR }, agentCap: 0 }));
    const file = fileOf("shapes.json", rentedBatch("shapes", ["crate"]));
    const other = fileOf("others.json", rentedBatch("others", ["crate"]));
    const warningOf = (...words: string[]) => answer<{ warning?: string }>(at, ...words).warning;
    const toGoOn = /no cost history yet.*; a person can start it on the page$/;
    assert.match(warningOf("batch", "add", file) ?? "", toGoOn);
    assert.equal(warningOf("batch", "add", other, "--hold"), undefined, "a batch on hold starts nothing");
    assert.match(warningOf("batch", "resume", "others") ?? "", toGoOn);
  });

  test("a store that is gone is refused by name, whichever command reads it", () => {
    const at = emptyProject();
    rmSync(at.world.store, { recursive: true });
    for (const words of [
      ["run", "list"],
      ["run", "show", "lantern"],
    ]) {
      const { code, error } = refusal(at, ...words);
      assert.deepEqual([code, /the store .* cannot be found/.test(error)], [1, true], error);
    }
  });

  test("run list says why a batch is stopped", () => {
    const at = withPreviews();
    answer(at, "batch", "stop", "previews-lantern", "--reason", "the lamp changes");
    assert.match(lines(at, "run", "list"), /Preview for lantern.*stopped: the lamp changes/);
  });

  test("a run whose image worker is not started names the worker and the page that starts it", () => {
    const at = emptyProject();
    const klein = {
      transport: { kind: "http" as const, url: "http://127.0.0.1:9", poll_ms: 5 },
      tool: { name: "klein", version: "1.0.0" },
      image: null,
      variants: { default: { min_vram_mib: 0 } },
    };
    const props = batch(at.world, "props", ["crate", "robot"], [stage("concept", { worker: "klein" })], {
      workers: { klein },
    });
    answer(at, "batch", "add", fileOf("props.json", props));
    const said = thurcast(at, "batch", "run", "--text");
    assert.equal(said.code, 1);
    const fixes = said.stdout.split("\n").filter((line) => line.startsWith("fix"));
    assert.equal(fixes.length, 1, said.stdout);
    assert.match(fixes[0] ?? "", /start the worker klein at http:\/\/127\.0\.0\.1:9.*docs\/image-worker\.md/);
    const { fixes: found } = JSON.parse(thurcast(at, "batch", "run", "--json").stdout) as { fixes: string[] };
    assert.equal(found.length, 1);
  });
});
