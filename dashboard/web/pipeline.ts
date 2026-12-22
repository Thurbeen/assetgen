import { type Doors, doorsOf, doorsPanel } from "./capabilities.ts";
import { ICONS, type IconKey, type StepKind, STAGE_ICONS, stageIcon } from "./icons.ts";

export type StageKind = "run" | "gate" | "agent";
export type Place = "local-gpu" | "rented-gpu" | "local-cpu" | "any";

export type Stage = {
  id: string;
  label: string;
  kind: StageKind;
  steps: string[];
  step_kind?: StepKind;
  place?: Place;
  gpu?: string;
  account?: string;
  storage?: "store" | "bulk";
  worker?: string;
  model?: string;
  decides?: "owner" | "editor" | "agent";
  reviews?: string;
  input?: string;
  output?: string;
  tries?: number;
  keep?: number;
  parallel?: number;
  timeout_min?: number;
  cost_cap?: number;
  on_pass?: string;
  on_fail?: "retry-once" | "retry-3" | "back" | "block" | "skip";
  board?: boolean;
  optional?: boolean;
};
export type Pipeline = { name?: string; stages: Stage[] };
export type Problem = { level: "error" | "warning"; stage?: string; text: string };

export type PipelineState = {
  source: "store" | "project" | "workflow" | "default";
  version: number;
  editable: boolean;
  file: string;
  versions: { n: number; at: string }[];
  pipeline: Pipeline;
  problems: Problem[];
  templates: { id: string; label: string; note: string; pipeline: Pipeline }[];
  steps: string[];
  places: Record<Place, string>;
};

const KINDS: [StageKind, string][] = [
  ["run", "Run"],
  ["gate", "Gate"],
  ["agent", "Agent task"],
];
const DECIDERS = [
  ["owner", "Project owner"],
  ["editor", "Any editor"],
  ["agent", "An agent"],
] as const;
export const STEP_KIND_LABELS: Record<StepKind, string> = {
  "image-generator": "image generator",
  "3d-generator": "3D generator",
  "texture-generator": "texture generator",
  cutout: "cut-out",
  retopology: "retopology",
  bake: "bake",
  rig: "rig",
  review: "review",
};
const ON_FAIL = [
  ["", "Runner default"],
  ["retry-once", "retry once"],
  ["retry-3", "retry 3 times"],
  ["back", "back to the stage before"],
  ["block", "block, with the reason"],
  ["skip", "skip this stage"],
] as const;
const SOURCE_TEXT = {
  store: "saved in this store",
  project: "from the project config",
  workflow: "made from the project config's stages",
  default: "the default: nothing saved yet",
};
const NUMBERS = [
  ["tries", "Tries per asset", 1],
  ["keep", "Keep best", 1],
  ["parallel", "Jobs at once", 1],
  ["timeout_min", "Timeout, min", 1],
  ["cost_cap", "Cost cap, $", 0],
] as const;

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let rerender: () => void = () => {};

export function initPipeline(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  render: () => void;
}) {
  base = options.base;
  notify = options.toast;
  rerender = options.render;
  document.addEventListener(
    "toggle",
    (event) => {
      const details = event.target;
      if (!(details instanceof HTMLDetailsElement)) return;
      if (!details.classList.contains("pl-advanced")) return;
      if (details.open) editor.open.add("pl-advanced");
      else editor.open.delete("pl-advanced");
    },
    true,
  );
  document.addEventListener("pointerdown", startDrag);
  document.addEventListener("pointermove", moveDrag);
  document.addEventListener("pointerup", endDrag);
  document.addEventListener("pointercancel", cancelDrag);
}

type Drag = {
  id: string;
  axis: "x" | "y";
  x: number;
  y: number;
  moved: boolean;
  drop?: { id: string; after: boolean };
};
let drag: Drag | undefined;
let swallowClick = false;
const DRAG_THRESHOLD_PX = 6;

function startDrag(event: PointerEvent) {
  if (!editor.loaded?.editable || !(event.target instanceof Element)) return;
  const grip = event.target.closest(".pl-grip");
  const chip = event.pointerType === "mouse" ? event.target.closest(".pl-preview li[data-stage]") : null;
  const id = (grip ?? chip)?.closest<HTMLElement>("[data-stage]")?.dataset.stage;
  if (!id) return;
  drag = { id, axis: grip ? "y" : "x", x: event.clientX, y: event.clientY, moved: false };
  event.preventDefault();
}

function clearDropMarks() {
  for (const el of document.querySelectorAll(".is-drop-before, .is-drop-after, .is-dragging"))
    el.classList.remove("is-drop-before", "is-drop-after", "is-dragging");
}

function moveDrag(event: PointerEvent) {
  if (!drag) return;
  if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < DRAG_THRESHOLD_PX) return;
  drag.moved = true;
  clearDropMarks();
  const list = drag.axis === "y" ? ".pl-row[data-stage]" : ".pl-preview li[data-stage]";
  document.querySelectorAll<HTMLElement>(list).forEach((el) => {
    if (el.dataset.stage === drag?.id) el.classList.add("is-dragging");
  });
  const over = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>(list);
  if (!over?.dataset.stage) return;
  const box = over.getBoundingClientRect();
  const after = drag.axis === "y" ? event.clientY > box.top + box.height / 2 : event.clientX > box.left + box.width / 2;
  drag.drop = { id: over.dataset.stage, after };
  over.classList.add(after ? "is-drop-after" : "is-drop-before");
}

function endDrag() {
  const done = drag;
  drag = undefined;
  clearDropMarks();
  const stages = editor.draft?.stages;
  if (!done?.moved || !done.drop || !stages) return;
  swallowClick = true;
  setTimeout(() => {
    swallowClick = false;
  });
  const from = stages.findIndex((stage) => stage.id === done.id);
  if (from < 0 || done.drop.id === done.id) return;
  const [moving] = stages.splice(from, 1);
  const target = stages.findIndex((stage) => stage.id === done.drop?.id);
  stages.splice(target + (done.drop.after ? 1 : 0), 0, moving as Stage);
  editor.selected = done.id;
  changed();
}

function cancelDrag() {
  drag = undefined;
  clearDropMarks();
}

type Editor = {
  loaded?: PipelineState;
  draft?: Pipeline;
  selected?: string;
  problems: Problem[];
  dirty: boolean;
  saving: boolean;
  next: number;
  open: Set<string>;
  fieldError?: { stage: string; field: string; text: string };
  changedElsewhere?: number;
  base?: number;
};
const editor: Editor = { problems: [], dirty: false, saving: false, next: 1, open: new Set() };

const headers = { "content-type": "application/json" };

export const editedVersion = () => editor.loaded?.version;

export async function loadPipeline(force = false) {
  if (!force && location.hash === "#limits") editor.open.add("pl-advanced");
  if (editor.loaded && !force) return;
  const res = await fetch(`${base}/api/pipeline`);
  if (!res.ok) throw new Error(`/api/pipeline: ${res.status}`);
  const loaded = (await res.json()) as PipelineState;
  editor.loaded = loaded;
  if (editor.dirty && loaded.version !== editor.base) editor.changedElsewhere = loaded.version;
  if (!editor.dirty) {
    editor.base = loaded.version;
    editor.changedElsewhere = undefined;
    editor.draft = clone(loaded.pipeline);
    editor.problems = loaded.problems;
    editor.dirty = false;
    if (!editor.draft.stages.some((stage) => stage.id === editor.selected))
      editor.selected = editor.draft.stages[0]?.id;
  }
}

