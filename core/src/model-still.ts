import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cacheRoot, NAME } from "./compat.ts";
import type { Job } from "./documents.ts";
import { lock } from "./runner/lock.ts";
import type { Worker } from "./runner/schema.ts";
import { JOB_FILE, runOnWorker, stopLeftWorker, WorkerToldToStop } from "./runner/transport.ts";
import { gltfIn } from "./stamp.ts";
import { blenderWorker, findBlender, STAGE_OF_OPERATION } from "./workers/blender/index.ts";

export type ModelFile = { sha256: string; file: string };

const MIB = 1024 * 1024;
export const MOST_MODEL_BYTES = 256 * MIB;
const STILL_PIXELS = 640;
const LONGEST_MINUTES = 15;
const LONGEST_REASON = 160;
const LOWEST_PRIORITY = ["/usr/bin/nice", "-n", "19"];
const STILL = "still.png";
const STILL_MAKER = "look-2";
const GLOW_STILL_MAKER = "look-2-glow";
const LOCK_NAME = `${NAME}-model-still`;
const SHA256 = /^[0-9a-f]{64}$/;
const STILL_OF_THE_FIRST_MAKER = /^[0-9a-f]{64}\.(png|json)$/;

export const stillFolder = () => join(cacheRoot(), "model-stills");
const jobFolders = () => join(cacheRoot(), "model-still-jobs");
const stillFile = (sha256: string, maker: string) => join(stillFolder(), `${sha256}.${maker}.png`);
const failureFile = (sha256: string) => join(stillFolder(), `${sha256}.${STILL_MAKER}.json`);

const markOf = (file: string): string | undefined => {
  const found = statSync(file, { throwIfNoEntry: false, bigint: true });
  return found && [found.ino, found.size, found.mtimeNs].join("-");
};

const glowOfModel = new Map<string, boolean>();

type FileToDraw = () => string | undefined;

function hasGlowTexture(sha256: string, fileToDraw: FileToDraw): boolean {
  const known = glowOfModel.get(sha256);
  if (known !== undefined) return known;
  const file = fileToDraw();
  const gltf = file && (gltfIn(file) as { materials?: { emissiveTexture?: unknown }[] } | undefined);
  if (!gltf) return false;
  const found = (gltf.materials ?? []).some(({ emissiveTexture }) => emissiveTexture !== undefined);
  glowOfModel.set(sha256, found);
  return found;
}

export type Still = { made: string; maker: string };

export function stillOf(sha256: string, fileToDraw: FileToDraw): Still | undefined {
  const plain = { made: stillFile(sha256, STILL_MAKER), maker: STILL_MAKER };
  if (existsSync(plain.made) && !hasGlowTexture(sha256, fileToDraw)) return plain;
  const glowing = { made: stillFile(sha256, GLOW_STILL_MAKER), maker: GLOW_STILL_MAKER };
  return existsSync(glowing.made) ? glowing : undefined;
}

export function failureOf({ sha256, file }: ModelFile): string | undefined {
  try {
    const { why, model } = JSON.parse(readFileSync(failureFile(sha256), "utf8")) as { why: string; model: string };
    return model === markOf(file) ? why : undefined;
  } catch {
    return undefined;
  }
}

export const forgetFailure = (sha256: string) => rm(failureFile(sha256), { force: true });

const sizeText = (bytes: number) => `${Math.ceil(bytes / MIB)} MB`;

export type Drawable = { file: string } | { why: string };

export function lightEnough(files: string[], mostBytes = MOST_MODEL_BYTES): Drawable {
  const sizes = files.flatMap((file) => {
    const found = statSync(file, { throwIfNoEntry: false });
    return found?.isFile() ? [{ file, size: found.size }] : [];
  });
  const [wanted] = sizes;
  if (!wanted) return { why: "the model file is not on this computer" };
  const light = sizes.find(({ size }) => size <= mostBytes);
  if (light) return { file: light.file };
  return {
    why: `the model file is too large to draw here: ${sizeText(wanted.size)}, and the most is ${sizeText(mostBytes)}`,
  };
}

export function whyNothingCanDraw(): string | undefined {
  try {
    return statSync(findBlender(), { throwIfNoEntry: false })?.isFile()
      ? undefined
      : "the Blender program named for this computer is missing";
  } catch {
    return "Blender is not installed on this computer";
  }
}

