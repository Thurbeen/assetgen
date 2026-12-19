import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import Type, { type Static } from "typebox";
import { envVar, usableRoot } from "../../compat.ts";
import { JobFailure } from "../../runner/transport.ts";
import { Sha256 } from "../../schema/common.ts";
import { sha256OfFile } from "../../verify.ts";

const LARGEST_INPUT_SIDE = 4096;
const STALLED_AFTER_MS = 60_000;

export const ModelSpec = Type.Object(
  {
    name: Type.String({ description: "the repository and file the weights come from" }),
    url: Type.String({ description: "where the ONNX file is downloaded from; it names the revision" }),
    revision: Type.String({ description: "the revision of the repository the file is pinned to" }),
    sha256: Sha256,
    size: Type.Integer({
      minimum: 1,
      maximum: LARGEST_INPUT_SIDE,
      description: "the width and height in pixels of the model's input and output",
    }),
  },
  { additionalProperties: false },
);

export type ModelSpec = Static<typeof ModelSpec>;

const BIREFNET_REVISION = "534d3c82d3bb8b2f0867db6dfbc3a525b8e42f67";

const BIREFNET_SIZE = 1024;

const birefnet = (file: string, sha256: string): ModelSpec => ({
  name: `onnx-community/BiRefNet-ONNX/${file}`,
  url: `https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/${BIREFNET_REVISION}/${file}`,
  revision: BIREFNET_REVISION,
  sha256,
  size: BIREFNET_SIZE,
});

export const BIREFNET = birefnet("onnx/model.onnx", "58f621f00f5d756097615970a88a791584600dcf7c45b18a0a6267535a1ebd3c");

export const BIREFNET_HALF_PRECISION = birefnet(
  "onnx/model_fp16.onnx",
  "3654c741eb80bd926ada8fed1713b506ccf8d30eb1f6487e87eb9f234f33df09",
);

export function modelCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const cache =
    envVar(env, "CACHE") || usableRoot(join(env["XDG_CACHE_HOME"] || join(homedir(), ".cache"), "assetsmith"));
  return join(cache, "models");
}

async function fetchInto(spec: ModelSpec, path: string, stalled: AbortSignal, byteArrived: () => void) {
  let response: Response;
  try {
    response = await fetch(spec.url, { signal: stalled });
  } catch (error) {
    const cause = (error as Error).cause;
    throw new JobFailure(
      `cannot download the model ${spec.url}: ${cause instanceof Error ? cause.message : (error as Error).message}`,
    );
  }
  if (!response.ok || !response.body)
    throw new JobFailure(`cannot download the model ${spec.url}: the server answered ${response.status}`);
  const temporary = `${path}.${process.pid}.tmp`;
  const hash = createHash("sha256");
  const file = await open(temporary, "w");
  try {
    for await (const chunk of response.body) {
      byteArrived();
      hash.update(chunk);
      await file.write(chunk);
    }
    await file.sync();
    const actual = hash.digest("hex");
    if (actual !== spec.sha256)
      throw new JobFailure(
        `${spec.url} is not the pinned model: its sha256 is ${actual}, the model is pinned to ${spec.sha256}`,
      );
    renameSync(temporary, path);
  } catch (error) {
    if (error instanceof JobFailure) throw error;
    throw new JobFailure(`the download of the model ${spec.url} stopped: ${(error as Error).message}`);
  } finally {
    await file.close();
    rmSync(temporary, { force: true });
  }
}

async function download(spec: ModelSpec, path: string) {
  const stalled = new AbortController();
  const stallTimer = setTimeout(
    () => stalled.abort(new Error(`no byte arrived for ${STALLED_AFTER_MS / 1000} s`)),
    STALLED_AFTER_MS,
  );
  try {
    await fetchInto(spec, path, stalled.signal, () => stallTimer.refresh());
  } finally {
    clearTimeout(stallTimer);
    stalled.abort();
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function removeDownloadsLeftByDeadProcesses(dir: string, file: string) {
  for (const name of readdirSync(dir)) {
    const pid =
      name.startsWith(`${file}.`) && name.endsWith(".tmp")
        ? Number(name.slice(file.length + 1, -".tmp".length))
        : Number.NaN;
    if (Number.isInteger(pid) && !isAlive(pid)) rmSync(join(dir, name), { force: true });
  }
}

export async function cachedModel(spec: ModelSpec): Promise<string> {
  const dir = modelCacheDir();
  const path = join(dir, `${spec.sha256}.onnx`);
  if (existsSync(path) && (await sha256OfFile(path)) === spec.sha256) return path;
  mkdirSync(dir, { recursive: true });
  removeDownloadsLeftByDeadProcesses(dir, `${spec.sha256}.onnx`);
  await download(spec, path);
  return path;
}