let checking = 0;
async function check() {
  const draft = editor.draft;
  if (!draft) return;
  const ticket = ++checking;
  try {
    const res = await fetch(`${base}/api/pipeline/check`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pipeline: draft }),
    });
    const body = (await res.json()) as { problems?: Problem[]; error?: string };
    if (ticket !== checking) return;
    editor.problems = body.problems ?? [{ level: "error", text: body.error ?? `the check answered ${res.status}` }];
  } catch {
    if (ticket === checking) editor.problems = [{ level: "error", text: "the dashboard did not answer the check" }];
  }
  rerender();
}

const sortedKeys = (_key: string, value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    : value;
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a, sortedKeys) === JSON.stringify(b, sortedKeys);

function changed() {
  editor.dirty = !sameValue(editor.draft, editor.loaded?.pipeline);
  rerender();
  void check();
}

const selectedStage = () => editor.draft?.stages.find((stage) => stage.id === editor.selected);

function stageFor(target: Element): Stage | undefined {
  const row = target.closest<HTMLElement>(".pf-row[data-stage]");
  return row ? editor.draft?.stages.find((stage) => stage.id === row.dataset.stage) : selectedStage();
}

function uniqueId(stem: string): string {
  const taken = new Set(editor.draft?.stages.map((stage) => stage.id));
  const clean =
    stem
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "") || "stage";
  if (!taken.has(clean)) return clean;
  while (taken.has(`${clean}-${editor.next}`)) editor.next += 1;
  return `${clean}-${editor.next++}`;
}

function insert(stage: Stage, at = editor.draft?.stages.length ?? 0) {
  editor.draft?.stages.splice(at, 0, stage);
  editor.selected = stage.id;
  changed();
}

export type PipelineContext = {
  project?: string;
  rentals?: boolean;
  store?: string;
  bulk?: string | null;
  storageHref: string;
  rentalsHref: string;
  accountAsked?: (named: string | undefined) => string | undefined;
};

const ic = (key: IconKey) => `<svg class="ic sm" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;

const option = (value: string, label: string, current: string | undefined) =>
  `<option value="${esc(value)}"${value === (current ?? "") ? " selected" : ""}>${esc(label)}</option>`;

const field = (label: string, control: string, wide = false, hint = "") => {
  const wrap = control.includes("pl-choices") ? "div" : "label";
  return `<div class="pl-field${wide ? " wide" : ""}"><${wrap}><span>${label}</span>${control}</${wrap}>${hint}</div>`;
};

const hint = (text: string, tone = "") => `<p class="pl-hint${tone ? ` ${tone}` : ""}">${text}</p>`;

function choices(
  name: string,
  current: string | undefined,
  items: { value: string; label: string; icon?: string; note?: string; attr?: string }[],
  off: string,
  className = "",
  label = "",
): string {
  return `<div class="pl-choices ${className}" role="radiogroup"${label ? ` aria-label="${esc(label)}"` : ""}>${items
    .map(
      (item) =>
        `<label class="pl-choice"${item.attr ?? ""}><input type="radio" name="pl-${name}" data-pipeline-field="${name}" value="${esc(item.value)}"${item.value === (current ?? "") ? " checked" : ""}${off}>${item.icon ?? ""}<span>${esc(item.label)}</span>${item.note ? `<small>${item.note}</small>` : ""}</label>`,
    )
    .join("")}</div>`;
}

const group = (title: string, body: string, className = "") =>
  `<fieldset class="pl-group ${className}"><legend>${title}</legend>${body}</fieldset>`;

function problemsOf(stage?: string) {
  return editor.problems.filter((problem) => problem.stage === stage);
}

function problemList(problems: Problem[]) {
  if (!problems.length) return "";
  return `<ul class="pl-problems">${problems
    .map((p) => `<li class="pl-${p.level}">${p.level === "error" ? "!" : "‖"} ${esc(p.text)}</li>`)
    .join("")}</ul>`;
}

const rowAction = (action: string, key: IconKey, label: string, disabled: boolean) =>
  `<button type="button" class="btn ghost" role="menuitem" data-action="${action}"${disabled ? " disabled" : ""}>${ic(key)} ${esc(label)}</button>`;

function stageRow(stage: Stage, index: number, count: number, editable: boolean): string {
  const gate = stage.kind === "gate";
  const kind = gate ? `gate · ${stage.decides ?? "owner"}` : stage.kind === "agent" ? "agent task" : "run";
  const place = !gate && stage.place ? (editor.loaded?.places[stage.place] ?? stage.place) : "";
  const flow = stage.input || stage.output ? ` · ${esc(stage.input ?? "?")} → ${esc(stage.output ?? "?")}` : "";
  const mine = problemsOf(stage.id);
  const name = esc(stage.label);
  const grip = editable
    ? `<span class="pl-grip" title="Drag to reorder"><svg class="grip-ic" aria-hidden="true"><use href="#${ICONS.grip}"/></svg></span>`
    : "";
  return `<li class="pl-row${stage.id === editor.selected ? " is-selected" : ""}${gate ? " is-gate" : ""}${stage.board === false ? " is-hidden" : ""}${mine.some((p) => p.level === "error") ? " has-error" : ""}" data-stage="${esc(stage.id)}">${grip}
<button type="button" class="pl-name" data-action="pipeline-select" aria-pressed="${stage.id === editor.selected}">
${stageIcon(stage)}<b>${index + 1}. ${name}</b><span class="muted">${kind}${place ? ` · ${esc(place)}` : ""}${flow}${stage.board === false ? " · hidden on the board" : ""}</span>
<span class="mono muted">${esc(stage.steps.join(", ") || "no step")}</span>${mine.length ? problemList(mine) : ""}</button>
<details class="row-menu pl-order"><summary class="btn ghost icon" aria-label="More for ${name}: move, duplicate, remove" title="More for ${name}">⋯</summary><div class="row-menu-list" role="menu">
${rowAction("pipeline-up", "up", `Move ${stage.label} up`, !editable || index === 0)}
${rowAction("pipeline-down", "down", `Move ${stage.label} down`, !editable || index === count - 1)}
${rowAction("pipeline-duplicate", "copy", `Duplicate ${stage.label}`, !editable)}
${rowAction("pipeline-remove", "remove", `Remove ${stage.label}`, !editable)}
</div></details></li>`;
}

function stepsEditor(stage: Stage, steps: string[], off: string): string {
  const list = stage.steps
    .map(
      (step, index) =>
        `<li data-step="${index}"><span class="mono">${esc(step)}</span>${rowAction("pipeline-step-up", "up", `Move ${step} up`, Boolean(off) || index === 0)}${rowAction("pipeline-step-remove", "remove", `Remove ${step}`, Boolean(off))}</li>`,
    )
    .join("");
  const free = steps.filter((step) => !stage.steps.includes(step));
  return `<ol class="pl-steps">${list}</ol>
