import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { failureOf, lightEnough, makeStill, stillFolder, stillOf, whyNothingCanDraw } from "../src/model-still.ts";
import { sha256Of } from "../src/references/library.ts";
import { cube, scratchFolder, writeGlb, writePng } from "./mesh/shapes.ts";
import { tempDir } from "./runner/support.ts";

const STARTED_AT_FIELD = 19;
let cache: string;
let model: { sha256: string; file: string };

function blenderThat(does: string) {
  const program = join(tempDir("stand-in-blender"), "blender");
  writeFileSync(program, `#!/bin/sh\n${does}\n`);
  chmodSync(program, 0o755);
  process.env.THURCAST_BLENDER = program;
}

const fileOfSize = (name: string, bytes: number) => {
  const file = join(tempDir("models"), name);
  writeFileSync(file, Buffer.alloc(bytes));
  return file;
};

beforeEach(() => {
  cache = tempDir("still-cache");
  process.env.XDG_CACHE_HOME = cache;
  model = { sha256: "b".repeat(64), file: fileOfSize("mesh.glb", 8) };
});

test("a drawing that was told to stop is not kept as a failure of the model", async () => {
  for (const signal of ["TERM", "INT", "HUP"]) {
    blenderThat(`kill -${signal} $$; sleep 5`);
    assert.match((await makeStill(model)) ?? "", /stopped/);
    assert.equal(failureOf(model), undefined, signal);
  }
});

test("a drawing that crashed, or was killed for want of memory, is kept as a failure of the model", async () => {
  for (const ending of ["exit 3", "kill -KILL $$"]) {
    blenderThat(ending);
    const why = await makeStill(model);
    assert.match(why ?? "", /^Blender could not draw the model: /);
    assert.equal(failureOf(model), why);
  }
});

test("what a killed dashboard left is stopped and removed before the next model is drawn", async () => {
  const left = join(cache, "thurcast", "model-still-jobs", "job-left");
  mkdirSync(left, { recursive: true });
  const drawing = spawn("sleep", ["60"]);
  const ended = once(drawing, "exit");
  await once(drawing, "spawn");
  const afterName = readFileSync(`/proc/${drawing.pid}/stat`, "utf8").split(") ").at(-1)?.split(" ") ?? [];
  writeFileSync(join(left, "worker.pid"), `${drawing.pid} ${afterName[STARTED_AT_FIELD]}`);
  blenderThat("exit 3");
  try {
    await makeStill(model);
    assert.equal(existsSync(left), false);
    assert.equal((await ended)[1], "SIGKILL");
  } finally {
    drawing.kill("SIGKILL");
  }
});

test("a still or a failure of an older maker is not used, and is removed when the next model is drawn", async () => {
  const folder = stillFolder();
  mkdirSync(folder, { recursive: true });
  const older = ["png", "json"].map((ending) => join(folder, `${model.sha256}.${ending}`));
  for (const file of older) writeFileSync(file, JSON.stringify({ why: "an older reason", model: "" }));
  const notAStill = join(folder, "notes.png");
  writeFileSync(notAStill, "");
  assert.equal(
    stillOf(model.sha256, () => model.file),
    undefined,
  );
  blenderThat("exit 3");
  assert.match((await makeStill(model)) ?? "", /^Blender could not draw the model: /);
  assert.deepEqual(older.filter(existsSync), []);
  assert.ok(existsSync(notAStill));
});

test("only the still of a model with a glow texture is drawn again after the look of glow changed", async () => {
  const folder = stillFolder();
  mkdirSync(folder, { recursive: true });
  const png = readFileSync(writePng(scratchFolder(), "texture", 4, 4, () => [90, 90, 90, 255]));
  const modelWith = async (name: string, textures: object) => {
    const file = await writeGlb(scratchFolder(), name, [{ ...cube(), baseColourPng: png, ...textures }]);
    const sha256 = sha256Of(readFileSync(file));
    const earlier = join(folder, `${sha256}.look-2.png`);
    writeFileSync(earlier, "an earlier still");
    return { sha256, file, earlier };
  };
  const anvil = await modelWith("anvil", {});
  const lantern = await modelWith("lantern", { glowPng: png });
  blenderThat(`dir=$(dirname "$(for last; do :; done; echo "$last")"); echo drawn >>"${cache}/log"
echo new >"$dir/out/still.png"
echo '{"version":2,"job_key":"${lantern.sha256}","status":"ok","outputs":{},"metrics":{},"model_revision":null,"tool_versions":{}}' >"$dir/result.json"`);

  assert.deepEqual(
    stillOf(anvil.sha256, () => anvil.file),
    { made: anvil.earlier, maker: "look-2" },
  );
  assert.equal(
    stillOf(lantern.sha256, () => lantern.file),
    undefined,
  );
  for (const { sha256, file } of [anvil, lantern, lantern]) assert.equal(await makeStill({ sha256, file }), undefined);
  assert.equal(readFileSync(join(cache, "log"), "utf8"), "drawn\n");
  const still = stillOf(lantern.sha256, () => lantern.file);
  assert.equal(readFileSync(still?.made ?? "", "utf8"), "new\n");
  assert.equal(existsSync(lantern.earlier), false);
  rmSync(lantern.file);
  assert.deepEqual(
    stillOf(lantern.sha256, () => undefined),
    still,
  );
});

test("a mesh too large to draw gives way to the lighter model beside it, or says its size", () => {
  const mib = 1024 * 1024;
  const [mesh, coarse] = [fileOfSize("mesh.glb", 3 * mib), fileOfSize("coarse.glb", mib)];
  assert.deepEqual(lightEnough([mesh, coarse], 4 * mib), { file: mesh });
  assert.deepEqual(lightEnough([mesh, coarse], 2 * mib), { file: coarse });
  assert.deepEqual(lightEnough([mesh], 2 * mib), {
    why: "the model file is too large to draw here: 3 MB, and the most is 2 MB",
  });
});

test("a computer without Blender says so, and keeps no failure", async () => {
  process.env.THURCAST_BLENDER = join(cache, "no-blender");
  const why = whyNothingCanDraw();
  assert.match(why ?? "", /Blender/);
  assert.equal(await makeStill(model), why);
  assert.equal(failureOf(model), undefined);
});
