import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256Of } from "../../core/src/references/library.ts";
import { type Clip, writeRiggedModel } from "../../core/test/mesh/rigged.ts";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";

type Made = {
  stage: string;
  state?: string;
  isApproved?: boolean;
  seed?: number;
  params?: Record<string, unknown>;
  files?: Record<string, string>;
  from?: string[];
  error?: string;
  run?: object | null;
  model?: string;
};
type Round = { version: number; at: string; redoOf?: string; comment?: string; steps: Made[] };

export const HANDLE = "the handle is too thick";
export const GLASS = "more detail on the glass";
export const RENT_IT = "run it rented, the small card ran out";
export const MANY = 40;

const HERE = { place: "this-computer", gpu: { name: "RTX 3070", memory_mib: 8192 } };
const RENTED = { place: "rented", machine: "box-1", gpu: { name: "RTX 4090", memory_mib: 24_576 } };
const PICTURE_MODEL = { name: "picture model", repository: "example/picture-model", revision: "9be02d1f" };
const SHAPE_MODEL = { name: "shape model", repository: "example/shape-model", revision: "a41c9e77" };

function record(
  { stage, state = "checked", seed, params = {}, error, run, model }: Made,
  files: object,
  inputs: object,
) {
  return {
    state,
    job_key: sha256Of(Buffer.from(JSON.stringify([stage, seed, params, inputs, files]))),
    inputs,
    params: { ...(seed === undefined ? {} : { seed }), ...params },
    tool: { name: stage === "picture" ? "painter" : "shaper", version: "1.0.0" },
    image: null,
    outputs: files,
    metrics: {},
    provenance: { model_revision: model ?? null, tool_versions: {}, seed: seed ?? null, assetgen_commit: "unknown" },
    ...(error ? { error } : {}),
    ...(run ? { run } : {}),
  };
}

type Approval = {
  asset: string;
  round: string;
  stage: string;
  decision: "approved";
  comment: string;
  outputs: object;
  by: string;
  at: string;
};

function listAssets(world: World, ids: string[]) {
  const props = batch(world, `props-${ids[0]}`, ids, [stage("picture")], { title: "Props" });
  const entry = { version: 2, state: "done", added_at: "2026-11-01T10:00:00.000Z", batch: props };
  writeFileSync(join(world.store, "_pipeline", "queue", `${props.name}.json`), JSON.stringify(entry));
}

function writeAsset(store: string, id: string, rounds: Record<string, Round>): Approval[] {
  const approvals: Approval[] = [];
  const made = new Map<string, string>();
  const written = Object.entries(rounds).map(([round, { version, at, redoOf, comment, steps }]) => {
    const stages = steps.map((step) => {
      const files = Object.entries(step.files ?? {}).map(([name, source]) => {
        const path = `${step.stage}/${round}/${name}`;
        mkdirSync(dirname(join(store, id, path)), { recursive: true });
        cpSync(source, join(store, id, path));
        const sha256 = sha256Of(readFileSync(source));
        made.set(path, sha256);
        return [path, sha256] as const;
      });
      const inputs = (step.from ?? []).map((path) => [
        `${path.split("/")[0]}/${path.split("/")[2]}`,
        made.get(path) ?? "",
      ]);
      const outputs = Object.fromEntries(files);
      if (step.isApproved)
        approvals.push({
          asset: id,
          round,
          stage: step.stage,
          decision: "approved",
          comment: "",
          outputs,
          by: "owner",
          at,
        });
      return [step.stage, record(step, outputs, Object.fromEntries(inputs))] as const;
    });
    return [
      round,
      {
        created_at: at,
        version,
        ...(redoOf ? { redo_of: redoOf } : {}),
        ...(comment ? { comment } : {}),
        stages: Object.fromEntries(stages),
      },
    ] as const;
  });
  mkdirSync(join(store, id), { recursive: true });
  const manifest = { version: 2, project: "Demo", id, kind: "prop", rounds: Object.fromEntries(written) };
  writeFileSync(join(store, id, "manifest.json"), JSON.stringify(manifest));
  return approvals;
}

