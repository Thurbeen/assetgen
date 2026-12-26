import assert from "node:assert/strict";
import { shownIn } from "./command-support.ts";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { before, describe, test } from "node:test";
import { type Colour, encodeRgb, filled } from "../../core/src/image/pixels.ts";
import { addToQueue } from "../../core/src/runner/queue.ts";
import type { Batch } from "../../core/src/runner/schema.ts";
import { batch, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { COMMANDS } from "../src/cli.ts";
import { decodePng } from "../src/thumbnail.ts";

const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");
const SHARE_OF_A_CELL = 0.9 * 480 * 480;

const world = makeWorld({ initialised: false });
const folder = tempDir("sheet");
const config = join(folder, "dashboard.json");

type Cell = {
  asset: string;
  round: string;
  design?: number;
  stage?: string;
  view?: string;
  file: string;
  unreadable?: boolean;
};
type Sheet = { sheet: string; width: number; height: number; cells: Cell[]; left_out: string[] };

const COLOURS: Record<string, Colour> = {
  "lantern-r1-1": [200, 10, 10],
  "lantern-r1-2": [10, 200, 10],
  "lantern-r1-3": [10, 10, 200],
  "lantern-r2-1": [200, 200, 10],
  "lantern-r2-2": [10, 200, 200],
  "crate-r1-1": [200, 10, 200],
  "crate-r1-2": [120, 60, 10],
  "lantern-front": [60, 120, 10],
  "lantern-back": [10, 60, 120],
  "lantern-render": [120, 10, 60],
};

function picture(name: string): string {
  const file = join(folder, `${name}.png`);
  if (!existsSync(file)) writeFileSync(file, encodeRgb(filled(64, 64, COLOURS[name] as Colour)));
  return file;
}

type Done = { code: number; stdout: string; stderr: string };

const run = (...args: string[]): Promise<Done> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args, "--config", config],
      { env: world.env, timeout: 300_000, maxBuffer: 1 << 26 },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
    );
  });

async function json<Answer>(...args: string[]): Promise<Answer> {
  const done = await run(...args, "--json");
  assert.equal(done.code, 0, `${args.join(" ")}: exit ${done.code}\n${done.stdout}\n${done.stderr}`);
  return JSON.parse(done.stdout) as Answer;
}

async function refused(...args: string[]): Promise<string> {
  const done = await run(...args, "--json");
  assert.equal(done.code, 1, `${args.join(" ")}: exit ${done.code}\n${done.stdout}\n${done.stderr}`);
  return (JSON.parse(done.stderr) as { error: string }).error;
}

const queue = (spec: Batch) => addToQueue(world.store, spec);

const designs = (asset: string, round: string, count: number) => ({
  id: asset,
  kind: "prop",
  params: {
    preview: {
      files: [],
      copies: Object.fromEntries(
        Array.from({ length: count }, (_, at) => [`design-${at + 1}.png`, picture(`${asset}-${round}-${at + 1}`)]),
      ),
    },
  },
});

const previews = (name: string, round: string, assets: Batch["assets"]) =>
  batch(world, name, assets, [stage("preview", { gate: "owner" })], { round });

function shownColours(sheet: Sheet): string[] {
  const image = decodePng(readFileSync(sheet.sheet));
  assert.ok(image, "the sheet is a PNG");
  assert.deepEqual([image.width, image.height], [sheet.width, sheet.height]);
  const counts = new Map<string, number>();
  for (let at = 0; at < image.pixels.length; at += image.channels) {
    const colour = image.pixels.subarray(at, at + 3).join();
    counts.set(colour, (counts.get(colour) ?? 0) + 1);
  }
  return Object.keys(COLOURS)
    .filter((name) => (counts.get((COLOURS[name] as Colour).join()) ?? 0) > SHARE_OF_A_CELL)
    .sort();
}

function checkFiles(sheet: Sheet) {
  assert.ok(isAbsolute(sheet.sheet));
  assert.ok(!relative(join(world.env.HOME as string, ".cache", "thurcast"), sheet.sheet).startsWith(".."));
  assert.ok(sheet.width <= 2048, `${sheet.width} px wide`);
  for (const { file } of sheet.cells) assert.ok(isAbsolute(file) && existsSync(file), file);
}

const MANY = Array.from({ length: 16 }, (_, at) => `many-${at + 1}`);

const named = ({ cells }: Sheet) => cells.map(({ asset, round, design }) => `${asset}-${round}-${design}`);

