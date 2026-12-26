import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { batch, stage, tempDir } from "../../core/test/runner/support.ts";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { answer, emptyProject, fileOf, shownNow, type Side, thurcast } from "./command-support.ts";

export const DENSE = "lantern";
export const SECOND = "oil-lamp";
export const RENDERED = "anvil";
export const ADDED = "tin-bell";
export const BROKEN = "bent-key";
export const LOST = "clay-cup";
export const REMADE = "copper-kettle";

const BAD_MODEL = "not a model";

export type StandInBlender = {
  env: NodeJS.ProcessEnv;
  events: () => string[];
  hold: () => void;
  release: () => void;
};

export function standInBlender(seconds = 0): StandInBlender {
  const folder = tempDir("stand-in-blender");
  const [program, log, held, still] = ["blender", "log", "held", "still.png"].map((name) => join(folder, name)) as [
    string,
    string,
    string,
    string,
  ];
  const drawn = writePng(folder, "drawn", 640, 640, (x) => [220, x % 200, 40, 255]);
  writeFileSync(still, readFileSync(drawn));
  writeFileSync(log, "");
  writeFileSync(
    program,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv.at(-1));
const job = JSON.parse(fs.readFileSync(process.argv.at(-1), "utf8"));
const say = (word) => fs.appendFileSync(${JSON.stringify(log)}, word + "\\n");
say("start " + os().getPriority() + " " + process.env.LIBGL_ALWAYS_SOFTWARE + " [" + process.env.CUDA_VISIBLE_DEVICES + "]");
function os() { return require("node:os"); }
const finish = () => {
  const bad = fs.readFileSync(path.join(dir, "inputs/model.glb"), "latin1").startsWith(${JSON.stringify(BAD_MODEL)});
  if (!bad) fs.copyFileSync(${JSON.stringify(still)}, path.join(dir, job.output_dir, "still.png"));
  const outcome = bad ? { status: "failed", error: "the file holds no mesh" } : { status: "ok" };
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ version: 2, job_key: job.job_key, outputs: {}, metrics: {}, model_revision: null, tool_versions: {}, ...outcome }));
  say("end");
};
const wait = () => (fs.existsSync(${JSON.stringify(held)}) ? setTimeout(wait, 20) : finish());
setTimeout(wait, ${seconds * 1000});
`,
  );
  chmodSync(program, 0o755);
  return {
    env: { THURCAST_BLENDER: program },
    events: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    hold: () => writeFileSync(held, ""),
    release: () => existsSync(held) && rmSync(held),
  };
}

export async function storeOfModels(blender: StandInBlender): Promise<Side> {
  const at = emptyProject();
  Object.assign(at.world.env, blender.env);
  const outside = scratchFolder();
  const picture = writePng(outside, "drawing", 48, 48, (x, y) => [x * 4, y * 4, 240, 255]);
  const still = writePng(outside, "render", 48, 48, (x, y) => [200, x * 4, y * 4, 255]);
  const model = await writeGlb(outside, "model", [cube()]);
  const variant = (name: string, start = readFileSync(model)) => {
    const file = join(outside, `${name}.glb`);
    writeFileSync(file, Buffer.concat([start, Buffer.from(name)]));
    return file;
  };
  const withConcept = (id: string, mesh: string, name = "concept.png") => ({
    id,
    kind: "prop",
    params: { concept: { copies: { [name]: picture } }, dense: { copies: { "mesh.glb": mesh } } },
  });
  const run = (name: string, assets: Parameters<typeof batch>[2], stages: Parameters<typeof batch>[3]) => {
    answer(at, "batch", "add", fileOf(`${name}.json`, batch(at.world, name, assets, stages)));
    answer(at, "batch", "run", name);
  };
  run(
    "dense-1",
    [
      withConcept(DENSE, variant(DENSE)),
      withConcept(SECOND, variant(SECOND)),
      withConcept(BROKEN, variant(BROKEN, Buffer.from(BAD_MODEL)), "concept.webp"),
      withConcept(LOST, variant(LOST)),
    ],
    [stage("concept"), stage("dense", { needs: ["concept"], gate: "owner" })],
  );
  run("own-1", [ADDED], [stage("sculpt", { params: { copies: { "bell.glb": variant(ADDED) } } })]);
  answer(at, "asset", "add-model", RENDERED, model, "--still", still, "--kind", "prop", "--picture", picture);
  rmSync(join(at.world.store, LOST, "dense", "r1", "mesh.glb"));
  return at;
}

type Added = { round: string };

export async function addRemadeAsset(at: Side): Promise<{ older: string; newer: string }> {
  const outside = scratchFolder();
  const copied = async (name: string, shade: number, more = {}) => {
    const picture = writePng(outside, `${name}-drawing`, 48, 48, (x, y) => [x * 4, y * 4, shade, 255]);
    const mesh = await writeGlb(outside, name, [cube(), cube()], { translation: [shade, 0, 0] });
    return {
      id: REMADE,
      kind: "prop",
      params: { concept: { copies: { "concept.png": picture } }, dense: { copies: { "mesh.glb": mesh } }, ...more },
    };
  };
  const run = (name: string, asset: Awaited<ReturnType<typeof copied>>, gate: "checks" | "owner") => {
    const stages = [stage("concept"), stage("dense", { needs: ["concept"], gate })];
    answer(at, "batch", "add", fileOf(`${name}.json`, batch(at.world, name, [asset], stages, { round: name })));
    thurcast(at, "batch", "run", name);
  };
  run("remade-1", await copied("first", 1), "checks");
  const game = await writeGlb(outside, "game", [cube()], { translation: [9, 0, 0] });
  const still = writePng(outside, "game-render", 48, 48, () => [250, 250, 250, 255]);
  const { round } = answer<Added>(at, "asset", "add-model", REMADE, game, "--still", still);
  answer(at, "review", "approve", REMADE, round, "game", ...shownNow(at, REMADE, "game"));
  run("remade-2", await copied("second", 2), "owner");
  run("remade-3", await copied("third", 3, { dense: { fail: "out of memory" } }), "owner");
  return { older: `${REMADE}/game/${round}/model.glb`, newer: `${REMADE}/dense/remade-2/mesh.glb` };
}
