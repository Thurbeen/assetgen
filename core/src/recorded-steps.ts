import { type Place, placesOf } from "./paths.ts";
import { stepLabel } from "./runner/titles.ts";
import type { AssetSteps, Step } from "./steps.ts";

export type RecordedStep = { name: string; label: string; places: Place[]; asksTheOwner: boolean };

const firstTime = (steps: Step[]) =>
  Math.min(
    ...steps
      .map(({ started_at: startedAt, ended_at: endedAt }) => Date.parse(startedAt ?? endedAt ?? ""))
      .filter(Number.isFinite),
  );

export function recordedSteps(assets: AssetSteps[]): RecordedStep[] {
  const steps = assets.flatMap(({ runs }) => runs.flatMap((run) => run.steps));
  const asked = new Set(steps.flatMap(({ kind, gate, stage }) => (kind === "gate" && gate === "owner" ? [stage] : [])));
  const stages = Map.groupBy(
    steps.filter(({ kind }) => kind === "stage"),
    ({ stage }) => stage,
  );
  return [...stages]
    .map(([name, uses]) => ({ name, uses, first: firstTime(uses) }))
    .toSorted((a, b) => (a.first === b.first ? 0 : a.first - b.first))
    .map(({ name, uses }) => ({
      name,
      label: uses.findLast(({ label }) => label !== name)?.label ?? stepLabel(name),
      places: placesOf(uses),
      asksTheOwner: asked.has(name),
    }));
}
