import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stage, tempDir } from "../../core/test/runner/support.ts";
import type { Scope } from "../src/api.ts";
import type { AssetLine } from "../src/asset-line.ts";
import { assetSteps } from "../src/asset-versions.ts";
import { loadDashboard } from "../src/config.ts";
import { answer, type Side } from "./command-support.ts";
import { made, only, regenerate, roundsOf } from "./regenerate-support.ts";

export type Changed = { current: number | null; was: number | null; newer: number[]; state: string; by: string };
export type Row = {
  asset: string;
  types: string[];
  picture?: string;
  model?: string;
  still?: string;
  made_from?: string;
};
export type Shown = {
  kept_version?: { version: number };
  current: { path: string }[];
  rounds: { current: boolean; images: { path: string }[] }[];
  models: { path: string; current?: boolean }[];
};
export type Sheet = { cells: { round: string; stage: string; file: string }[] };
export type Runs = { assets: { id: string; picture?: string }[] };
export type Kept = { schema: number; assets: Record<string, Record<string, unknown>> };

export const DOCUMENT = join("_pipeline", "current.json");
export const EVENTS = join("_pipeline", "events.jsonl");
export const SECRET = "secret-for-current-tests";
export const CHAT = ["--session", "lamp-chat"];

export const drawn = { files: ["concept.png"], seed: 1, draws_from: ["seed"] };
export const modelled = { files: ["model.glb", "still.png"], seed: 1, draws_from: ["seed"] };
export const steps = () => [
  stage("picture", { params: drawn }),
  stage("shape", { needs: ["picture"], params: modelled, placement: "cpu" }),
];

export function fiveVersions(): Side {
  const at = made(["lantern", "anvil"], steps());
  for (let version = 2; version <= 5; version += 1)
    regenerate(at, "lantern", "--comment", `try ${version}`, "--new-seed");
  return at;
}

export function withAPerson(at: Side): Side {
  const secret = join(tempDir("current-secret"), "secret");
  writeFileSync(secret, SECRET);
  const config = JSON.parse(readFileSync(at.config, "utf8"));
  writeFileSync(
    at.config,
    JSON.stringify({ ...config, fleet: { command: ["fleet"], access: { secret_file: secret } } }),
  );
  return at;
}

export const keep = (at: Side, version: number, asset = "lantern") =>
  answer<Changed>(at, "asset", "current", asset, String(version), ...CHAT);
export const followNewest = (at: Side) => answer<Changed>(at, "asset", "current", "lantern", "--newest", ...CHAT);
export const documentOf = (at: Side) => JSON.parse(readFileSync(join(at.world.store, DOCUMENT), "utf8")) as Kept;
export const lineOf = (at: Side) => answer<AssetLine>(at, "asset", "versions", "lantern");
export const rowOf = (at: Side) => {
  const { assets } = answer<{ assets: Row[] }>(at, "asset", "list");
  return assets.find(({ asset }) => asset === "lantern") as Row;
};
export const outputsOf = (at: Side, version: number) =>
  roundsOf(at, version)
    .flatMap(({ stages }) => Object.values(stages))
    .flatMap((record) => Object.keys((record as unknown as { outputs: object }).outputs))
    .map((path) => `lantern/${path}`)
    .sort();
export const scopeOf = (at: Side): Scope => {
  const dashboard = loadDashboard(at.config, undefined);
  return { dashboard, config: dashboard.projects[0], env: at.world.env } as Scope;
};

export function readersOf(at: Side) {
  const inStore = (path: string | undefined) => path?.slice(at.world.store.length + 1);
  const { asset: _asset, types, picture, model, still, made_from } = rowOf(at);
  const shown = answer<Shown>(at, "run", "show", "lantern");
  const run = answer<Runs>(at, "run", "list").assets.find(({ id }) => id === "lantern");
  return {
    types,
    list: [picture, still, model].map(inStore).sort(),
    made_from: inStore(made_from),
    run_list: run?.picture,
    run_show: shown.models.filter(({ current }) => current).map(({ path }) => path),
    sheet: answer<Sheet>(at, "sheet", "asset", "lantern")
      .cells.map(({ file }) => inStore(file))
      .sort(),
    line: lineOf(at).versions.flatMap(({ version, current }) => (current ? [version] : [])),
    page: assetSteps(scopeOf(at), "lantern", undefined).version,
    regenerate: only(regenerate(at, "lantern", "--comment", "x", "--new-seed", "--dry-run").assets).from_version,
  };
}