export async function storeOfVersions(otherAssets = 0): Promise<{ world: World; config: string }> {
  const world = makeWorld();
  const { store } = world;
  const folder = scratchFolder();
  mkdirSync(join(store, "_pipeline", "queue"), { recursive: true });
  const drawing = (name: string, level: number) =>
    writePng(folder, name, 320, 320, (x, y) => [level, (x * 7) % 256, (y * 5) % 256, 255]);
  const cubes = await writeGlb(folder, "cube", [cube()]);
  const rigged = await writeRiggedModel(folder);
  const day = (date: number, hour = 12) => new Date(Date.UTC(2026, 11, date, hour)).toISOString();
  const paint = (seed: number, prompt: string, isApproved: boolean, level: number): Made => ({
    stage: "picture",
    seed,
    isApproved,
    params: { prompt },
    files: { "front.png": drawing(`picture-${seed}`, level) },
    run: { seconds: 38, where: HERE, model: PICTURE_MODEL },
  });
  const shape = (seed: number, resolution: number, more: Partial<Made> = {}): Made => ({
    stage: "shape",
    seed,
    params: { resolution },
    from: ["picture/r2/front.png"],
    files: { "model.glb": cubes, "still.png": drawing(`shape-${seed}`, 40 + seed) },
    run: { seconds: 290, where: HERE, model: SHAPE_MODEL },
    ...more,
  });
  const lantern = writeAsset(store, "lantern", {
    r1: { version: 1, at: day(12), steps: [paint(41, "a brass lantern", true, 60)] },
    r2: {
      version: 2,
      at: day(14),
      redoOf: "r1",
      comment: HANDLE,
      steps: [paint(57, "a brass lantern thin wire handle", true, 160)],
    },
    "r2-1": { version: 3, at: day(15), steps: [shape(7, 512)] },
    "r2-2": { version: 3, at: day(15, 13), steps: [shape(8, 512)] },
    "final-4": {
      version: 4,
      at: day(16),
      redoOf: "r2-2",
      comment: GLASS,
      steps: [
        shape(8, 1024, {
          state: "failed",
          files: {},
          error: "out of GPU memory\nat the second pass",
          run: { seconds: 124, where: HERE, model: SHAPE_MODEL },
        }),
      ],
    },
    "final-5": {
      version: 5,
      at: day(17),
      redoOf: "final-4",
      comment: RENT_IT,
      steps: [
        shape(8, 1024, { run: { seconds: 182, where: RENTED, model: SHAPE_MODEL, cost: { usd: 0.3 } } }),
        {
          stage: "game",
          from: ["shape/final-5/model.glb"],
          files: { "game.glb": rigged, "still.png": drawing("game", 220) },
          run: { seconds: 190, where: RENTED, model: SHAPE_MODEL, cost: { usd: 0.11 } },
        },
      ],
    },
  });
  const old = (seed: number, more: Partial<Made> = {}): Made => ({
    stage: "picture",
    seed,
    params: { steps: 4 },
    model: "example/picture-model@9be02d1f",
    files: { "front.png": drawing(`old-${seed}`, seed) },
    run: null,
    ...more,
  });
  const november = (date: number) => new Date(Date.UTC(2026, 10, date, 12)).toISOString();
  const anvil = writeAsset(store, "anvil", {
    r1: { version: 1, at: november(3), steps: [old(12, { isApproved: true })] },
    r2: { version: 2, at: november(5), redoOf: "r1", steps: [old(30)] },
    r3: { version: 3, at: november(9), redoOf: "r2", steps: [old(30)] },
  });
  const manyDays = (n: number) => new Date(Date.UTC(2026, 10, 3 + n, 12)).toISOString();
  const lamps = Array.from({ length: MANY }, (_, index): [string, Round] => {
    const n = index + 1;
    const isFailed = n === 6 || n === 29;
    const model = n % 5 === 0 ? { "model.glb": cubes, "still.png": drawing(`many-${n}`, n * 5) } : undefined;
    return [
      `r${n}`,
      {
        version: n,
        at: manyDays(n),
        ...(n > 1 ? { redoOf: `r${n - 1}` } : {}),
        steps: [
          {
            ...paint(n, "an oil lamp", n % 9 === 0, n * 6),
            ...(isFailed ? { state: "failed", files: {}, error: "no memory left" } : {}),
            ...(model ? { stage: "shape", files: model } : {}),
          },
        ],
      },
    ];
  });
  const oilLamp = writeAsset(store, "oil-lamp", Object.fromEntries(lamps));
  writeAsset(store, "teapot", { r1: { version: 1, at: day(2), steps: [paint(3, "a teapot", false, 90)] } });
  const crate = drawing("crate", 120);
  const crates = Array.from({ length: otherAssets }, (_, n) => `crate-${String(n + 1).padStart(3, "0")}`);
  for (const id of crates)
    writeAsset(store, id, {
      r1: { version: 1, at: day(1), steps: [{ stage: "picture", files: { "front.png": crate } }] },
    });
  listAssets(world, ["lantern", "anvil", "oil-lamp", "teapot", ...crates]);
  const reviews = { version: 2, entries: [...lantern, ...anvil, ...oilLamp] };
  writeFileSync(join(store, "_pipeline", "reviews.json"), JSON.stringify(reviews));
  const config = join(tempDir("versions-config"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store }] }));
  return { world, config };
}
export const TALL = "street-lamp";
export const TEXTURED = 3;
export const WITHOUT_ITS_MODEL = 4;