<div class="pl-add-step"><input list="pipeline-steps" id="pipeline-new-step" aria-label="Step to add"${off}>
<datalist id="pipeline-steps">${free.map((step) => `<option value="${esc(step)}">`).join("")}</datalist>
<button type="button" class="btn ghost" data-action="pipeline-step-add"${off}>${ic("add")} Add step</button></div>
${free.length ? hint(`Known steps: ${free.slice(0, 6).map(esc).join(", ")}${free.length > 6 ? "…" : ""}`) : ""}`;
}

const fieldError = (stage: Stage, key: string) =>
  editor.fieldError?.stage === stage.id && editor.fieldError.field === key
    ? hint(esc(editor.fieldError.text), "pl-error")
    : "";

function whatGroup(stage: Stage, off: string): string {
  const gate = stage.kind === "gate";
  const kinds = (Object.keys(STAGE_ICONS) as (keyof typeof STAGE_ICONS)[]).filter(
    (k): k is StepKind => k !== "gate" && (!gate || k === "review"),
  );
  const outputs = [
    ...new Set((editor.draft?.stages ?? []).flatMap((s) => (s.output ? [s.output] : [])).concat("asset list")),
  ];
  return group(
    "What",
    `${choices(
      "step_kind",
      stage.step_kind,
      [
        { value: "", label: "Not set" },
        ...kinds.map((k) => ({
          value: k,
          label: STEP_KIND_LABELS[k],
          icon: `<svg class="ic" aria-hidden="true"><use href="#${STAGE_ICONS[k]}"/></svg>`,
        })),
      ],
      off,
      "pl-kinds",
      "Step kind",
    )}
<div class="pl-grid">
${field("Name on the board", `<input data-pipeline-field="label" value="${esc(stage.label)}"${off}>`, true)}
${field(
  "Type",
  choices(
    "kind",
    stage.kind,
    KINDS.map(([value, label]) => ({ value, label })),
    off,
    "pl-segmented",
    "Type",
  ),
  true,
)}
${field("Takes in", `<input list="pipeline-outputs" data-pipeline-field="input" value="${esc(stage.input ?? "")}"${off}>`)}
${field("Hands on", `<input data-pipeline-field="output" value="${esc(stage.output ?? "")}"${off}>`)}
<datalist id="pipeline-outputs">${outputs.map((o) => `<option value="${esc(o)}">`).join("")}</datalist>
</div>
<div class="pl-subgroup"><span class="pl-sublabel">${gate ? "Steps it approves" : "Steps, in order"}</span>${stepsEditor(stage, editor.loaded?.steps ?? [], off)}</div>`,
  );
}

function whereGroup(stage: Stage, off: string, context: PipelineContext): string {
  const rentalsOff = context.rentals === false;
  const items = [
    { value: "local-gpu", label: "Local GPU", icon: ic("gpu") },
    { value: "local-cpu", label: "Local CPU", icon: ic("cpu") },
    {
      value: "rented-gpu",
      label: "Rented GPU",
      icon: ic("cloud"),
      note: rentalsOff ? "Off" : undefined,
      attr: ` data-place="rented-gpu"${rentalsOff ? ` data-off="true"` : ""}`,
    },
    { value: "any", label: "Any free machine", icon: ic("all") },
  ];
  const rentedNote =
    stage.place === "rented-gpu" && rentalsOff
      ? hint(
          `Rentals are off, so this stage waits. Turn them on in <a href="${context.rentalsHref}" data-nav>Machine and rentals</a>.`,
          "pl-warning",
        )
      : "";
  const gpu =
    stage.place === "local-gpu"
      ? field(
          "Local GPU name",
          `<input data-pipeline-field="gpu" value="${esc(stage.gpu ?? "")}"${off}>`,
          true,
          hint("Leave empty to use any local GPU."),
        )
      : "";
  return group(
    "Where it runs",
    `${choices("place", stage.place, items, off, "pl-compute", "Where it runs")}${rentedNote}${gpu}`,
  );
}

function whoGroup(stage: Stage, off: string): string {
  const gate = stage.kind === "gate";
  const index = editor.draft?.stages.indexOf(stage) ?? -1;
  const next = editor.draft?.stages[index + 1];
  const checker = gate ? stage : next?.kind === "gate" ? next : undefined;
  const target = gate ? "data-pipeline-field" : "data-pipeline-gate-field";
  const deciders = DECIDERS.map(([value, label]) => ({
    value,
    label,
    icon: ic(value === "agent" ? "agent" : "person"),
  }));
  const toggle = gate
    ? `<p class="pl-hint">This stage is a gate: assets wait here until it passes them.</p>`
    : `<label class="pl-switch"><input type="checkbox" data-pipeline-check="gate"${checker ? " checked" : ""}${off}><span>A gate checks what this stage hands on</span></label>`;
  const fields = checker
    ? `${field(
        "Who decides",
        choices("decides", checker.decides ?? "owner", deciders, off, "pl-segmented", "Who decides").replaceAll(
          'data-pipeline-field="decides"',
          `${target}="decides"`,
        ),
        true,
      )}
${field("What they review", `<input ${target}="reviews" value="${esc(checker.reviews ?? "")}"${off}>`, true, gate ? "" : hint(`Set on the next stage, ${esc(checker.label)}.`))}`
    : "";
  return group("Who checks", `${toggle}<div class="pl-grid">${fields}</div>`);
}

function outputsGroup(stage: Stage, off: string, context: PipelineContext): string {
  const path = (value: string | null | undefined, empty: string) =>
    value ? `<span class="mono">${esc(value)}</span>` : esc(empty);
  return group(
    "Where outputs go",
    `${choices(
      "storage",
      stage.storage ?? "",
      [
        { value: "", label: "Runner default", icon: ic("storage"), note: "The runner picks the folder." },
        { value: "store", label: "Synced store", icon: ic("storage"), note: path(context.store, "unknown") },
        {
          value: "bulk",
          label: "Bulk folder",
          icon: ic("folder"),
          note: path(context.bulk, "none set: outputs go into the store"),
        },
      ],
      off,
      "pl-storage",
      "Where outputs go",
    )}${hint(`Change the folders in <a href="${context.storageHref}" data-nav>Storage</a>.`)}`,
  );
}

function advancedGroup(stage: Stage, off: string): string {
  const gate = stage.kind === "gate";
  const others = editor.draft?.stages.filter((s) => s.id !== stage.id) ?? [];
  const numbers = gate
    ? ""
    : `<div class="pl-grid three">${NUMBERS.map(([key, label, min]) =>
        field(
          label,
          `<input type="number" min="${min}" step="${key === "cost_cap" ? "0.5" : "1"}" data-pipeline-field="${key}" value="${esc(stage[key] ?? "")}"${off}>`,
        ),
      ).join("")}</div>${hint("Empty means the runner's default.")}`;
  const run = gate
    ? ""
    : `${field("Worker", `<input data-pipeline-field="worker" value="${esc(stage.worker ?? "")}"${off}>`)}
${field("Model or script", `<input data-pipeline-field="model" value="${esc(stage.model ?? "")}"${off}>`)}`;
  return `<details class="pl-group pl-advanced" id="limits"${editor.open.has("pl-advanced") ? " open" : ""}><summary>${ic("advanced")} Advanced <span class="muted">id, worker, model, tries, limits, what comes next</span></summary>
