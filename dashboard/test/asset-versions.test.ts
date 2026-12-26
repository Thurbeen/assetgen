import assert from "node:assert/strict";
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type Colour, encodeRgb, filled } from "../../core/src/image/pixels.ts";
import { batch, stage, tempDir } from "../../core/test/runner/support.ts";
import { answer, emptyProject, fileOf, lines, refusal, type Side, shownNow } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

type Facts = {
  step: string;
  label: string;
  state: string;
  kept: { version: number; round: string } | null;
  files: { name: string; file?: string }[];
  settings: Record<string, unknown>;
  model: { name: string | null; revision: string | null; licence: string | null };
  where: { place: string | null; gpu: string | null; cpu: boolean };
  seconds: number | null;
  cost: number | null;
  batch: { name: string; title: string } | null;
};
type Version = { version: number; title: string; comment: string | null; started_from: number | null };
type Steps = { asset: string; versions: Version[]; version: number | null; steps: Facts[] };
type Pair = {
  step: string;
  a: Facts | null;
  b: Facts | null;
  same_record: boolean;
  same_settings: boolean | null;
  changed: { settings: { field: string; text: string }[]; model: unknown; place: unknown };
};
type Compared = { a: Version; b: Version; steps: Pair[]; sheet: { sheet: string; cells: unknown[] } | null };

const DAY = "\\d{1,2} [A-Z][a-z]{2}";
const folder = tempDir("versions");
const drawing = (name: string, colour: Colour) => {
  const file = join(folder, `${name}.png`);
  writeFileSync(file, encodeRgb(filled(16, 16, colour)));
  return file;
};
const MODEL = "black-forest-labs/FLUX.2-klein-4B@e7b7dc27f91deacad38e78976d1f2b499d76a294";
const shape = { files: ["shape"], resolution: 1536 };

function drawnTwice(): Side {
  const at = emptyProject();
  const picture = {
    seed: 1,
    model_revision: MODEL,
    copies: { "front.png": drawing("first", [200, 10, 10]) },
  };
  const stages = [stage("picture", { params: picture }), stage("shape", { needs: ["picture"], params: shape })];
  answer(at, "batch", "add", fileOf("one.json", batch(at.world, "props-1", ["lantern"], stages)));
  answer(at, "batch", "run");
  answer(
    at,
    "review",
    "redo",
    "lantern",
    "r1",
    "picture",
    ...shownNow(at, "lantern", "picture"),
    "--comment",
    "the handle is too thick",
  );
  const copies = JSON.stringify({ "front.png": drawing("second", [10, 200, 10]) });
  const again = answer<{ batch: string }>(
    at,
    "batch",
    "rerun",
    "lantern",
    "picture",
    "--set",
    "seed=2",
    "--set",
    `copies=${copies}`,
  );
  answer(at, "batch", "run", again.batch);
  return at;
}

const manifestPath = (at: Side) => join(at.world.store, "lantern", "manifest.json");
const settingsOf = (pair: Pair | undefined) => pair?.changed.settings.map(({ field }) => field);

