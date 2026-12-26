import { statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { WILL_RUN } from "./queued-work.ts";
import { PREVIEW_STAGE } from "./designs.ts";
import { parseBatch } from "./documents.ts";
import { bytesOf, copied, keepCopies, type Pinned, pinsOf } from "./pinned-copies.ts";
import { own } from "./runner/files.ts";
import { jobKey } from "./runner/key.ts";
import { batchToRerun, producedToStartFrom, type RerunSource } from "./runner/local.ts";
import { assertAssetName } from "./runner/names.ts";
import { fileWithinRound, isProduced, loadManifest } from "./runner/plan.ts";
import { assertRunnerStore, nextBatchName, readQueue, Refusal } from "./runner/queue.ts";
import { type Batch, INPUT_PATTERN } from "./runner/schema.ts";
import { GATE_2_STAGE, SHAPE_STAGE, TEXTURE_STAGE, WINNER_STAGE } from "./seeds.ts";

export const OWN_STEP = "own-step";

const SETTING_PREFIX = "THURCAST_SET_";
const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const READ_BY_THE_RUNNER = new Set(["command", "redo_comments", "variant", "adapter"]);
const NAMES_WITH_THEIR_OWN_RULES = new Set([
  PREVIEW_STAGE,
  "concept",
  "views",
  GATE_2_STAGE,
  SHAPE_STAGE,
  WINNER_STAGE,
  TEXTURE_STAGE,
]);
const INPUT_NAME = new RegExp(INPUT_PATTERN);
const ANY_VRAM_MIB = 1;

export const canBeAnInput = (file: string) => INPUT_NAME.test(file);

type Params = Record<string, unknown>;
type Places = { in: string; out: string };

export function commandOf({ command }: Params, places: Places): string[] {
  if (!Array.isArray(command) || command.length === 0 || !command.every((word) => typeof word === "string"))
    throw new Refusal("the command of the step is not a list of words");
  return command.map((word: string) => word.replaceAll("{in}", () => places.in).replaceAll("{out}", () => places.out));
}

export const settingsOf = (params: Params): Record<string, string> =>
  Object.fromEntries(
    Object.entries(params)
      .filter(([name]) => !READ_BY_THE_RUNNER.has(name))
      .map(([name, value]) => [SETTING_PREFIX + name, typeof value === "string" ? value : JSON.stringify(value)]),
  );

const slugOf = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

function stageNamed(name: string): string {
  const stage = slugOf(name);
  if (!stage) throw new Refusal(`the step name ${name} needs a letter or a digit`);
  if (NAMES_WITH_THEIR_OWN_RULES.has(stage))
    throw new Refusal(`${stage} is a stage with rules of its own: give the step another name that says what it does`);
  return stage;
}

function assertSettings(settings: Params) {
  for (const name of Object.keys(settings)) {
    if (READ_BY_THE_RUNNER.has(name))
      throw new Refusal(`--set ${name}: the runner reads ${name} itself, use another key`);
    if (!SETTING_NAME.test(name))
      throw new Refusal(`--set ${name}: a key holds letters, digits and "_", and does not start with a digit`);
  }
}

function isFileHere(word: string): boolean {
  try {
    return statSync(word).isFile();
  } catch {
    return false;
  }
}

function assertRunsFromAnyFolder([program = "", ...rest]: string[]) {
  const words = program.includes("/") ? [program, ...rest] : rest;
  const relative = words.find((word) => !isAbsolute(word) && isFileHere(word));
  if (relative)
    throw new Refusal(`the command names ${relative} from this folder, and it runs in another one: give its full path`);
}

function resultsOf(store: string, asset: string, step: string): Record<string, Pinned> {
  const isAStage = Object.values(loadManifest(store, asset)?.rounds ?? {}).some(({ stages }) => own(stages, step));
  const stage = isAStage ? step : slugOf(step) || step;
  const { record } = producedToStartFrom(store, { asset, stage });
  return Object.fromEntries(
    Object.entries(record.outputs).map(([file, sha256]) => [
      `${stage}/${fileWithinRound(file)}`,
      { pin: { file, sha256 }, copies: [] },
    ]),
  );
}

function addedFiles(paths: string[]): Record<string, Pinned> {
  const files: Record<string, Pinned> = {};
  for (const path of paths) {
    const name = basename(path);
    if (!canBeAnInput(name))
      throw new Refusal(`${name} cannot be an input: name it with letters, digits, ".", "_" and "-"`);
    if (own(files, name)) throw new Refusal(`two inputs are named ${name}: rename one`);
    files[name] = copied(path, bytesOf(path));
  }
  return files;
}

function keyOf(batch: Batch, asset: string): string | undefined {
  const definition = batch.stages[0];
  const spec = batch.assets.find(({ id }) => id === asset);
  const worker = definition && own(batch.workers, definition.worker);
  if (!spec || worker?.transport.kind !== "in-process" || worker.transport.stage !== OWN_STEP) return undefined;
  const { stage, params } = definition as Batch["stages"][number];
  const pins = own(spec.inputs ?? {}, stage) ?? {};
  return jobKey({
    stage,
    asset,
    inputs: Object.fromEntries(Object.entries(pins).map(([name, { sha256 }]) => [name, sha256])),
    params: { ...params, ...own(spec.params, stage) },
    tool: worker.tool,
    image: worker.image,
  });
}

export const rerunsAnOwnStep = (store: string, source: RerunSource): boolean =>
  keyOf(batchToRerun(store, source), source.asset) !== undefined;

function refuseTheSameStep(store: string, batch: Batch, { asset, name }: OwnStep) {
  const key = keyOf(batch, asset);
  const made = Object.entries(loadManifest(store, asset)?.rounds ?? {}).find(([, { stages }]) =>
    Object.values(stages).some((record) => record.job_key === key && isProduced(record)),
  );
  if (made)
    throw new Refusal(
      `${name} of ${asset} already ran like this, in round ${made[0]}: change a --set value or an input, or give the new --tool version when the program changed`,
    );
  const waiting = readQueue(store).find((entry) => WILL_RUN.has(entry.state) && keyOf(entry.batch, asset) === key);
  if (waiting) throw new Refusal(`${name} of ${asset} is already queued like this, in batch ${waiting.batch.name}`);
}

export type OwnStep = {
  asset: string;
  kind: string;
  project: string;
  name: string;
  title?: string;
  tool: { name: string; version: string };
  from?: string;
  inputs: string[];
  settings: Params;
  onTheGpu: boolean;
  command: string[];
};

export function ownStepBatch(store: string, step: OwnStep): { batch: Batch; stage: string; keepFiles: () => void } {
  assertRunnerStore(store);
  const { asset, kind, project, name, title, tool, from, inputs, settings, onTheGpu, command } = step;
  assertAssetName(asset);
  const stage = stageNamed(name);
  assertSettings(settings);
  assertRunsFromAnyFolder(command);
  const added = addedFiles(inputs);
  const results = from === undefined ? {} : resultsOf(store, asset, from);
  const clash = Object.keys(added).find((file) => Object.keys(results).some((path) => path.startsWith(`${file}/`)));
  if (clash) throw new Refusal(`the input ${clash} has the name of the step it comes with: rename the file`);
  const given = { ...results, ...added };
  const batchName = nextBatchName(store, "step");
  const batch = parseBatch(
    {
      version: 2,
      name: batchName,
      ...(title ? { title } : {}),
      project,
      round: batchName,
      workers: {
        [OWN_STEP]: {
          transport: { kind: "in-process", stage: OWN_STEP },
          tool,
          image: null,
          variants: { default: { min_vram_mib: onTheGpu ? ANY_VRAM_MIB : 0 } },
        },
      },
      stages: [
        {
          stage,
          label: name,
          worker: OWN_STEP,
          needs: [],
          params: { command, ...settings },
          gate: "owner",
          placement: onTheGpu ? "local" : "cpu",
        },
      ],
      assets: [{ id: asset, kind, params: {}, inputs: { [stage]: pinsOf(given) } }],
    },
    "the step",
  );
  refuseTheSameStep(store, batch, step);
  return { batch, stage, keepFiles: () => keepCopies(store, asset, given) };
}