export async function addTallAsset(world: World) {
  const folder = scratchFolder();
  const tall = (name: string, level: number) =>
    writePng(folder, name, 400, 1200, (x, y) => [level, (x * 7) % 256, (y * 5) % 256, 255]);
  const texture = writePng(folder, "texture", 512, 512, (x, y) => [(x * y) % 256, x % 256, y % 256, 255]);
  const model = await writeGlb(folder, "lamp", [cube()]);
  const at = (date: number) => new Date(Date.UTC(2026, 11, date, 12)).toISOString();
  const picture = (seed: number, file: string): Made => ({ stage: "picture", seed, files: { "front.png": file } });
  writeAsset(world.store, TALL, {
    r1: { version: 1, at: at(1), steps: [picture(1, tall("tall-1", 60))] },
    r2: { version: 2, at: at(2), redoOf: "r1", steps: [picture(2, tall("tall-2", 160))] },
    "r2-1": {
      version: TEXTURED,
      at: at(3),
      steps: [
        { stage: "shape", from: ["picture/r2/front.png"], files: { "base_color.png": texture, "model.glb": model } },
      ],
    },
    "r2-2": {
      version: WITHOUT_ITS_MODEL,
      at: at(4),
      steps: [
        { stage: "shape", from: ["picture/r2/front.png"], files: { "base_color.png": texture, "model.glb": model } },
      ],
    },
  });
  rmSync(join(world.store, TALL, "shape", "r2-2", "model.glb"));
  listAssets(world, [TALL]);
}

export const CLIPLESS = 2;
export const TWO_CLIPS = 3;
export const THREE_CLIPS = 4;
export const TWO_AGAIN = 5;
export const NOT_HERE = 6;
export const TWO_TWICE = 7;

const turning = (name: string, seconds: number): Clip => ({
  name,
  target: "rotation",
  times: [0, seconds],
  values: [0, 0, 0, 1, Math.SQRT1_2, 0, 0, Math.SQRT1_2],
});

export const TRIED = "weather-vane";
export const TWO_TRIES = 2;
export const AFTER_THE_TRIES = 3;
export const FIRST_TRY = join(TRIED, "move", "r1-1", "model.glb");

