import { isFailed, type PlacedIn, rowsOf, type StandingReport } from "./standing.ts";
import type { Step } from "./steps.ts";

type Row = PlacedIn<StandingReport>;
type Kind = "2d" | "3d";
type Assets = Map<string, Row["run"][]>;

const NAMED_IN_A_STOP = /^replaced by (\S+?)[,:;.]?(?:\s|$)/i;

const stagesOf = ({ steps }: Row["run"]) => steps.filter(({ kind }) => kind === "stage");
const kindMade = ({ outputs }: Step): Kind => (outputs.some(({ media }) => media === "model") ? "3d" : "2d");
const isMade = ({ state, outputs }: Step) => state === "done" && outputs.length > 0;

function kindsOf(runs: Row["run"][]): Map<string, Kind> {
  const kinds = new Map<string, Kind>();
  for (const step of runs.flatMap(stagesOf))
    if (isMade(step) && kinds.get(step.stage) !== "3d") kinds.set(step.stage, kindMade(step));
  return kinds;
}

function replacementOf({ asset, run, step }: Row, assets: Assets, kinds: Map<string, Kind>): string | undefined {
  const failed = stagesOf(run).find(({ stage }) => stage === step.stage);
  const failedAt = failed?.ended_at;
  if (failedAt === undefined) return undefined;
  const since = (assets.get(asset) ?? [])
    .filter((other) => other.batch !== run.batch)
    .flatMap((other) => stagesOf(other).map((made) => ({ batch: other.batch, made })))
    .filter(({ made }) => isMade(made) && made.ended_at !== undefined && made.ended_at > failedAt);
  const missing = stagesOf(run).filter((each) => each === failed || each.state !== "done");
  const isMadeSince = (stage: string) => {
    const kind = kinds.get(stage);
    const wanted = missing.filter((each) => kinds.get(each.stage) === kind).length;
    return kind !== undefined && since.filter(({ made }) => kindMade(made) === kind).length >= wanted;
  };
  if (!missing.every(({ stage }) => isMadeSince(stage))) return undefined;
  return since.findLast(({ made }) => kindMade(made) === kinds.get(step.stage))?.batch;
}

const hasWorkLeft = (run: Row["run"]) => stagesOf(run).some(({ state }) => state !== "done");

export type Successor = { replaced_by?: string; redone_by?: string };

export function successorsOf(report: StandingReport): Map<string, Successor> {
  const assets: Assets = new Map(report.assets.map(({ id, runs }) => [id, runs]));
  const runs = [...assets.values()].flat();
  const names = new Set(runs.map(({ batch }) => batch));
  const kinds = kindsOf(runs);
  const rows = rowsOf(report);
  const successors = new Map<string, Successor>();
  for (const [batch, failed] of Map.groupBy(
    rows.filter((row) => isFailed(rows, row)),
    ({ run }) => run.batch,
  )) {
    const failedAssets = new Set(failed.map(({ asset }) => asset));
    const isUnfinished = report.assets.some(
      ({ id, runs }) => !failedAssets.has(id) && runs.some((run) => run.batch === batch && hasWorkLeft(run)),
    );
    if (isUnfinished) continue;
    const replacements = failed.map((row) => replacementOf(row, assets, kinds));
    if (replacements[0] !== undefined && replacements.every(Boolean))
      successors.set(batch, { redone_by: replacements[0] });
  }
  for (const { batch, stop = "" } of runs) {
    const named = NAMED_IN_A_STOP.exec(stop)?.[1];
    if (named !== undefined && named !== batch && names.has(named)) successors.set(batch, { replaced_by: named });
  }
  return successors;
}