describe("thurcast sheet makes one picture a chat can show", { concurrency: 4 }, () => {
  before(async () => {
    await json("project", "create", "demo", "--name", "Demo", "--profile", "generic", "--store", world.store);
    queue(previews("previews-one", "r1", [designs("lantern", "r1", 3), designs("crate", "r1", 2)]));
    queue(previews("previews-two", "r2", [designs("lantern", "r2", 2)]));
    queue(
      batch(
        world,
        "make-lantern",
        ["lantern"],
        [
          stage("concept", { params: { files: ["notes"], copies: { "concept.png": picture("lantern-front") } } }),
          stage("views", {
            needs: ["concept"],
            params: { files: [], copies: { "concept_back.png": picture("lantern-back") } },
          }),
          stage("game", {
            needs: ["views"],
            params: {
              files: [],
              copies: {
                "preview_front.png": picture("lantern-render"),
                "turntable_000.png": picture("lantern-render"),
              },
            },
          }),
        ],
      ),
    );
    queue(
      batch(
        world,
        "previews-broken",
        ["bucket"],
        [stage("preview", { gate: "owner", params: { files: ["design-1.png"] } })],
      ),
    );
    queue(
      batch(
        world,
        "make-kettle",
        ["kettle"],
        [stage("concept", { params: { files: [], copies: { "concept.png": picture("lantern-front") } } })],
      ),
    );
    queue(
      previews(
        "previews-many",
        "r1",
        MANY.map((id) => ({
          id,
          kind: "prop",
          params: { preview: { files: [], copies: { "design-1.png": picture("crate-r1-1") } } },
        })),
      ),
    );
    await json("batch", "run", "--all");
    const seen = shownIn(await json("sheet", "asset", "kettle"), "concept");
    await json("review", "redo", "kettle", "r1", "concept", ...seen, "--comment", "rounder");
    queue(batch(world, "make-barrow", ["barrow"], [stage("concept")]));
    queue(previews("previews-stopped", "r1", [{ id: "ladder", kind: "prop", params: {} }]));
    await json("batch", "stop", "previews-stopped", "--reason", "later");
    rmSync(join(world.store, "many-1", "preview", "r1", "design-1.png"));
    queue(previews("previews-robot", "r1", [{ id: "robot", kind: "prop", params: {} }]));
  });

  test("previews shows a cell per design of each asset's newest round", async () => {
    const sheet = await json<Sheet>("sheet", "previews", "bucket", "crate", "lantern");
    checkFiles(sheet);
    const drawn = ["crate-r1-1", "crate-r1-2", "lantern-r2-1", "lantern-r2-2"];
    assert.deepEqual(named(sheet).sort(), ["bucket-r1-1", ...drawn]);
    assert.deepEqual(shownColours(sheet), drawn);
    const second = await json<Sheet>("sheet", "previews", "--round", "r2");
    assert.deepEqual(named(second), ["lantern-r2-1", "lantern-r2-2"]);
    assert.ok(second.left_out.includes("robot") && second.left_out.includes("crate"));
  });

  test("previews takes several assets and a round", async () => {
    const one = await json<Sheet>("sheet", "previews", "lantern", "--round", "r1");
    assert.deepEqual(named(one), ["lantern-r1-1", "lantern-r1-2", "lantern-r1-3"]);
    assert.deepEqual(shownColours(one), named(one));
    assert.deepEqual(named(await json<Sheet>("sheet", "previews", "crate", "lantern")), [
      "crate-r1-1",
      "crate-r1-2",
      "lantern-r2-1",
      "lantern-r2-2",
    ]);
  });

  test("compare puts two rounds of one asset side by side", async () => {
    const sheet = await json<Sheet>("sheet", "compare", "lantern", "r1", "r2");
    checkFiles(sheet);
    assert.deepEqual(named(sheet), ["lantern-r1-1", "lantern-r2-1", "lantern-r1-2", "lantern-r2-2", "lantern-r1-3"]);
    assert.deepEqual(shownColours(sheet), named(sheet).sort());
  });

  test("asset shows the newest pictures of each stage by view", async () => {
    const sheet = await json<Sheet>("sheet", "asset", "lantern");
    checkFiles(sheet);
    assert.deepEqual(
      sheet.cells.map(({ stage, view, round }) => [stage, view, round]),
      [
        ["concept", "front", "r1-2"],
        ["views", "back", "r1-2"],
        ["game", "preview_front", "r1-2"],
      ],
    );
    assert.deepEqual(shownColours(sheet), ["lantern-back", "lantern-front", "lantern-render"]);
  });

  test("asset keeps showing a picture whose redo is not drawn yet", async () => {
    const sheet = await json<Sheet>("sheet", "asset", "kettle");
    assert.deepEqual(
      sheet.cells.map(({ stage, view, round }) => [stage, view, round]),
      [["concept", "front", "r1"]],
    );
  });

  test("a sheet too tall for a chat is refused with a command that fits and keeps the round", async () => {
    const error = await refused("sheet", "previews", ...MANY, "--round", "r1");
    const hint = /thurcast (sheet previews .* --round r1)$/.exec(error)?.[1];
    assert.ok(hint, error);
    const sheet = await json<Sheet>(...hint.split(" "));
    assert.ok(sheet.cells.length > 8 && sheet.height <= 8000);
  });

  test("a picture that cannot be read keeps its cell and says so", async () => {
    const sheet = await json<Sheet>("sheet", "previews", "bucket");
    assert.deepEqual(
      sheet.cells.map((cell) => cell.unreadable),
      [true],
    );
    assert.match(COMMANDS["sheet previews"]?.line(sheet as never, String) ?? "", /cannot be read/);
  });

  test("the lines carry the facts of the JSON", async () => {
    for (const args of [
      ["previews", "--round", "r2"],
      ["compare", "lantern", "r1", "r2"],
      ["asset", "lantern"],
    ]) {
      const sheet = await json<Sheet>("sheet", ...args);
      const lines = COMMANDS[`sheet ${args[0]}`]?.line(sheet as never, String) ?? "";
      for (const fact of [sheet.sheet, `${sheet.width}x${sheet.height}`, ...sheet.left_out])
        assert.ok(lines.includes(fact), `${fact} in\n${lines}`);
      for (const cell of sheet.cells) {
        const line = lines.split("\n").find((each) => each.endsWith(cell.file)) ?? "";
        const facts = [cell.asset, cell.round, cell.design ?? `${cell.stage} ${cell.view}`];
        for (const fact of facts) assert.ok(line.includes(String(fact)), `${fact} in ${line}`);
      }
    }
  });

  test("a refusal names the command to run next", async () => {
    assert.match(await refused("sheet", "previews", "robot"), /thurcast batch run previews-robot/);
    assert.match(await refused("sheet", "previews", "barrel"), /no asset barrel.*thurcast run list/);
    assert.match(
      await refused("sheet", "previews", "lantern", "--round", "r9"),
      /r2, r1.*thurcast sheet previews lantern/,
    );
    assert.match(await refused("sheet", "previews", "--round", "r9"), /thurcast sheet previews/);
    assert.match(await refused("sheet", "compare", "lantern", "r1", "r9"), /r2, r1.*thurcast sheet compare lantern/);
    assert.match(await refused("sheet", "asset", "crate"), /thurcast sheet previews crate/);
    assert.match(await refused("sheet", "asset", "barrel"), /thurcast run list/);
    assert.match(await refused("sheet", "asset", "barrow"), /thurcast batch run make-barrow/);
    assert.match(await refused("sheet", "previews", "ladder"), /thurcast batch resume previews-stopped/);
    assert.match(await refused("sheet", "compare", "lantern", "r2", "r9"), /thurcast sheet compare lantern r2 r1/);
    assert.match(await refused("sheet", "compare", "crate", "r1", "r9"), /thurcast sheet previews crate/);
  });

  test("--help explains the three forms, and a wrong form is a usage error", async () => {
    const help = await run("sheet", "--help");
    assert.equal(help.code, 0);
    for (const form of [
      "sheet previews [ASSET...]",
      "--round ROUND",
      "sheet compare ASSET ROUND ROUND",
      "sheet asset ASSET",
    ])
      assert.ok(help.stdout.includes(form), form);
    assert.equal((await run("sheet", "compare", "lantern", "r1")).code, 2);
    assert.equal((await run("sheet", "everything")).code, 2);
  });

  test("run list and gate list give the absolute path of each picture", async () => {
    type Picture = { path: string; file: string };
    const { assets } = await json<{
      assets: { id: string; previews: { designs: Picture[] }[]; runs: { steps: { outputs: Picture[] }[] }[] }[];
    }>("run", "list");
    const lantern = assets.find((asset) => asset.id === "lantern");
    const listed = [
      ...(lantern?.previews ?? []).flatMap((round) => round.designs),
      ...(lantern?.runs ?? []).flatMap((each) => each.steps.flatMap((step) => step.outputs)),
    ];
    assert.ok(listed.length > 5);
    const gates = await json<{ id: string; waiting: { asset: string; pictures: Picture[] }[] }[]>("gate", "list");
    const waiting = gates.find((gate) => gate.id === "preview")?.waiting.find(({ asset }) => asset === "crate");
    assert.equal(waiting?.pictures.length, 2);
    for (const { path, file } of [...listed, ...(waiting?.pictures ?? [])]) {
      assert.equal(file, join(world.store, path));
      assert.ok(existsSync(file), file);
    }
    const asked = gates.flatMap((gate) => gate.waiting.map(({ asset }) => asset));
    assert.deepEqual([asked.includes("many-1"), asked.includes("many-2")], [false, true]);
    assert.ok(COMMANDS["gate list"]?.line(gates as never, String).includes(waiting?.pictures[0]?.file as string));
    assert.ok(COMMANDS["run list"]?.line({ assets } as never, String).includes(listed[0]?.file as string));
  });
});