export async function addTriedAsset(world: World) {
  const folder = scratchFolder();
  const two = await writeRiggedModel(folder, [turning("walk", 1), turning("idle", 2)], "two");
  const three = await writeRiggedModel(folder, [turning("walk", 1), turning("idle", 2), turning("wave", 0.5)], "three");
  const at = (date: number) => new Date(Date.UTC(2026, 11, date, 12)).toISOString();
  const moved = (seed: number, model: string): Made[] => [{ stage: "move", seed, files: { "model.glb": model } }];
  writeAsset(world.store, TRIED, {
    r1: { version: 1, at: at(1), steps: moved(1, two) },
    "r1-1": { version: TWO_TRIES, at: at(2), steps: moved(2, three) },
    "r1-2": { version: TWO_TRIES, at: at(2), steps: moved(3, two) },
    "r1-3": { version: AFTER_THE_TRIES, at: at(3), steps: moved(4, two) },
  });
  listAssets(world, [TRIED]);
}

export async function storeOfClips(): Promise<{ world: World; config: string }> {
  const world = makeWorld();
  const { store } = world;
  const folder = scratchFolder();
  mkdirSync(join(store, "_pipeline", "queue"), { recursive: true });
  const picture = writePng(folder, "picture", 320, 320, (x, y) => [90, (x * 7) % 256, (y * 5) % 256, 255]);
  const two = await writeRiggedModel(folder, [turning("walk", 1), turning("idle", 2)], "two");
  const three = await writeRiggedModel(
    folder,
    [turning("walk", 1.5), turning("idle", 2), turning("wave", 0.5)],
    "three",
  );
  const twice = await writeRiggedModel(folder, [turning("walk", 1.5), turning("walk", 2)], "twice");
  const models = [await writeGlb(folder, "still", [cube()]), two, three, two, three, twice];
  const day = (date: number) => new Date(Date.UTC(2026, 11, date, 12)).toISOString();
  const moved = models.map((model, index): [string, Round] => {
    const version = index + CLIPLESS;
    const files = { "model.glb": model, "still.png": picture };
    const steps = [{ stage: "move", seed: version, files }];
    return [`r${version}`, { version, at: day(version), redoOf: `r${version - 1}`, steps }];
  });
  writeAsset(store, "lantern", {
    r1: { version: 1, at: day(1), steps: [{ stage: "picture", files: { "front.png": picture } }] },
    ...Object.fromEntries(moved),
  });
  rmSync(join(store, "lantern", "move", `r${NOT_HERE}`, "model.glb"));
  listAssets(world, ["lantern"]);
  const config = join(tempDir("clips-config"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store }] }));
  return { world, config };
}

export const STYLE_TEST = "lantern-style-test";
export const STYLE_TEST_FAILED = 2;

export async function addStyleTest(world: World) {
  const folder = scratchFolder();
  const glass = writePng(folder, "glass", 320, 320, (x, y) => [200, (x * 3) % 256, (y * 9) % 256, 255]);
  const render = writePng(folder, "render", 320, 320, (x, y) => [120, (x * 5) % 256, (y * 3) % 256, 255]);
  const model = await writeGlb(folder, "glass", [cube()]);
  const at = (hour: number) => new Date(Date.UTC(2026, 11, 14, hour)).toISOString();
  const run = { seconds: 36, where: HERE, model: PICTURE_MODEL };
  writeAsset(world.store, STYLE_TEST, {
    r1: {
      version: 1,
      at: at(18),
      steps: [
        { stage: "picture", seed: 5, files: { "front.png": glass }, run },
        { stage: "shape", from: ["picture/r1/front.png"], files: { "model.glb": model, "still.png": render }, run },
      ],
    },
    r2: {
      version: STYLE_TEST_FAILED,
      at: at(20),
      redoOf: "r1",
      steps: [{ stage: "picture", seed: 6, state: "failed", error: "no memory left", run }],
    },
  });
  listAssets(world, [STYLE_TEST]);
}
