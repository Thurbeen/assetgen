import { placeOf } from "./bulk.ts";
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

const isRefused = (run: Row["run"], { stage, refused }: Step) =>
  refused === true || run.steps.some((step) => step.kind === "gate" && step.stage === stage && step.state === "failed");

const stepsLeft = (run: Row["run"]) => stagesOf(run).filter((step) => step.state !== "done" || isRefused(run, step));

const latestOf = (times: (string | undefined)[]) =>
  times
    .flatMap((time) => time ?? [])
    .toSorted()
    .at(-1);

type Work = { asset: string; run: Row["run"]; left: Step[] };
type Made = { batch: string; kind: Kind; path: string };

function madeSince({ asset, run }: Work, since: string, assets: Assets, store: string): Made[] {
  const made = (assets.get(asset) ?? [])
    .filter(({ batch }) => batch !== run.batch)
    .flatMap((other) =>
      stagesOf(other)
        .filter((step) => isMade(step) && !isRefused(other, step))
        .filter(({ ended_at }) => ended_at !== undefined && ended_at > since)
        .filter(({ outputs }) => outputs.every(({ path }) => placeOf(store, path) !== "missing"))
        .map((step) => ({ batch: other.batch, kind: kindMade(step), path: step.outputs[0]?.path ?? "" })),
    );
  return [...new Map(made.map((each) => [each.path, each])).values()];
}

function redoneIn(work: Work, made: Made[], kinds: Map<string, Kind>): string[] | undefined {
  const needed = Map.groupBy(work.left, ({ stage }) => kinds.get(stage));
  const batches: string[] = [];
  for (const [kind, steps] of needed) {
    const newest = made.filter((each) => each.kind === kind).slice(-steps.length);
    if (kind === undefined || newest.length < steps.length) return undefined;
    batches.push(...newest.map(({ batch }) => batch));
  }
  return batches;
}

export type Successor = { replaced_by?: string; redone_by?: string[] };

export function successorsOf(report: StandingReport, store: string): Map<string, Successor> {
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
    const failedAt = latestOf(failed.flatMap(({ run }) => stepsLeft(run).map(({ ended_at }) => ended_at)));
    const unfinished = report.assets.flatMap(({ id, runs }) =>
      runs
        .filter((run) => run.batch === batch)
        .map((run) => ({ asset: id, run, left: stepsLeft(run) }))
        .filter(({ left }) => left.length > 0),
    );
    const redone = unfinished.map((work) => {
      const since = latestOf(work.left.map(({ ended_at }) => ended_at)) ?? failedAt;
      return since === undefined ? undefined : redoneIn(work, madeSince(work, since, assets, store), kinds);
    });
    if (redone.length && redone.every((batches) => batches !== undefined))
      successors.set(batch, { redone_by: [...new Set(redone.flat())] });
  }
  for (const { batch, stop = "" } of runs) {
    const named = NAMED_IN_A_STOP.exec(stop)?.[1];
    if (named !== undefined && named !== batch && names.has(named)) successors.set(batch, { replaced_by: named });
  }
  return successors;
}