function jobOf(sha256: string, { tool }: Worker): Job {
  return {
    version: 2,
    job_key: sha256,
    asset: "model",
    round: "still",
    stage: STAGE_OF_OPERATION.still,
    inputs: { "model.glb": { path: "inputs/model.glb", sha256 } },
    params: { operation: "still", size: STILL_PIXELS },
    tool,
    image: null,
    assetgen_commit: "",
    output_dir: "out",
  };
}

function atLowestPriority(worker: Worker): Worker {
  if (worker.transport.kind !== "subprocess") throw new Error("the Blender worker is a program");
  return { ...worker, transport: { ...worker.transport, argv: [...LOWEST_PRIORITY, ...worker.transport.argv] } };
}

async function keepInFolder(path: string, write: (temporary: string) => Promise<void>) {
  await mkdir(stillFolder(), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await write(temporary);
  await rename(temporary, path);
}

async function clearWhatAKilledProcessLeft() {
  await mkdir(jobFolders(), { recursive: true });
  for (const name of await readdir(jobFolders())) {
    const dir = join(jobFolders(), name);
    await stopLeftWorker(dir);
    await rm(dir, { recursive: true, force: true });
  }
}

async function removeStillsOfTheFirstMaker() {
  await mkdir(stillFolder(), { recursive: true });
  const older = (await readdir(stillFolder())).filter((name) => STILL_OF_THE_FIRST_MAKER.test(name));
  await Promise.all(older.map((name) => rm(join(stillFolder(), name), { force: true })));
}

async function draw({ sha256, file }: ModelFile): Promise<void> {
  const dir = await mkdtemp(join(jobFolders(), "job-"));
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  process.once("exit", stop);
  const limit = AbortSignal.timeout(LONGEST_MINUTES * 60_000);
  try {
    const worker = atLowestPriority(blenderWorker());
    const job = jobOf(sha256, worker);
    await Promise.all(["inputs", job.output_dir].map((name) => mkdir(join(dir, name))));
    await symlink(resolve(file), join(dir, "inputs", "model.glb"));
    await writeFile(join(dir, JOB_FILE), JSON.stringify(job));
    const signal = AbortSignal.any([limit, stopped.signal]);
    const { status, error } = await runOnWorker(worker, {
      dir,
      job,
      holdsGpu: false,
      cpuOnly: true,
      workers: {},
      signal,
    });
    if (status !== "ok") throw new Error(error);
    const maker = hasGlowTexture(sha256, () => file) ? GLOW_STILL_MAKER : STILL_MAKER;
    await keepInFolder(stillFile(sha256, maker), (temporary) => rename(join(dir, job.output_dir, STILL), temporary));
    if (maker === GLOW_STILL_MAKER) await rm(stillFile(sha256, STILL_MAKER), { force: true });
  } catch (error) {
    throw limit.aborted ? new Error(`it took longer than ${LONGEST_MINUTES} minutes`) : error;
  } finally {
    process.off("exit", stop);
    await rm(dir, { recursive: true, force: true });
  }
}

function reasonOf(error: unknown): string {
  const said = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
  return `Blender could not draw the model: ${said.length > LONGEST_REASON ? `${said.slice(0, LONGEST_REASON)}…` : said}`;
}

export async function makeStill(model: ModelFile): Promise<string | undefined> {
  if (!SHA256.test(model.sha256)) return "the record of the model holds no hash of its file";
  const held = await lock(LOCK_NAME, "a still of a 3D model");
  try {
    if (stillOf(model.sha256, () => model.file)) return undefined;
    const known = failureOf(model) ?? whyNothingCanDraw();
    if (known) return known;
    const mark = markOf(model.file);
    await clearWhatAKilledProcessLeft();
    await removeStillsOfTheFirstMaker();
    try {
      await draw(model);
      await forgetFailure(model.sha256);
      return undefined;
    } catch (error) {
      if (error instanceof WorkerToldToStop) return "the drawing was stopped before it ended";
      const why = reasonOf(error);
      await keepInFolder(failureFile(model.sha256), (path) => writeFile(path, JSON.stringify({ why, model: mark })));
      return why;
    }
  } finally {
    await held.release();
  }
}