<div class="pl-grid">
${field("Id", `<input data-pipeline-field="id" value="${esc(stage.id)}" pattern="[a-z0-9][a-z0-9_-]*" aria-describedby="pl-id-hint"${off}>`, false, `<div id="pl-id-hint">${fieldError(stage, "id") || hint("Lower case letters, digits, - and _.")}</div>`)}
${run}
</div>
${numbers}
<div class="pl-grid one">
${field(
  "When it passes",
  `<select data-pipeline-field="on_pass"${off}>${option("", "the next stage", stage.on_pass)}${option("done", "done", stage.on_pass)}${others
    .map((s) => option(s.id, `go to ${s.label}`, stage.on_pass))
    .join("")}</select>`,
)}
${field("When it fails", `<select data-pipeline-field="on_fail"${off}>${ON_FAIL.map(([v, l]) => option(v, l, stage.on_fail)).join("")}</select>`)}
</div>
<label class="pl-check"><input type="checkbox" data-pipeline-field="board"${stage.board === false ? "" : " checked"}${off}> Show this stage on the board</label>
<label class="pl-check"><input type="checkbox" data-pipeline-field="optional"${stage.optional ? " checked" : ""}${off}> Assets may skip this stage</label>
</details>`;
}

function settingsPanel(stage: Stage | undefined, state: PipelineState, context: PipelineContext): string {
  if (!stage || !editor.draft) return `<aside class="pl-panel"><p class="muted">Pick a stage to set it up.</p></aside>`;
  const off = state.editable ? "" : " disabled";
  return `<aside class="pl-panel" aria-label="Stage settings">
<h2>${stageIcon(stage)} ${esc(stage.label)} <span class="muted">stage ${editor.draft.stages.indexOf(stage) + 1} of ${editor.draft.stages.length}</span></h2>
${problemList(problemsOf(stage.id))}
${whatGroup(stage, off)}
${stage.kind === "gate" ? "" : whereGroup(stage, off, context)}
${whoGroup(stage, off)}
${stage.kind === "gate" ? "" : outputsGroup(stage, off, context)}
${advancedGroup(stage, off)}
</aside>`;
}

function palette(state: PipelineState, off: string): string {
  const kinds = (Object.keys(STAGE_ICONS) as (keyof typeof STAGE_ICONS)[]).filter(
    (k): k is StepKind => k !== "gate" && k !== "review",
  );
  return `<div class="pl-palette"><h3>Add a stage</h3><div class="pl-palette-items">${kinds
    .map(
      (k) =>
        `<button type="button" class="btn ghost" data-action="pipeline-add-run" data-step-kind="${k}"${off}><svg class="ic sm" aria-hidden="true"><use href="#${STAGE_ICONS[k]}"/></svg> ${esc(STEP_KIND_LABELS[k])}</button>`,
    )
    .join("")}
<button type="button" class="btn ghost is-gate" data-action="pipeline-add-gate"${off}><svg class="ic sm" aria-hidden="true"><use href="#${STAGE_ICONS.gate}"/></svg> Gate: you decide</button>
<button type="button" class="btn ghost is-gate" data-action="pipeline-add-agent-gate"${off}>${ic("agent")} Gate: an agent decides</button></div>
<label class="pl-field"><span>Or start over from a template</span><select id="pipeline-template"${off}><option value="">Choose a template</option>${state.templates
    .map((t) => `<option value="${esc(t.id)}" title="${esc(t.note)}">${esc(t.label)}</option>`)
    .join("")}</select></label></div>`;
}

function command(draft: Pipeline, doors: Doors): string {
  return `cat > pipeline.json <<'JSON'\n${JSON.stringify(draft, null, 2)}\nJSON\n${doors.cli}`;
}

export type Fact = { k: string; v: string; note: string; more?: string; warn?: string };
export type ConcernExtra = { facts: Fact[]; configFile: string | null };
const PIPELINE_DOORS = ["pipeline.show", "pipeline.check", "pipeline.save"];
const FILL = { FILE: "pipeline.json" };

function pipelineDoors(state: PipelineState, context: PipelineContext, field: string, example: string): Doors {
  return doorsOf(PIPELINE_DOORS, {
    project: context.project,
    fill: FILL,
    file: `# ${state.file}: this page edits ${field} of each stage\n${example}`,
  });
}

const AGENT_HEADING = "The same page for an agent";

const editorDoors = (draft: Pipeline, state: PipelineState, context: PipelineContext): Doors => {
  const doors = pipelineDoors(state, context, "every field", JSON.stringify(draft.stages[0] ?? {}, null, 1));
  return { ...doors, cli: command(draft, doors) };
};

function saveBar(state: PipelineState): string {
  const errors = editor.problems.filter((p) => p.level === "error").length;
  const text = !state.editable
    ? `${ic("lock")} Read-only`
    : editor.dirty
      ? errors
        ? `Unsaved changes · ${errors} ${errors === 1 ? "error" : "errors"} to fix`
        : "Unsaved changes"
      : "All changes saved";
  return `${changedElsewhereNote()}<div class="pl-savebar${editor.dirty ? " pl-unsaved" : ""}" role="region" aria-label="Save the pipeline"><span class="pl-savebar-text" role="status">${text}</span>
<button type="button" class="btn ghost" data-action="pipeline-revert"${state.editable && editor.dirty ? "" : " disabled"}>${ic("undo")} Undo changes</button>
<button type="button" class="btn approve" data-action="pipeline-save"${!state.editable || !editor.dirty || errors || editor.saving ? " disabled" : ""}>${editor.saving ? "Saving…" : "Save pipeline"}</button></div>`;
}

export function pipelineBody(context: PipelineContext): string {
  const state = editor.loaded;
  const draft = editor.draft;
  if (!state || !draft) return `<p class="muted" role="status">Loading the pipeline…</p>`;
  const off = state.editable ? "" : " disabled";
  const preview = draft.stages
    .filter((stage) => stage.board !== false)
    .map(
      (stage) =>
        `<li class="${stage.kind === "gate" ? "is-gate" : ""}${stage.id === editor.selected ? " is-selected" : ""}" data-stage="${esc(stage.id)}"><button type="button" data-action="pipeline-select">${stageIcon(stage)}<span>${esc(stage.label)}</span></button></li>`,
    )
    .join("");
  const version = state.version ? `version ${state.version}, ` : "";
  const lock = state.editable
    ? ""
    : `<p class="pl-lock" role="note">${ic("lock")} <span><b>Read-only:</b> this store is not a runner store. To edit the pipeline here, set this project's synced store to a runner store in <a href="${context.storageHref}" data-nav>Storage</a>.</span></p>`;
  return `<div class="pipeline-editor${state.editable ? "" : " is-read-only"}">
<p class="pl-intro">The board shows every stage, in this order. Each save is a new version, and assets keep the results they have. <span class="muted">In use: ${version}${SOURCE_TEXT[state.source]}.</span></p>
${lock}${problemList(problemsOf(undefined))}
<ol class="pl-preview" aria-label="Board preview">${preview}</ol>
<div class="pl-layout">
<section class="pl-stages" aria-label="Stages"><ol class="pl-list">${draft.stages.map((s, i) => stageRow(s, i, draft.stages.length, state.editable)).join("")}</ol>
${state.editable ? hint("Drag a stage by its handle, or use its arrow buttons.") : ""}
${palette(state, off)}
</section>
${settingsPanel(selectedStage(), state, context)}
</div>
${doorsPanel(editorDoors(draft, state, context), AGENT_HEADING)}
${saveBar(state)}
</div>`;
}

function refocus(stage: string | undefined, action: string) {
  const row = document.querySelector<HTMLElement>(`.pl-row[data-stage="${CSS.escape(stage ?? "")}"]`);
  const menu = row?.querySelector<HTMLDetailsElement>("details.row-menu");
  if (menu) menu.open = true;
  const button =
    row?.querySelector<HTMLButtonElement>(`[data-action="${action}"]:not(:disabled)`) ??
    row?.querySelector<HTMLButtonElement>(".pl-order summary");
  button?.focus();
}

