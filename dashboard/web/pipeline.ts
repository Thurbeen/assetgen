import { type StepKind, STAGE_ICONS, stageIcon } from "./icons.ts";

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
  ["owner", "the project owner"],
  ["editor", "any editor"],
  ["agent", "an agent"],
] as const;
const STEP_KIND_LABELS: Record<StepKind, string> = {
  "image-generator": "image generator",
  "3d-generator": "3D generator",
  "texture-generator": "texture generator",
  cutout: "cut-out",
  retopology: "retopology",
  bake: "bake",
  rig: "rig",
  review: "review",
};
const STORAGE = [
  ["", "the runner's default"],
  ["store", "the project's store"],
  ["bulk", "the project's bulk folder"],
] as const;
const ON_FAIL = [
  ["", "the runner's default"],
  ["retry-once", "retry once"],
  ["retry-3", "retry 3 times"],
  ["back", "back to the stage before"],
  ["block", "block, with the reason"],
  ["skip", "skip this stage"],
] as const;
const SOURCE_TEXT = {
  store: "saved in this store",
  project: "from the project config",
  workflow: "made from the project config's workflow",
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
}

type Editor = {
  loaded?: PipelineState;
  draft?: Pipeline;
  selected?: string;
  problems: Problem[];
  dirty: boolean;
  saving: boolean;
  next: number;
};
const editor: Editor = { problems: [], dirty: false, saving: false, next: 1 };

const headers = { "content-type": "application/json" };