describe("what made an asset, version by version", () => {
  let at: Side;
  let server: Awaited<ReturnType<typeof startDashboard>>;
  before(async () => {
    at = drawnTwice();
    server = await startDashboard(["--config", at.config], { env: at.world.env });
  });
  after(() => server.server.kill());

  test("asset steps lists the versions by date and comment, and the newest one's steps with their facts", () => {
    const found = answer<Steps>(at, "asset", "steps", "lantern");
    assert.deepEqual(
      found.versions.map(({ version, comment, started_from }) => [version, comment, started_from]),
      [
        [1, null, null],
        [2, "the handle is too thick", 1],
      ],
    );
    assert.match(found.versions[1]?.title ?? "", new RegExp(`^Version 2 · ${DAY} · the handle is too thick$`));
    assert.equal(found.version, 2);
    const [picture] = found.steps;
    assert.deepEqual([found.steps.length, picture?.label, picture?.state], [1, "Picture", "checked"]);
    assert.equal(picture?.settings.seed, 2);
    assert.equal(picture?.model.licence, "Apache-2.0");
    assert.deepEqual([picture?.where.place, picture?.where.cpu, picture?.cost], ["this-computer", true, 0]);
    assert.match(picture?.batch?.title ?? "", /^Picture for lantern/);
    assert.ok(existsSync(picture?.files.find(({ name }) => name === "front.png")?.file ?? ""));
  });

  test("asset steps --text gives the three lines of each step and no round or batch name", () => {
    const said = lines(at, "asset", "steps", "lantern", "--version", "1");
    assert.match(said, new RegExp(`^lantern · Version 1 · ${DAY}$`, "m"));
    assert.match(
      said,
      /^Picture {2}redo\n {2}FLUX\.2 klein 4B · e7b7dc2\n {2}This computer · CPU\n {2}[\d.]+ s · nothing billed$/m,
    );
    assert.match(said, /^Shape {2}checked\n {2}model not recorded · revision not recorded$/m);
    assert.doesNotMatch(said, /\br1\b|props-1/);
  });

  test("asset compare names a changed setting old to new and a step only one version has, and draws one sheet", () => {
    const found = answer<Compared>(at, "asset", "compare", "lantern");
    assert.deepEqual([found.a.version, found.b.version], [1, 2]);
    const [picture, only] = found.steps;
    assert.deepEqual(settingsOf(picture), ["copies.front.png", "seed"]);
    assert.deepEqual(picture?.changed.settings[1], {
      field: "seed",
      what: "value",
      old: 1,
      new: 2,
      text: "seed 1 → 2",
    });
    assert.deepEqual([only?.step, only?.b, only?.same_settings], ["shape", null, null]);
    assert.equal(found.sheet?.cells.length, 2);
    assert.ok(existsSync(found.sheet?.sheet ?? ""));
    const said = lines(at, "asset", "compare", "lantern", "1", "2");
    assert.match(said, /seed 1 → 2/);
    assert.match(said, /^Shape\n {2}only in Version 1$/m);
    assert.match(said, /^sheet {2}\/.*\.png$/m);
  });

  test("the page reads the same answers", async () => {
    const read = async (path: string) => (await fetch(`${server.base}/p/demo${path}`)).json();
    const { steps, ...rest } = answer<Steps>(at, "asset", "steps", "lantern", "--version", "1");
    const served = (await read("/api/asset-steps?asset=lantern&version=1")) as Steps;
    assert.deepEqual({ ...served, steps: served.steps.length }, { ...rest, steps: steps.length });
    const { sheet: _sheet, ...compared } = answer<Compared>(at, "asset", "compare", "lantern", "1", "2");
    const pair = (await read("/api/asset-compare?asset=lantern&a=1&b=2")) as Compared;
    assert.deepEqual(
      pair.steps.map(({ step, changed }) => ({ step, changed })),
      compared.steps.map(({ step, changed }) => ({ step, changed })),
    );
    assert.equal((await fetch(`${server.base}/p/demo/api/asset-steps?asset=anvil`)).status, 404);
    assert.equal((await fetch(`${server.base}/p/demo/api/asset-steps?asset=lantern&version=x`)).status, 400);
    assert.equal((await fetch(`${server.base}/p/demo/api/asset-steps?asset=..%2Flantern`)).status, 404);
  });

  test("an unknown asset, an unknown version and a half comparison are refused with what to do", () => {
    assert.match(refusal(at, "asset", "steps", "anvil").error, /no asset anvil.*run list/);
    assert.match(refusal(at, "asset", "steps", "lantern", "--version", "7").error, /no Version 7.*1, 2/);
    assert.equal(refusal(at, "asset", "compare", "lantern", "1").code, 2);
  });

  test("an older manifest lists its version and says not recorded, and reading writes nothing", () => {
    const manifest = JSON.parse(readFileSync(manifestPath(at), "utf8"));
    for (const round of Object.values(manifest.rounds) as {
      version?: number;
      stages: Record<string, { run?: object }>;
    }[]) {
      delete round.version;
      for (const record of Object.values(round.stages)) delete record.run;
    }
    const older = JSON.stringify(manifest);
    writeFileSync(manifestPath(at), older);
    const files = readdirSync(at.world.store, { recursive: true }).length;
    const said = lines(at, "asset", "steps", "lantern", "--version", "1");
    assert.match(said, /^ {2}place not recorded · GPU not recorded$/m);
    assert.match(said, /^ {2}time not recorded · cost not recorded$/m);
    assert.match(said, /cost not recorded for 2 of 2 steps/);
    assert.equal(answer<Steps>(at, "asset", "steps", "lantern").versions.length, 2);
    lines(at, "asset", "compare", "lantern");
    assert.equal(readFileSync(manifestPath(at), "utf8"), older);
    assert.equal(readdirSync(at.world.store, { recursive: true }).length, files);
    cpSync(join(at.world.store, "lantern"), join(at.world.store, "teapot"), { recursive: true });
    writeFileSync(join(at.world.store, "teapot", "manifest.json"), JSON.stringify({ ...manifest, id: "teapot" }));
    assert.equal(answer<Steps>(at, "asset", "steps", "teapot").versions.length, 2, "an asset no batch names");
  });
});