function move<T>(list: T[], from: number, to: number) {
  if (to < 0 || to >= list.length) return;
  list.splice(to, 0, list.splice(from, 1)[0] as T);
}

function lastOutput(): string | undefined {
  return editor.draft?.stages.flatMap((stage) => (stage.output ? [stage.output] : [])).at(-1);
}

async function save() {
  if (!editor.draft) return;
  editor.saving = true;
  rerender();
  try {
    const res = await fetch(`${base}/api/pipeline`, {
      method: "POST",
      headers,
      body: JSON.stringify({ pipeline: editor.draft, base: editor.base ?? 0 }),
    });
    const body = (await res.json()) as { version?: number; error?: string; current?: number };
    if (res.status === 409 && body.current !== undefined) {
      editor.changedElsewhere = body.current;
      return;
    }
    if (!res.ok) {
      notify(body.error ?? `Not saved: ${res.status}`, "bad");
      return;
    }
    editor.dirty = false;
    notify(`Pipeline version ${body.version} saved: the board follows it now`);
    await loadPipeline(true);
  } catch {
    notify("Not saved: the dashboard did not answer", "bad");
  } finally {
    editor.saving = false;
    rerender();
  }
}

async function reloadNewest() {
  editor.dirty = false;
  await loadPipeline(true);
  rerender();
}

const changedElsewhereNote = () =>
  editor.changedElsewhere === undefined
    ? ""
    : `<div class="pf-conflict" role="alert"><span>Changed elsewhere: version ${editor.changedElsewhere} was saved after this draft was opened, so it was not saved.</span>
<button type="button" class="pf-reload" data-action="pipeline-reload">Reload</button></div>`;

export function handlePipelineAction(action: string | undefined, target: HTMLElement): boolean {
  if (!action?.startsWith("pipeline-")) return false;
  if (swallowClick && action === "pipeline-select") return true;
  const draft = editor.draft;
  if (!draft) return true;
  const id = target.closest<HTMLElement>("[data-stage]")?.dataset.stage;
  const index = draft.stages.findIndex((stage) => stage.id === (id ?? editor.selected));
  const stage = draft.stages[index];
  switch (action) {
    case "pipeline-select":
      editor.selected = id;
      editor.fieldError = undefined;
      rerender();
      return true;
    case "pipeline-up":
    case "pipeline-down":
      move(draft.stages, index, index + (action === "pipeline-up" ? -1 : 1));
      editor.selected = stage?.id;
      changed();
      refocus(stage?.id, action);
      return true;
    case "pipeline-duplicate":
      if (stage) insert({ ...clone(stage), id: uniqueId(stage.id), label: `${stage.label} (copy)` }, index + 1);
      return true;
    case "pipeline-remove":
      if (!stage) return true;
      draft.stages.splice(index, 1);
      editor.selected = draft.stages[Math.max(0, index - 1)]?.id;
      changed();
      return true;
    case "pipeline-add-run": {
      const kind = target.closest<HTMLElement>("[data-step-kind]")?.dataset.stepKind as StepKind | undefined;
      const label = kind ? STEP_KIND_LABELS[kind] : "new stage";
      insert({
        id: uniqueId(kind ?? "new-stage"),
        label: `${label[0]?.toUpperCase()}${label.slice(1)}`,
        kind: "run",
        steps: [],
        place: "local-gpu",
        ...(kind ? { step_kind: kind } : {}),
        ...(lastOutput() ? { input: lastOutput() } : {}),
      });
      return true;
    }
    case "pipeline-add-gate":
    case "pipeline-add-agent-gate": {
      const before = draft.stages.at(-1);
      const steps = before && before.kind !== "gate" ? [...before.steps] : [];
      const handed = lastOutput();
      insert({
        id: uniqueId("gate"),
        label: action === "pipeline-add-gate" ? "New gate: you decide" : "New gate: an agent decides",
        kind: "gate",
        steps,
        decides: action === "pipeline-add-gate" ? "owner" : "agent",
        ...(handed ? { input: handed, output: handed } : {}),
        on_fail: "back",
      });
      return true;
    }
    case "pipeline-step-add": {
      const input = document.getElementById("pipeline-new-step") as HTMLInputElement | null;
      const step = input?.value.trim();
      const current = selectedStage();
      if (!step || !current) return true;
      if (!current.steps.includes(step)) current.steps.push(step);
      changed();
      return true;
    }
    case "pipeline-step-up":
    case "pipeline-step-remove": {
      const current = selectedStage();
      const at = Number(target.closest<HTMLElement>("[data-step]")?.dataset.step);
      if (!current || Number.isNaN(at)) return true;
      if (action === "pipeline-step-up") move(current.steps, at, at - 1);
      else current.steps.splice(at, 1);
      changed();
      return true;
    }
    case "pipeline-revert":
      if (editor.changedElsewhere !== undefined) {
        void reloadNewest();
        return true;
      }
      if (editor.loaded) {
        editor.draft = clone(editor.loaded.pipeline);
        editor.problems = editor.loaded.problems;
        editor.dirty = false;
        if (!editor.draft.stages.some((s) => s.id === editor.selected)) editor.selected = editor.draft.stages[0]?.id;
        rerender();
      }
      return true;
    case "pipeline-reload":
      void reloadNewest();
      return true;
    case "pipeline-save":
      void save();
      return true;
    case "pipeline-pick": {
      const pill = target.closest<HTMLElement>("[data-field]")?.dataset;
      const key = pill?.field;
      if (
        !stage ||
        !key ||
        !PICKED.has(key) ||
        target.closest("[aria-pressed]")?.getAttribute("aria-pressed") === "true"
      )
        return true;
      applyPick(stage, key, pill.value);
      return true;
    }
  }
  return true;
}

const NUMBER_FIELDS = new Set<string>(NUMBERS.map(([key]) => key));
const PICKED = new Set(["step_kind", "place", "decides", "storage", "on_fail"]);
const OPTIONAL_TEXT = new Set([
  "step_kind",
  "place",
  "gpu",
  "storage",
  "worker",
  "model",
  "decides",
  "reviews",
  "input",
  "output",
  "on_pass",
  "on_fail",
]);

function toggleGate(stage: Stage, on: boolean) {
  const stages = editor.draft?.stages;
  if (!stages) return;
  const at = stages.indexOf(stage);
  const next = stages[at + 1];
  if (!on) {
    if (next?.kind === "gate") {
      stages.splice(at + 1, 1);
      for (const other of stages) if (other.on_pass === next.id) delete other.on_pass;
    }
  } else if (next?.kind !== "gate") {
    stages.splice(at + 1, 0, {
      id: uniqueId(`check-${stage.id}`),
      label: `Check: ${stage.label}`,
      kind: "gate",
      step_kind: "review",
      steps: [...stage.steps],
      decides: "owner",
      ...(stage.output ? { input: stage.output, output: stage.output } : {}),
      on_fail: "back",
    });
  }
  changed();
}

/** Applies a changed field. Returns false when the event is not the editor's. */
function applyPick(stage: Stage, key: string, value: string | undefined) {
  const record = stage as Record<string, unknown>;
  if (value) record[key] = value;
  else delete record[key];
  if (key === "place" && value !== "local-gpu") delete stage.gpu;
  changed();
}

