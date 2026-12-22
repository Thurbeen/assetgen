import { doorsOf, doorsPanel } from "./capabilities.ts";
import { ICONS, type IconKey } from "./icons.ts";
import { type Concern, type Place, type Stage, STEP_KIND_LABELS } from "./pipeline.ts";

export type StagePanelContext = {
  stages: Stage[];
  places: Record<string, string>;
  hrefs: Record<Concern, string>;
  project?: string;
  pills: Partial<Record<Concern, string>>;
  status: string;
  editable: boolean;
  here: string;
  now: string;
};

type Card = {
  id: string;
  concern: Concern;
  icon: IconKey;
  question: string;
  value: string;
  shown: string;
  note: string;
};

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const ic = (key: IconKey) => `<svg class="ic sm" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;
const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const DECIDERS: Record<string, string> = { owner: "Owner", editor: "Editor", agent: "Agent" };
const STORAGE: Record<string, [string, string]> = {
  store: ["Project store", "The synced store: small files that are reviewed and kept."],
  bulk: ["Bulk folder", "Large tries and intermediates, kept out of the synced store."],
};
const PLACE_NOTES: Record<Place, string> = {
  "local-gpu": "Only one GPU stage runs at a time on the local card, so jobs queue.",
  "rented-gpu": "A rented GPU, started for the batch and deleted after. Nothing is rented while rentals are off.",
  "local-cpu": "This machine, no GPU. Runs beside a GPU stage.",
  any: "Wherever a worker is free first.",
};
const CONCERN_LABELS: Record<Concern, string> = {
  "step-kinds": "Step kinds",
  compute: "Compute",
  gates: "Gates",
  storage: "Storage",
  limits: "Limits and routing",
};

const flow = (stage: Stage) =>
  `${stage.input ? ` Takes in ${stage.input}.` : ""}${stage.output ? ` Hands on ${stage.output}.` : ""}`;

function cards(stage: Stage, context: StagePanelContext): Card[] {
  const gate = stage.kind === "gate";
  const at = context.stages.indexOf(stage);
  const nextGate = context.stages.slice(at + 1).find((s) => s.kind === "gate");
  const kind = stage.step_kind ? capitalised(STEP_KIND_LABELS[stage.step_kind]) : gate ? "Gate" : "Any step";
  const place = stage.place ?? "";
  const decides = stage.decides ?? "owner";
  const [storeLabel, storeNote] = STORAGE[stage.storage ?? ""] ?? [
    "Project store",
    "No storage is set, so the runner's default holds the files.",
  ];
  return [
    {
      id: "step-kind",
      concern: "step-kinds",
      icon: "runs",
      question: "What it does",
      value: stage.step_kind ?? "",
      shown: kind,
      note: `${gate ? "A gate: it guards" : "Runs the steps"} ${stage.steps.join(", ") || "none yet"}.${flow(stage)}`,
    },
    {
      id: "compute",
      concern: "compute",
      icon: "gpu",
      question: "Where it runs",
      value: gate ? "" : place,
      shown: gate ? "No compute" : capitalised(context.places[place] ?? "Any machine"),
      note: gate
        ? "A gate runs nothing. Assets wait here until the decision is recorded."
        : `${stage.gpu ? `Pinned to GPU ${stage.gpu}. ` : ""}${PLACE_NOTES[stage.place ?? "any"]}`,
    },
    {
      id: "gate",
      concern: "gates",
      icon: "approve",
      question: "Who decides",
      value: gate ? decides : "",
      shown: gate ? (DECIDERS[decides] ?? decides) : "Nobody stops it",
      note: gate
        ? `${decides === "agent" ? "An agent decides, so no person is asked." : "A person decides."}${stage.reviews ? ` They look at ${stage.reviews}.` : ""}`
        : nextGate
          ? `Assets flow on by themselves. The next gate is ${nextGate.label}.`
          : "Assets flow on by themselves. No gate follows this stage.",
    },
    {
      id: "storage",
      concern: "storage",
      icon: "storage",
      question: "Where it lands",
      value: gate ? "" : (stage.storage ?? ""),
      shown: gate ? "Its decisions" : storeLabel,
      note: gate ? "Each decision names the files it approved by hash, so a changed file voids it." : storeNote,
    },
  ];
}

const card = (c: Card, context: StagePanelContext) =>
  `<div class="stage-answer" data-card="${c.id}" data-value="${esc(c.value)}" title="${esc(c.note)}"><span class="stage-answer-q">${ic(c.icon)} ${esc(c.question)}</span>${context.pills[c.concern] ?? `<span class="stage-answer-v">${esc(c.shown)}</span>`}<p class="sr-only">${esc(c.note)}</p></div>`;

const saveRow = (context: StagePanelContext) =>
  `<div class="stage-save">${
    context.status ||
    (context.editable
      ? `<button type="button" class="btn" disabled>Nothing to save yet</button>`
      : `<p class="note">Read-only: this store is not a runner store.</p>`)
  }</div>`;

const settingsLinks = (context: StagePanelContext) =>
  `<p class="stage-settings note">Change in Settings: ${(Object.keys(CONCERN_LABELS) as Concern[])
    .map((c) => `<a href="${esc(context.hrefs[c])}" data-nav data-concern="${c}">${esc(CONCERN_LABELS[c])}</a>`)
    .join(" · ")}</p>`;

function limits(stage: Stage): [string, string][] {
  if (stage.kind === "gate")
    return [
      ["guards", stage.steps.join(", ") || "none"],
      ["decides", stage.decides ?? "owner"],
      ["on pass", stage.on_pass ?? "next"],
      ["on fail", stage.on_fail ?? "runner default"],
    ];
  const or = (value: number | string | undefined, fallback: string) => (value === undefined ? fallback : String(value));
  return [
    ["tries", or(stage.tries, "default")],
    ["keeps", or(stage.keep, "default")],
    ["at once", or(stage.parallel, "default")],
    ["timeout", stage.timeout_min === undefined ? "default" : `${stage.timeout_min} min`],
    ["cost cap", stage.cost_cap ? `$${stage.cost_cap} per asset` : "none"],
    ["on pass", or(stage.on_pass, "next")],
    ["on fail", or(stage.on_fail, "runner default")],
  ];
}

export function stagePanel(stage: Stage, context: StagePanelContext): string {
  const n = context.stages.indexOf(stage) + 1;
  const doors = doorsOf(["pipeline.show", "pipeline.save", "pipeline.board"], {
    project: context.project,
    file: `# stage ${stage.id} of the newest version\n${JSON.stringify(stage, null, 2)}`,
  });
  return `<section class="stage-panel panel" aria-label="Selected stage" data-stage="${esc(stage.id)}">
<div class="stage-panel-head"><div><p class="mono stage-panel-n">Stage ${n} of ${context.stages.length}${context.now ? ` · ${esc(context.now)}` : ""}</p><h2>${esc(stage.label)}</h2></div>
<button type="button" class="btn ghost" data-action="stage-close" aria-label="Close ${esc(stage.label)}">Close</button></div>
<div class="stage-answers">${cards(stage, context)
    .map((c) => card(c, context))
    .join("")}</div>
${context.here}
<details class="fold stage-limits-fold"><summary>Limits and routing</summary><div class="stage-limits">${limits(stage)
    .map(
      ([k, v]) => `<span class="stage-limit"><span class="note">${esc(k)}</span> <b class="mono">${esc(v)}</b></span>`,
    )
    .join("")}</div>${settingsLinks(context)}</details>
<details class="fold stage-agents-fold"><summary>For agents: file, command, route</summary>${doorsPanel(doors, "The same stage for an agent")}</details>
${saveRow(context)}
</section>`;
}