describe("versions that keep steps, and steps nothing was recorded for", () => {
  test("a rerun of the last step keeps the earlier one, and compare says kept and same settings", () => {
    const at = emptyProject();
    const stages = (steps: number) => [
      stage("picture", { params: { files: ["picture"], seed: 1 } }),
      stage("shape", { needs: ["picture"], params: { ...shape, steps } }),
    ];
    answer(at, "batch", "add", fileOf("one.json", batch(at.world, "props-1", ["lantern"], stages(1))));
    answer(at, "batch", "run");
    answer(at, "batch", "rerun", "lantern", "shape", "--set", "steps=2");
    answer(at, "batch", "run");
    const { steps } = answer<Steps>(at, "asset", "steps", "lantern");
    assert.deepEqual(
      steps.map(({ step, kept }) => [step, kept]),
      [
        ["picture", { version: 1, round: "r1" }],
        ["shape", null],
      ],
    );
    assert.match(lines(at, "asset", "steps", "lantern"), /^Picture {2}checked, kept from Version 1$/m);
    const found = answer<Compared>(at, "asset", "compare", "lantern");
    assert.deepEqual(
      found.steps.map(({ same_record, same_settings }) => [same_record, same_settings]),
      [
        [true, true],
        [false, false],
      ],
    );
    assert.equal(found.sheet, null);
    assert.match(lines(at, "asset", "compare", "lantern"), /^Picture\n {2}kept from Version 1$/m);

    answer(
      at,
      "batch",
      "add",
      fileOf(
        "two.json",
        batch(
          at.world,
          "props-2",
          ["lantern"],
          [
            stage("picture", { params: { files: ["redrawn"], seed: 2 } }),
            stage("shape", { needs: ["picture"], params: { ...shape, steps: 2 } }),
            stage("bake", { needs: ["shape"] }),
          ],
          { round: "r2" },
        ),
      ),
    );
    answer(at, "batch", "run", "props-2");
    const third = answer<Compared>(at, "asset", "compare", "lantern", "1", "3");
    assert.deepEqual(
      third.steps.map(({ step }) => step),
      ["picture", "shape", "bake"],
    );
  });

  test("a step made outside says that it cannot be repeated", () => {
    const at = emptyProject();
    const outside = { made: "outside" as const, licence: "CC0-1.0" };
    const added = batch(at.world, "model-1", ["teapot"], [stage("game", { origin: outside })]);
    answer(at, "batch", "add", fileOf("model.json", added));
    answer(at, "batch", "run");
    const said = lines(at, "asset", "steps", "teapot");
    assert.match(
      said,
      /^Model added {2}checked\n {2}made outside Thurcast: cannot be repeated\n {2}made with: not recorded · licence CC0-1\.0$/m,
    );
  });

  test("an asset that is queued and never ran has no version yet", () => {
    const at = emptyProject();
    answer(at, "batch", "add", fileOf("one.json", batch(at.world, "props-1", ["anvil"], [stage("picture")])));
    assert.deepEqual(answer<Steps>(at, "asset", "steps", "anvil").versions, []);
    assert.match(lines(at, "asset", "steps", "anvil"), /nothing has run/);
    assert.match(refusal(at, "asset", "compare", "anvil").error, /needs two versions/);
  });
});

test("a step has the name the project gives it, as in the list of runs", () => {
  const at = emptyProject();
  const config = JSON.parse(readFileSync(at.config, "utf8"));
  config.projects[0].steps = { labels: { shape: "Sculpted body" } };
  writeFileSync(at.config, JSON.stringify(config));
  answer(at, "batch", "add", fileOf("one.json", batch(at.world, "props-1", ["lantern"], [stage("shape")])));
  answer(at, "batch", "run");
  assert.deepEqual(
    answer<Steps>(at, "asset", "steps", "lantern").steps.map(({ label }) => label),
    ["Sculpted body"],
  );
});