export function handlePipelineChange(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return false;
  if (target.id === "pipeline-template") {
    const template = editor.loaded?.templates.find((t) => t.id === target.value);
    if (template && editor.draft) {
      editor.draft = clone(template.pipeline);
      editor.selected = editor.draft.stages[0]?.id;
      changed();
    }
    return true;
  }
  const stage = stageFor(target);
  const picked = target.dataset.pickField;
  if (picked) {
    if (stage && PICKED.has(picked)) applyPick(stage, picked, target.value);
    return true;
  }
  if (target.dataset.pipelineCheck === "gate") {
    if (stage) toggleGate(stage, (target as HTMLInputElement).checked);
    return true;
  }
  const gateKey = target.dataset.pipelineGateField;
  if (gateKey) {
    const next = stage && editor.draft?.stages[editor.draft.stages.indexOf(stage) + 1];
    if (next?.kind !== "gate") return true;
    const value = target.value.trim();
    if (value) (next as Record<string, unknown>)[gateKey] = value;
    else delete (next as Record<string, unknown>)[gateKey];
    changed();
    return true;
  }
  const key = target.dataset.pipelineField;
  if (!key) return false;
  if (!stage) return true;
  editor.fieldError = undefined;
  const record = stage as Record<string, unknown>;
  if (target instanceof HTMLInputElement && target.type === "checkbox") {
    if (key === "board") {
      if (target.checked) delete record.board;
      else record.board = false;
    } else if (target.checked) record[key] = true;
    else delete record[key];
  } else if (NUMBER_FIELDS.has(key)) {
    const value = target.value.trim() === "" ? undefined : Number(target.value);
    if (value === undefined || Number.isNaN(value)) delete record[key];
    else record[key] = value;
  } else if (key === "id") {
    const value = target.value.trim();
    if (!value || value === stage.id || editor.draft?.stages.some((other) => other.id === value)) {
      if (value && value !== stage.id)
        editor.fieldError = { stage: stage.id, field: "id", text: `Another stage already has the id ${value}.` };
      target.value = stage.id;
      rerender();
      return true;
    }
    for (const other of editor.draft?.stages ?? []) if (other.on_pass === stage.id) other.on_pass = value;
    stage.id = value;
    editor.selected = value;
  } else if (key === "label") {
    const value = target.value.trim();
    if (value) stage.label = value;
  } else if (key === "kind") {
    stage.kind = target.value as StageKind;
    if (stage.kind === "gate") {
      stage.step_kind = "review";
      for (const k of [
        "place",
        "gpu",
        "storage",
        "worker",
        "model",
        "tries",
        "keep",
        "parallel",
        "timeout_min",
        "cost_cap",
      ])
        delete record[k];
      stage.decides ??= "owner";
    } else {
      delete stage.decides;
      delete stage.reviews;
      if (stage.step_kind === "review") delete stage.step_kind;
    }
  } else if (OPTIONAL_TEXT.has(key)) {
    const value = target.value.trim();
    if (value) record[key] = value;
    else delete record[key];
    if (key === "place" && value !== "local-gpu") delete stage.gpu;
  } else return false;
  changed();
  return true;
}

export type Concern = "step-kinds" | "compute" | "gates" | "storage" | "limits";

type Cells = { info: string; choice: string; note: string; warn?: boolean };

type ConcernPage = {
  label: string;
  hint: string;
  lead: string;
  heads: [string, string, string, string];
  shows: (stage: Stage) => boolean;
  sub?: (stage: Stage) => string;
  facts: (stages: Stage[], state: PipelineState, context: PipelineContext) => Fact[];
  cells: (stage: Stage, off: string, state: PipelineState, context: PipelineContext, pick?: Pick) => Cells;
  doors: (state: PipelineState, context: PipelineContext, extra?: ConcernExtra) => Doors;
};

const select = (
  field: string,
  current: string | undefined,
  items: readonly (readonly [string, string])[],
  label: string,
  off: string,
) =>
  `<select data-pipeline-field="${field}" aria-label="${esc(label)}"${off}>${items.map(([value, text]) => option(value, text, current)).join("")}</select>`;

const text = (field: string, value: string | undefined, label: string, off: string) =>
  `<input data-pipeline-field="${field}" value="${esc(value ?? "")}" aria-label="${esc(label)}"${off}>`;

const number = (stage: Stage, key: (typeof NUMBERS)[number][0], label: string, min: number, off: string) =>
  `<input type="number" min="${min}" step="${key === "cost_cap" ? "0.5" : "1"}" data-pipeline-field="${key}" value="${esc(stage[key] ?? "")}" aria-label="${esc(`${label} of ${stage.label}`)}"${off}>`;

type Pick = (
  field: string,
  current: string | undefined,
  items: readonly (readonly [string, string])[],
  label: string,
  off: string,
) => string;

const pickSelect: Pick = (field, current, items, label, off) =>
  `<select class="pf-pick" data-pick-field="${field}" aria-label="${esc(label)}"${off}>${items
    .map(([value, name]) => option(value, name, current))
    .join("")}</select>`;

const pills: Pick = (field, current, items, label, off) =>
  `<div class="pf-pills" role="group" aria-label="${esc(label)}">${items
    .map(
      ([value, name]) =>
        `<button type="button" class="pf-pill" data-action="pipeline-pick" data-field="${field}" data-value="${esc(value)}" aria-pressed="${value === (current ?? "")}"${off}>${esc(name)}</button>`,
    )
    .join("")}</div>`;

const nextStages = (stage: Stage) =>
  [
    ["", "the next stage"],
    ["done", "done"],
    ...(editor.draft?.stages ?? []).filter((s) => s.id !== stage.id).map((s) => [s.id, `go to ${s.label}`] as const),
  ] as const;

const fact = (k: string, v: string, note: string): Fact => ({ k: esc(k), v: esc(v), note });

const stagesCount = (count: number) => `${count} ${count === 1 ? "stage" : "stages"}`;

const labelled = (label: string, control: string) => `<label><span>${esc(label)}</span>${control}</label>`;

const names = (stages: Stage[]) => stages.map((stage) => stage.label).join(", ");

const runs = (stage: Stage) => stage.kind !== "gate";

const KIND_PILLS: [StepKind, string][] = [
  ["image-generator", "Image"],
  ["3d-generator", "3D"],
  ["texture-generator", "Texture"],
  ["cutout", "Cutout"],
  ["retopology", "Retopology"],
  ["bake", "Bake"],
  ["rig", "Rig"],
];

const PLACE_NOTE: Record<string, string> = {
  "": "Not set: the runner decides",
  "local-gpu": "Queues behind other GPU stages",
  "rented-gpu": "Rents a GPU while rentals are on",
  "local-cpu": "Runs beside a GPU stage",
  any: "First free machine",
};

const DEFAULT_PILL = ["", "Default"] as const;

const ON_FAIL_PILLS = [
  DEFAULT_PILL,
  ["retry-once", "Retry once"],
  ["retry-3", "Retry 3"],
  ["back", "Back"],
  ["block", "Block"],
  ["skip", "Skip"],
] as const;

const LIMIT_LABELS: Record<(typeof NUMBERS)[number][0], string> = {
  tries: "Tries",
  keep: "Keep",
  parallel: "At once",
  timeout_min: "Minutes",
  cost_cap: "Cost cap $",
};

