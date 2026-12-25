import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { newFileIn } from "./bulk.ts";
import { parseBatch } from "./documents.ts";
import { inspectImage } from "./references/images.ts";
import { sha256Of } from "./references/library.ts";
import { writeFileAtomic } from "./runner/files.ts";
import { ADDED_MODEL_STAGE } from "./result-type.ts";
import { loadManifest } from "./runner/plan.ts";
import { assertRunnerStore, nextBatchName, readQueue, Refusal } from "./runner/queue.ts";
import type { Batch, BatchState } from "./runner/schema.ts";
import { NAME_PATTERN } from "./schema/common.ts";
import type { PinnedFile } from "./workers/klein/style.ts";

const ASSET_NAME = new RegExp(NAME_PATTERN);
const WORKER = "added-model";
const PICTURES = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const GLB_MAGIC = "glTF";
const JSON_CHUNK = "JSON";
const HEADER_BYTES = 20;
const NEEDS_A_DECODER = new Set(["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_texture_basisu"]);

type Uri = { uri?: string };
type Gltf = { meshes?: unknown[]; buffers?: Uri[]; images?: Uri[]; extensionsRequired?: string[] };

function gltfOf(bytes: Buffer): Gltf | undefined {
  if (bytes.length < HEADER_BYTES || bytes.toString("latin1", 0, 4) !== GLB_MAGIC) return undefined;
  if (bytes.readUInt32LE(8) !== bytes.length || bytes.toString("latin1", 16, 20) !== JSON_CHUNK) return undefined;
  try {
    return JSON.parse(bytes.toString("utf8", HEADER_BYTES, HEADER_BYTES + bytes.readUInt32LE(12))) as Gltf;
  } catch {
    return undefined;
  }
}

const isOutside = ({ uri }: Uri) => uri !== undefined && !uri.startsWith("data:");

export function modelProblem(bytes: Buffer): string | undefined {
  const gltf = gltfOf(bytes);
  if (!gltf) return "is not a .glb model, or it is cut short";
  if (!gltf.meshes?.length) return "holds no mesh";
  if ([...(gltf.buffers ?? []), ...(gltf.images ?? [])].some(isOutside))
    return "names files beside it: export it as one .glb with everything inside";
  const packed = gltf.extensionsRequired?.find((name) => NEEDS_A_DECODER.has(name));
  return packed ? `is packed with ${packed}, which the viewer cannot open: export it without` : undefined;
}

function bytesOf(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new Refusal(`cannot read the file ${path}: ${(error as Error).message}`);
  }
}

type Copy = { file: string; bytes: Buffer };
type Pinned = { pin: PinnedFile; copies: Copy[] };

function copied(path: string, bytes: Buffer): Pinned {
  const sha256 = sha256Of(bytes);
  const file = `references/${sha256.slice(0, 16)}${extname(path).toLowerCase()}`;
  return { pin: { file, sha256 }, copies: [{ file, bytes }] };
}

function modelAt(path: string): Pinned {
  const bytes = bytesOf(path);
  const problem = extname(path).toLowerCase() === ".glb" ? modelProblem(bytes) : "is not a .glb model";
  if (problem) throw new Refusal(`${basename(path)} ${problem}`);
  return copied(path, bytes);
}

async function pictureAt(path: string): Promise<Pinned> {
  const bytes = bytesOf(path);
  const isUsable =
    PICTURES.has(extname(path).toLowerCase()) &&
    (await inspectImage(bytes).then(
      () => true,
      () => false,
    ));
  if (!isUsable) throw new Refusal(`${basename(path)} is not a usable PNG, JPEG or WebP`);
  return copied(path, bytes);
}

async function linkedPicture(picture: string | PinnedFile): Promise<Record<string, Pinned>> {
  const isInStore = typeof picture !== "string";
  const extension = extname(isInStore ? picture.file : picture).toLowerCase();
  return { [`picture${extension}`]: isInStore ? { pin: picture, copies: [] } : await pictureAt(picture) };
}

const WILL_RUN = new Set<BatchState>(["queued", "running", "waiting"]);

function refuseTheSameFiles(store: string, asset: string, given: Record<string, Pinned>) {
  const added = Object.entries(given).filter(([input]) => !input.startsWith("picture."));
  const isSame = (sha256Of: (input: string) => string | undefined) =>
    added.every(([input, { pin }]) => sha256Of(input) === pin.sha256);
  const made = Object.entries(loadManifest(store, asset)?.rounds ?? {}).find(([, { stages }]) =>
    isSame((input) => stages[ADDED_MODEL_STAGE]?.inputs?.[input]),
  );
  if (made) throw new Refusal(`this model and its render are already round ${made[0]} of ${asset}`);
  const waiting = readQueue(store).find(({ batch, state }) => {
    if (!WILL_RUN.has(state)) return false;
    const pins = batch.assets.find(({ id }) => id === asset)?.inputs?.[ADDED_MODEL_STAGE];
    return isSame((input) => pins?.[input]?.sha256);
  });
  if (waiting) throw new Refusal(`this model and its render are already queued for ${asset}: ${waiting.batch.name}`);
}

export type FinishedModel = {
  asset: string;
  kind: string;
  project: string;
  model: string;
  still: string;
  picture?: string | PinnedFile;
  madeWith?: string | undefined;
  licence?: string | undefined;
};

export async function addedModelBatch(
  store: string,
  { asset, kind, project, model, still, picture, madeWith, licence }: FinishedModel,
): Promise<{ batch: Batch; keepFiles: () => void }> {
  assertRunnerStore(store);
  if (!ASSET_NAME.test(asset))
    throw new Refusal(
      `${asset} is not an asset name: use letters, digits, ".", "_", "+" and "-", and start with a letter or a digit`,
    );
  const given: Record<string, Pinned> = {
    "model.glb": modelAt(model),
    [`still${extname(still).toLowerCase()}`]: await pictureAt(still),
    ...(picture === undefined ? {} : await linkedPicture(picture)),
  };
  refuseTheSameFiles(store, asset, given);
  const name = nextBatchName(store, "model");
  const batch = parseBatch(
    {
      version: 2,
      name,
      project,
      round: name,
      workers: {
        [WORKER]: {
          transport: { kind: "in-process", stage: WORKER },
          tool: { name: WORKER, version: "1.0.0" },
          image: null,
          variants: { default: { min_vram_mib: 0 } },
        },
      },
      stages: [
        {
          stage: ADDED_MODEL_STAGE,
          worker: WORKER,
          needs: [],
          params: {},
          gate: "owner",
          placement: "cpu",
          origin: { made: "outside", ...(madeWith ? { with: madeWith } : {}), ...(licence ? { licence } : {}) },
        },
      ],
      assets: [
        {
          id: asset,
          kind,
          params: {},
          inputs: {
            [ADDED_MODEL_STAGE]: Object.fromEntries(Object.entries(given).map(([input, { pin }]) => [input, pin])),
          },
        },
      ],
    },
    "the finished model",
  );
  const keepFiles = () => {
    for (const { file, bytes } of Object.values(given).flatMap(({ copies }) => copies))
      writeFileAtomic(newFileIn(store, `${asset}/${file}`), bytes);
  };
  return { batch, keepFiles };
}
