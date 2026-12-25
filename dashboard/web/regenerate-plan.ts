import { valueText } from "./asset-steps.ts";
import { usd } from "./estimate.ts";
import { esc } from "./labels.ts";

type Does = "runs" | "kept" | "stays" | "waits" | "cannot";
type Place = "cpu" | "local" | "auto" | "rented";
export type PlannedStep = {
  step: string;
  label: string;
  does: Does;
  reason?: string;
  changes: { key: string; old?: unknown; new?: unknown }[];
  settings: Record<string, unknown>;
  place?: Place;
};
export type PlannedAsset = { asset: string; version: number; from_version: number; steps: PlannedStep[] };
type Cost = {
  rentals: { stages: string[]; projected_cost: number; max_cost: number | null }[];
  unpriced: string[];
  projected_cost: number;
  spent: number;
  ceiling: number | null;
  agent_cap: number;
  rentals_on: boolean;
  problems: string[];
};
export type Plan = { assets: PlannedAsset[]; costs: Cost[] };

const SAYS: Record<Does, string> = {
  runs: "runs again",
  kept: "kept",
  stays: "not part of it",
  waits: "waits",
  cannot: "cannot be repeated",
};
const PLACES: Record<Place, string> = {
  cpu: "This computer",
  local: "This computer",
  auto: "This computer, or a rented GPU",
  rented: "Rented GPU",
};

const hasAStepAt = ({ assets }: Plan, place: Place) =>
  assets.some(({ steps }) => steps.some((step) => step.place === place));
export const rents = (plan: Plan) => plan.costs.length > 0 || hasAStepAt(plan, "rented");
export const mayRent = (plan: Plan) => hasAStepAt(plan, "auto");

function stepRow({ step, label, does, reason, changes, place }: PlannedStep): string {
  const changed = changes.map(
    ({ key, old, new: now }) =>
      `<small><span class="mono">${esc(key)}</span>: ${esc(valueText(old))} → ${esc(valueText(now))}</small>`,
  );
  const facts = does === "runs" ? changed.join("") || "<small>same settings</small>" : "";
  const why = does !== "runs" && reason ? `<small>${esc(reason)}</small>` : "";
  return `<li data-step="${esc(step)}" data-does="${does}"><b>${esc(label)}</b><span>${SAYS[does]}</span>${place ? `<small>${PLACES[place]}</small>` : ""}${facts}${why}</li>`;
}

const stepList = ({ steps }: PlannedAsset) => `<ul class="regenerate-steps">${steps.map(stepRow).join("")}</ul>`;

function limitsOf(costs: Cost[]): string {
  const [{ spent, ceiling, agent_cap, rentals_on }] = costs as [Cost];
  const batchLimits = costs.flatMap(({ rentals }) => rentals.flatMap(({ max_cost }) => max_cost ?? []));
  return [
    batchLimits.length
      ? `at most ${batchLimits.map(usd).join(" + ")} for this version`
      : "no limit of its own for this version",
    `${usd(spent)} spent${ceiling === null ? ", no ceiling set" : ` of a ${usd(ceiling)} ceiling`}`,
    `${usd(agent_cap)} a machine when an agent starts it`,
    `renting is ${rentals_on ? "on" : "off"}`,
  ].join(" · ");
}

const HELD_WHEN = {
  queued: "It will be queued on hold.",
  asked: "When your agent starts it, it is queued on hold.",
};
export type When = keyof typeof HELD_WHEN;

function costOf(plan: Plan, when: When): string {
  const { costs } = plan;
  if (!rents(plan))
    return mayRent(plan)
      ? `<p class="regenerate-cost">A step may take a rented GPU. Start a run shows its cost before anything is rented.</p>`
      : `<p class="regenerate-cost">No GPU is rented: nothing is billed.</p>`;
  const isUnknown = costs.some(({ unpriced }) => unpriced.length > 0);
  const total = costs.reduce((sum, { projected_cost }) => sum + projected_cost, 0);
  const problems = [...new Set(costs.flatMap((cost) => cost.problems))];
  return `<p class="regenerate-cost"><b>Rented GPU: ${isUnknown ? "the cost is not known" : `about ${usd(total)} expected`}</b></p>
    <p class="regenerate-hold">${HELD_WHEN[when]} Nothing is rented until you release it on the Activity page and start a run.</p>
    ${costs.length ? `<p class="note">Limits: ${limitsOf(costs)}.</p>` : ""}
    ${problems.map((problem) => `<p class="note">${esc(problem)}</p>`).join("")}`;
}

export function planView(plan: Plan, when: When): string {
  const { assets } = plan;
  const [only] = assets;
  const steps =
    assets.length === 1 && only
      ? stepList(only)
      : assets
          .map(
            (each) =>
              `<details><summary>${esc(each.asset)} <span class="note">Version ${each.version}, from Version ${each.from_version}</span></summary>${stepList(each)}</details>`,
          )
          .join("");
  return assets.length === 1 ? `${steps}${costOf(plan, when)}` : `${costOf(plan, when)}${steps}`;
}