const folderOf = (stage: Stage, context: PipelineContext) =>
  stage.storage === "bulk"
    ? `${context.bulk ?? context.store ?? "the store"}/ASSET/`
    : stage.storage === "store"
      ? `${context.store ?? "the store"}/ASSET/`
      : "The runner picks the folder";

const askedNote = (stage: Stage, context: PipelineContext) => {
  const asked = context.accountAsked?.(stage.account);
  return asked === undefined
    ? "No enabled rental account has a key."
    : `It would ask the account <b class="mono">${esc(asked)}</b>.`;
};

export const CONCERNS: Record<Concern, ConcernPage> = {
  "step-kinds": {
    label: "Step kinds",
    hint: "what each stage is",
    lead: "The kind of work a stage does. The kind gives the stage its icon on every page.",
    heads: ["Stage", "Covers the steps", "Step kind", "Effect"],
    shows: () => true,
    facts: (stages) => [
      fact("Kinds", String(KIND_PILLS.length + 1), esc(Object.values(STEP_KIND_LABELS).join(", "))),
      fact("A gate", "is always a review", "its kind cannot change"),
      fact(
        "Not set",
        String(stages.filter((stage) => !stage.step_kind).length),
        "a stage with no kind shows the plain stage icon",
      ),
    ],
    cells: (stage, off, _state, _context, pick = pills) =>
      stage.kind === "gate"
        ? { info: esc(stage.steps.join(", ")), choice: `<b>Review</b>`, note: "Fixed for a gate" }
        : {
            info: esc(stage.steps.join(", ")),
            choice: pick(
              "step_kind",
              stage.step_kind,
              [["", "Not set"], ...KIND_PILLS],
              `Step kind of ${stage.label}`,
              off,
            ),
            note: "Icon and label on the board",
          },
    doors: (state, context) =>
      pipelineDoors(state, context, "step_kind", `{ "id": "batch-b", "step_kind": "3d-generator" }`),
  },
  compute: {
    label: "Compute",
    hint: "which machine per stage",
    lead: "The machines this project can use, and which one runs each stage.",
    heads: ["Stage", "Covers the steps", "Runs on", "Effect"],
    shows: runs,
    facts: (stages, _state, context) => [
      fact(
        "Local GPU",
        stagesCount(stages.filter((stage) => stage.place === "local-gpu").length),
        "one GPU stage runs at a time",
      ),
      {
        k: "Rented GPU",
        v: context.rentals === undefined ? "unknown" : context.rentals ? "on" : "off",
        note: `providers and keys are on <a href="${context.rentalsHref}" data-nav>GPU rental</a>`,
      },
      fact(
        "Local CPU",
        stagesCount(stages.filter((stage) => stage.place === "local-cpu").length),
        "cut-out, retopology, bake and rig need no GPU",
      ),
    ],
    cells: (stage, off, _state, context, pick = pills) => {
      const rentedOff = stage.place === "rented-gpu" && context.rentals === false;
      return {
        info: esc(stage.steps.join(", ")),
        choice: pick(
          "place",
          stage.place,
          [
            DEFAULT_PILL,
            ["local-gpu", "Local GPU"],
            ["rented-gpu", context.rentals === false ? "Rented GPU (off)" : "Rented GPU"],
            ["local-cpu", "Local CPU"],
            ["any", "Any"],
          ],
          `Where ${stage.label} runs`,
          off,
        ),
        note: `<span>${
          rentedOff
            ? `Rentals are off, so this stage waits. Turn them on in <a href="${context.rentalsHref}" data-nav>GPU rental</a>. ${askedNote(stage, context)}`
            : stage.place === "rented-gpu"
              ? `${esc(PLACE_NOTE["rented-gpu"])}. ${askedNote(stage, context)}`
              : esc(PLACE_NOTE[stage.place ?? ""])
        }</span><span class="pf-inline">${labelled("GPU name", text("gpu", stage.gpu, `Local GPU name of ${stage.label}`, stage.place === "local-gpu" ? off : " disabled"))}${labelled("Worker", text("worker", stage.worker, `Worker of ${stage.label}`, off))}</span>`,
        warn: rentedOff,
      };
    },
    doors: (state, context) =>
      pipelineDoors(
        state,
        context,
        "place, gpu and worker",
        `{ "id": "batch-b", "place": "local-gpu", "gpu": "gpu0", "worker": "shape" }`,
      ),
  },
  gates: {
    label: "Gates",
    hint: "who decides, on what",
    lead: "The stages where assets stop until someone decides, who that is and what they look at.",
    heads: ["Gate", "What the decider reviews", "Who decides", "Effect"],
    shows: (stage) => stage.kind === "gate",
    sub: (stage) => `${stage.id} · guards ${stage.steps.join(", ")}`,
    facts: (stages) => {
      const agent = stages.filter((stage) => stage.decides === "agent").length;
      return [
        fact("Human gates", `${stages.length - agent} of ${stages.length}`, "the others are decided by an agent"),
        fact("Agent gates", String(agent), "an agent decides; they never show in Review"),
        fact("A gate", "is a stage", "add, move or remove gates on the Pipeline page"),
      ];
    },
    cells: (stage, off, _state, _context, pick = pills) => ({
      info: text("reviews", stage.reviews, `What ${stage.label} reviews`, off),
      choice: pick(
        "decides",
        stage.decides ?? "owner",
        [
          ["owner", "Owner"],
          ["editor", "Editor"],
          ["agent", "Agent"],
        ],
        `Who decides at ${stage.label}`,
        off,
      ),
      note:
        stage.decides === "agent" ? "No person is asked; it never shows in Review" : "Shows in Review until decided",
      warn: stage.decides === "agent",
    }),
    doors: (state, context) =>
      pipelineDoors(
        state,
        context,
        "decides and reviews",
        `{ "id": "gate-2", "kind": "gate", "decides": "owner", "reviews": "the views on their cut-outs" }`,
      ),
  },
  storage: {
    label: "Storage",
    hint: "where files are kept",
    lead: "The two folders of the project, and which one each stage writes its outputs to.",
    heads: ["Stage", "Hands on", "Outputs go to", "Folder"],
    shows: runs,
    facts: () => [],
    cells: (stage, off, _state, context, pick = pills) => ({
      info: esc(stage.output ?? "—"),
      choice: pick(
        "storage",
        stage.storage,
        [DEFAULT_PILL, ["store", "Store"], ["bulk", "Bulk"]],
        `Where ${stage.label} writes`,
        off,
      ),
      note: stage.storage
        ? `<span class="mono">${esc(folderOf(stage, context))}</span>`
        : esc(folderOf(stage, context)),
    }),
    doors: (state, context, extra) =>
      doorsOf(["storage.show", "storage.roots", "pipeline.save"], {
        project: context.project,
        fill: FILL,
        file: `# ${extra?.configFile ?? "the dashboard config"}\n{ "projects": [ ${JSON.stringify({ id: context.project ?? "default", store: context.store, ...(context.bulk ? { bulk: context.bulk } : {}) })} ] }\n\n# ${state.file}\n{ "id": "batch-b", "storage": "bulk" }`,
      }),
  },
  limits: {
    label: "Limits and routing",
    hint: "tries, cost, what is next",
    lead: "How hard each stage tries, what it may cost, and where an asset goes when the stage passes or fails.",
    heads: ["Stage", "Limits", "When it fails", "When it passes"],
    shows: () => true,
    facts: (stages) => {
      const capped = stages.filter((stage) => stage.cost_cap !== undefined);
      const optional = stages.filter((stage) => stage.optional);
      return [
        fact(
          "Cost cap",
          capped.length ? capped.map((stage) => `$${stage.cost_cap}`).join(", ") : "none",
          esc(capped.length ? `set on ${names(capped)}` : "no stage has a cost cap"),
        ),
        fact("GPU jobs at once", "1", "an 8 GB card runs one GPU stage at a time"),
        fact(
          "Optional stages",
          optional.length ? String(optional.length) : "none",
          esc(optional.length ? names(optional) : "an optional stage can be skipped per asset"),
        ),
      ];
    },
    cells: (stage, off, _state, _context, pick = pills) => ({
      info:
        stage.kind === "gate"
          ? `<span class="pf-note">A gate makes no tries; it waits for its decider</span>`
          : `<div class="pf-limits">${NUMBERS.map(([key, , min]) => labelled(LIMIT_LABELS[key], number(stage, key, LIMIT_LABELS[key], min, off))).join("")}</div>`,
      choice: pick("on_fail", stage.on_fail, ON_FAIL_PILLS, `What ${stage.label} does when it fails`, off),
      note: select("on_pass", stage.on_pass, nextStages(stage), `Where ${stage.label} sends an asset that passes`, off),
    }),
    doors: (state, context) =>
      pipelineDoors(
        state,
        context,
        "the limits",
        `{ "id": "batch-b", "tries": 4, "keep": 1, "parallel": 1, "timeout_min": 30, "cost_cap": 2, "on_pass": "next", "on_fail": "retry-once" }`,
      ),
  },
};