export async function loadPipeline(force = false) {
  if (editor.loaded && !force) return;
  const res = await fetch(`${base}/api/pipeline`);
  if (!res.ok) throw new Error(`/api/pipeline: ${res.status}`);
  const loaded = (await res.json()) as PipelineState;
  editor.loaded = loaded;
  if (!editor.dirty || force) {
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

function changed() {
  editor.dirty = true;
  rerender();
  void check();
}

const selectedStage = () => editor.draft?.stages.find((stage) => stage.id === editor.selected);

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

const option = (value: string, label: string, current: string | undefined) =>
  `<option value="${esc(value)}"${value === (current ?? "") ? " selected" : ""}>${esc(label)}</option>`;

const field = (label: string, control: string, wide = false) =>
  `<label class="pl-field${wide ? " wide" : ""}"><span>${label}</span>${control}</label>`;

function problemsOf(stage?: string) {
  return editor.problems.filter((problem) => problem.stage === stage);
}

function problemList(problems: Problem[]) {
  if (!problems.length) return "";
  return `<ul class="pl-problems">${problems
    .map((p) => `<li class="pl-${p.level}">${p.level === "error" ? "!" : "‖"} ${esc(p.text)}</li>`)
    .join("")}</ul>`;
}

function stageRow(stage: Stage, index: number, count: number, editable: boolean): string {
  const gate = stage.kind === "gate";
  const kind = gate ? `gate · ${stage.decides ?? "owner"}` : stage.kind === "agent" ? "agent task" : "run";
  const place = !gate && stage.place ? (editor.loaded?.places[stage.place] ?? stage.place) : "";
  const flow = stage.input || stage.output ? ` · ${esc(stage.input ?? "?")} → ${esc(stage.output ?? "?")}` : "";
  const off = editable ? "" : " disabled";
  const mine = problemsOf(stage.id);
  return `<li class="pl-row${stage.id === editor.selected ? " is-selected" : ""}${gate ? " is-gate" : ""}${stage.board === false ? " is-hidden" : ""}" data-stage="${esc(stage.id)}">
<button type="button" class="pl-name" data-action="pipeline-select" aria-pressed="${stage.id === editor.selected}">
${stageIcon(stage)}<b>${esc(stage.label)}</b><span class="muted">${kind}${place ? ` · ${esc(place)}` : ""}${flow}${stage.board === false ? " · hidden on the board" : ""}</span>
<span class="mono muted">${esc(stage.steps.join(", ") || "no step")}</span>${mine.length ? problemList(mine) : ""}</button>
<span class="pl-order">
<button type="button" class="btn ghost" data-action="pipeline-up" aria-label="Move ${esc(stage.label)} up"${index === 0 ? " disabled" : off}>↑</button>
<button type="button" class="btn ghost" data-action="pipeline-down" aria-label="Move ${esc(stage.label)} down"${index === count - 1 ? " disabled" : off}>↓</button>
<button type="button" class="btn ghost" data-action="pipeline-duplicate" aria-label="Duplicate ${esc(stage.label)}"${off}>⧉</button>
<button type="button" class="btn ghost" data-action="pipeline-remove" aria-label="Remove ${esc(stage.label)}"${off}>✕</button>
</span></li>`;
}

function stepsEditor(stage: Stage, steps: string[], off: string): string {
  const list = stage.steps
    .map(
      (step, index) =>
        `<li data-step="${index}"><span class="mono">${esc(step)}</span><button type="button" class="btn ghost" data-action="pipeline-step-up" aria-label="Move ${esc(step)} up"${index === 0 ? " disabled" : off}>↑</button><button type="button" class="btn ghost" data-action="pipeline-step-remove" aria-label="Remove ${esc(step)}"${off}>✕</button></li>`,
    )
    .join("");
  const free = steps.filter((step) => !stage.steps.includes(step));
  return `<ol class="pl-steps">${list}</ol>
<div class="pl-add-step"><input list="pipeline-steps" id="pipeline-new-step" placeholder="a batch stage, such as ${esc(free[0] ?? "preview")}" aria-label="Step to add"${off}>
<datalist id="pipeline-steps">${free.map((step) => `<option value="${esc(step)}">`).join("")}</datalist>
<button type="button" class="btn ghost" data-action="pipeline-step-add"${off}>+ Add step</button></div>`;
}

function settingsPanel(stage: Stage | undefined, state: PipelineState): string {
  if (!stage || !editor.draft) return `<aside class="pl-panel"><p class="muted">Pick a stage to set it up.</p></aside>`;
  const off = state.editable ? "" : " disabled";
  const gate = stage.kind === "gate";
  const text = (key: keyof Stage, label: string, wide = false, placeholder = "") =>
    field(
      label,
      `<input data-pipeline-field="${key}" value="${esc(stage[key] ?? "")}" placeholder="${esc(placeholder)}"${off}>`,
      wide,
    );
  const outputs = [...new Set(editor.draft.stages.flatMap((s) => (s.output ? [s.output] : [])).concat("asset list"))];
  const others = editor.draft.stages.filter((s) => s.id !== stage.id);
  const stepKinds = (Object.keys(STAGE_ICONS) as (keyof typeof STAGE_ICONS)[]).filter(
    (k): k is StepKind => k !== "gate" && (!gate || k === "review"),
  );
  const kindField = field(
    "Step kind",
    `<select data-pipeline-field="step_kind"${off}>${option("", "not set", stage.step_kind)}${stepKinds
      .map((k) => option(k, STEP_KIND_LABELS[k], stage.step_kind))
      .join("")}</select>`,
  );
  const run = gate
    ? [
        kindField,
        field(
          "Who decides (a person, or an agent)",
          `<select data-pipeline-field="decides"${off}>${DECIDERS.map(([v, l]) => option(v, l, stage.decides ?? "owner")).join("")}</select>`,
        ),
        text("reviews", "What they review", true, "the clean views, before shapes are made"),
      ].join("")
    : [
        kindField,
        field(
          "Runs on",
          `<select data-pipeline-field="place"${off}>${option("", "not set", stage.place)}${Object.entries(state.places)
            .map(([v, l]) => option(v, l, stage.place))
            .join("")}</select>`,
        ),
        stage.place === "local-gpu" ? text("gpu", "Local GPU name", false, "the GPU's name") : "",
        field(
          "Outputs go to",
          `<select data-pipeline-field="storage"${off}>${STORAGE.map(([v, l]) => option(v, l, stage.storage ?? "")).join("")}</select>`,
        ),
        text("worker", "Worker", false, "klein, cutout, blender, a command…"),
        text("model", "Model or script", true),
      ].join("");
  const numbers = gate
    ? ""
    : `<fieldset class="pl-group"><legend>Per asset and limits</legend><div class="pl-grid three">${NUMBERS.map(
        ([key, label, min]) =>
          field(
            label,
            `<input type="number" min="${min}" step="${key === "cost_cap" ? "0.5" : "1"}" data-pipeline-field="${key}" value="${esc(stage[key] ?? "")}" placeholder="default"${off}>`,
          ),
      ).join("")}</div></fieldset>`;
  return `<aside class="pl-panel" aria-label="Stage settings">
<h2>Stage settings <span class="muted">stage ${editor.draft.stages.indexOf(stage) + 1} of ${editor.draft.stages.length}</span></h2>
${problemList(problemsOf(stage.id))}
<div class="pl-grid">
${text("label", "Name on the board", true)}
${field("Id", `<input data-pipeline-field="id" value="${esc(stage.id)}" pattern="[a-z0-9][a-z0-9_-]*"${off}>`)}
${field("Kind", `<select data-pipeline-field="kind"${off}>${KINDS.map(([v, l]) => option(v, l, stage.kind)).join("")}</select>`)}
${run}
${field("Takes in", `<input list="pipeline-outputs" data-pipeline-field="input" value="${esc(stage.input ?? "")}"${off}>`)}
${text("output", "Hands on")}
<datalist id="pipeline-outputs">${outputs.map((o) => `<option value="${esc(o)}">`).join("")}</datalist>
</div>
<fieldset class="pl-group"><legend>${gate ? "Steps it approves" : "Steps, in order"}</legend>${stepsEditor(stage, state.steps, off)}</fieldset>
${numbers}
<fieldset class="pl-group"><legend>Then</legend><div class="pl-grid">
${field(
  "When it passes",
  `<select data-pipeline-field="on_pass"${off}>${option("", "the next stage", stage.on_pass)}${option("done", "done", stage.on_pass)}${others
    .map((s) => option(s.id, `go to: ${s.label}`, stage.on_pass))
    .join("")}</select>`,
)}
${field("When it fails", `<select data-pipeline-field="on_fail"${off}>${ON_FAIL.map(([v, l]) => option(v, l, stage.on_fail)).join("")}</select>`)}
</div>
<label class="pl-check"><input type="checkbox" data-pipeline-field="board"${stage.board === false ? "" : " checked"}${off}> Show as a column on the board</label>
<label class="pl-check"><input type="checkbox" data-pipeline-field="optional"${stage.optional ? " checked" : ""}${off}> Assets may skip this stage</label>
</fieldset>
</aside>`;
}

export function pipelineBody(): string {
  const state = editor.loaded;
  const draft = editor.draft;
  if (!state || !draft) return `<p class="muted" role="status">Loading the pipeline…</p>`;
  const off = state.editable ? "" : " disabled";
  const errors = editor.problems.filter((p) => p.level === "error").length;
  const general = problemList(problemsOf(undefined));
  const preview = draft.stages
    .filter((stage) => stage.board !== false)
    .map(
      (stage) =>
        `<li class="${stage.kind === "gate" ? "is-gate" : ""}${stage.id === editor.selected ? " is-selected" : ""}">${stageIcon(stage)}${esc(stage.label)}</li>`,
    )
    .join("");
  const version = state.version ? `version ${state.version}, ` : "";
  const readOnly = state.editable
    ? ""
    : `<p class="pl-note">This store is not a runner store, so its pipeline is read-only here: set <span class="mono">pipeline</span> in the project config instead.</p>`;
  return `<div class="pipeline-editor">
<div class="pl-head"><p>The board draws one column per stage, in this order. Change any of it: assets keep the results they already have, and each save is a new version. <span class="muted">In use: ${version}${SOURCE_TEXT[state.source]}.</span></p>
<div class="pl-actions">
<label class="pl-field"><span>Start from a template</span><select id="pipeline-template"${off}><option value="">choose…</option>${state.templates
    .map((t) => `<option value="${esc(t.id)}">${esc(t.label)} · ${esc(t.note)}</option>`)
    .join("")}</select></label>
<button type="button" class="btn ghost" data-action="pipeline-copy">Copy as command</button>
<button type="button" class="btn ghost" data-action="pipeline-revert"${editor.dirty ? "" : " disabled"}>Undo changes</button>
<button type="button" class="btn approve" data-action="pipeline-save"${!state.editable || !editor.dirty || errors || editor.saving ? " disabled" : ""}>${editor.saving ? "Saving…" : errors ? `${errors} ${errors === 1 ? "error" : "errors"} to fix` : "Save pipeline"}</button>
</div></div>
${readOnly}${general}
<ol class="pl-preview" aria-label="Board preview">${preview}</ol>
<div class="pl-layout">
<section aria-label="Stages"><ol class="pl-list">${draft.stages.map((s, i) => stageRow(s, i, draft.stages.length, state.editable)).join("")}</ol>
<div class="pl-add">
<button type="button" class="btn ghost" data-action="pipeline-add-run"${off}>+ New stage</button>
<button type="button" class="btn ghost" data-action="pipeline-add-gate"${off}>+ Gate: you decide</button>
<button type="button" class="btn ghost" data-action="pipeline-add-agent-gate"${off}>+ Gate: an agent decides</button>
</div></section>
${settingsPanel(selectedStage(), state)}
</div></div>`;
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
      body: JSON.stringify({ pipeline: editor.draft }),
    });
    const body = (await res.json()) as { version?: number; error?: string };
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

export function handlePipelineAction(action: string | undefined, target: HTMLElement): boolean {
  if (!action?.startsWith("pipeline-")) return false;
  const draft = editor.draft;
  if (!draft) return true;
  const id = target.closest<HTMLElement>("[data-stage]")?.dataset.stage;
  const index = draft.stages.findIndex((stage) => stage.id === (id ?? editor.selected));
  const stage = draft.stages[index];
  switch (action) {
    case "pipeline-select":
      editor.selected = id;
      rerender();
      return true;
    case "pipeline-up":
    case "pipeline-down":
      move(draft.stages, index, index + (action === "pipeline-up" ? -1 : 1));
      changed();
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
    case "pipeline-add-run":
      insert({
        id: uniqueId("new-stage"),
        label: "New stage",
        kind: "run",
        steps: [],
        place: "local-gpu",
        ...(lastOutput() ? { input: lastOutput() } : {}),
      });
      return true;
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
      if (editor.loaded) {
        editor.draft = clone(editor.loaded.pipeline);
        editor.problems = editor.loaded.problems;
        editor.dirty = false;
        if (!editor.draft.stages.some((s) => s.id === editor.selected)) editor.selected = editor.draft.stages[0]?.id;
        rerender();
      }
      return true;
    case "pipeline-save":
      void save();
      return true;
    case "pipeline-copy": {
      const command = `assetsmith pipeline save pipeline.json   # pipeline.json:\n${JSON.stringify(draft, null, 1)}`;
      void navigator.clipboard?.writeText(command).then(
        () => notify("Copied: save it as pipeline.json, then run the command"),
        () => notify("The clipboard refused the copy", "bad"),
      );
      return true;
    }
  }
  return true;
}

const NUMBER_FIELDS = new Set<string>(NUMBERS.map(([key]) => key));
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

/** Applies a changed field. Returns false when the event is not the editor's. */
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
  const key = target.dataset.pipelineField;
  const stage = selectedStage();
  if (!key) return false;
  if (!stage) return true;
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
      target.value = stage.id;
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