function hiddenProblems(shown: Stage[]): string {
  const visible = new Set(shown.map((stage) => stage.id));
  const label = new Map(editor.draft?.stages.map((stage) => [stage.id, stage.label]));
  const hidden = editor.problems
    .filter((p) => p.stage && !visible.has(p.stage))
    .map((p) => ({ ...p, text: `${label.get(p.stage as string) ?? p.stage}: ${p.text}` }));
  return problemList(hidden);
}

function changeCount(): number {
  const before = editor.loaded?.pipeline.stages ?? [];
  const after = editor.draft?.stages ?? [];
  const old = new Map(before.map((stage) => [stage.id, stage as Record<string, unknown>]));
  let count = before.map((stage) => stage.id).join() === after.map((stage) => stage.id).join() ? 0 : 1;
  for (const stage of after as Record<string, unknown>[]) {
    const was = old.get(stage.id as string);
    if (!was) continue;
    for (const key of new Set([...Object.keys(stage), ...Object.keys(was)]))
      if (JSON.stringify(stage[key]) !== JSON.stringify(was[key])) count += 1;
  }
  return count;
}

function saveStatus(state: PipelineState): string {
  if (!state.editable) return `<p class="pf-saved">${ic("lock")} Read-only</p>`;
  if (editor.changedElsewhere !== undefined) return changedElsewhereNote();
  const count = changeCount();
  if (!count)
    return `<p class="pf-saved" role="status">${state.version ? `Pipeline version ${state.version} is in use.` : "Nothing saved yet: the default pipeline is in use."} A save appends the next one.</p>`;
  const errors = editor.problems.filter((p) => p.level === "error").length;
  return `<div class="pf-dirty"><span role="status">${count} unsaved ${count === 1 ? "change" : "changes"}${errors ? ` · ${errors} ${errors === 1 ? "error" : "errors"} to fix` : ""}</span>
<button type="button" class="pf-discard" data-action="pipeline-revert">Discard</button>
<button type="button" class="pf-save" data-action="pipeline-save"${errors || editor.saving ? " disabled" : ""}>${editor.saving ? "Saving…" : `Save as version ${state.version + 1}`}</button></div>`;
}

export type StageEdit = { stage?: Stage; pills: Partial<Record<Concern, string>>; status: string };

const PANEL_CONCERNS: Concern[] = ["step-kinds", "compute", "gates", "storage"];
const editedOnPanel = (concern: Concern, stage: Stage) =>
  CONCERNS[concern].shows(stage) && !(concern === "step-kinds" && stage.kind === "gate");

export function stageEdit(id: string, context: PipelineContext): StageEdit | undefined {
  const state = editor.loaded;
  const stage = editor.draft?.stages.find((s) => s.id === id);
  if (!state) return undefined;
  const status = state.editable && changeCount() ? saveStatus(state) : "";
  if (!stage) return { pills: {}, status };
  const off = state.editable ? "" : " disabled";
  const pills = Object.fromEntries(
    PANEL_CONCERNS.filter((concern) => editedOnPanel(concern, stage)).map((concern) => [
      concern,
      `<div class="pf-row" data-stage="${esc(stage.id)}">${CONCERNS[concern].cells(stage, off, state, context, pickSelect).choice}</div>`,
    ]),
  );
  return { stage, pills, status };
}

export function concernBody(concern: Concern, context: PipelineContext, extra?: ConcernExtra): string {
  const page = CONCERNS[concern];
  const state = editor.loaded;
  const draft = editor.draft;
  if (!state || !draft) return `<p class="muted" role="status">Loading the pipeline…</p>`;
  const off = state.editable ? "" : " disabled";
  const stages = draft.stages.filter(page.shows);
  const facts = extra?.facts.length ? extra.facts : page.facts(stages, state, context);
  const rows = stages
    .map((stage) => {
      const cells = page.cells(stage, off, state, context);
      const errored = problemsOf(stage.id).some((p) => p.level === "error");
      return `<tr class="pf-row${errored ? " has-error" : ""}" data-stage="${esc(stage.id)}">
<th scope="row"><b>${stageIcon(stage)} ${esc(stage.label)}</b><small class="mono">${esc(page.sub?.(stage) ?? stage.id)}</small>${problemList(problemsOf(stage.id))}</th>
<td>${cells.info}</td><td>${cells.choice}</td><td class="pf-note${cells.warn ? " is-warn" : ""}">${cells.note}</td></tr>`;
    })
    .join("");
  const lock = state.editable
    ? ""
    : `<p class="pl-lock" role="note">${ic("lock")} <span><b>Read-only:</b> this store is not a runner store. Set this project's synced store to a runner store in <a href="${context.storageHref}" data-nav>Storage</a>.</span></p>`;
  const writes = concern === "storage" && extra?.configFile ? `${extra.configFile} and ${state.file}` : state.file;
  return `<section class="pf-page pipeline-editor${state.editable ? "" : " is-read-only"}" data-concern="${concern}" aria-label="${esc(page.label)}">
<div class="pf-head"><div><p class="pf-writes mono">writes ${esc(writes)}</p><h2>${esc(page.label)}</h2><p class="pf-lead">${esc(page.lead)}</p></div>${saveStatus(state)}</div>
${lock}${problemList(problemsOf(undefined))}${hiddenProblems(stages)}
<div class="pf-facts">${facts.map((f) => `<div class="pf-fact"><span>${f.k}</span><b>${f.v}</b><small>${f.note}</small>${f.more ?? ""}${f.warn ? `<small class="pf-warn" role="note">${esc(f.warn)}</small>` : ""}</div>`).join("")}</div>
${
  stages.length
    ? `<div class="pf-table-wrap"><table class="pf-table"><thead><tr>${page.heads.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`
    : `<p class="muted">No stage of this pipeline has this setting.</p>`
}
${doorsPanel(page.doors(state, context, extra), AGENT_HEADING)}
</section>`;
}
