export type Decision = { id: "D1" | "D2" | "D3" | "D4"; title: string; text: string; revisable: true };

export const DECISIONS: Decision[] = [
  {
    id: "D1",
    title: "Gate 2: approve views",
    text: "Gate 2 approves the cut-out views before Batch B spends on shapes, and sits after Cutout.",
    revisable: true,
  },
  {
    id: "D2",
    title: "Stage names",
    text: "Previews · Gate 1: pick a design · Batch A: concept and views · Cutout · Gate 2: approve views · Batch B: shape and texture · Finish: retopology, bake, rig. Local or rented is a tag.",
    revisable: true,
  },
  {
    id: "D3",
    title: "To review is Gate 2",
    text: "One queue. QA findings show as a note on each asset in it. An asset QA has not finished is queued, not waiting for you.",
    revisable: true,
  },
  {
    id: "D4",
    title: "Training is its own panel",
    text: "The adapter loop (train, evaluate, turn dataset, turn adapter) leaves the asset pipeline and lives in the Training panel.",
    revisable: true,
  },
];

export type StageLabel = { short: string; name: string; does: string; gate: boolean; decision: Decision["id"] };

export const STAGES: StageLabel[] = [
  { short: "Previews", name: "Previews", does: "quick designs, on your GPU", gate: false, decision: "D2" },
  { short: "Gate 1", name: "Gate 1: pick a design", does: "you pick a design", gate: true, decision: "D2" },
  { short: "Batch A", name: "Batch A: concept and views", does: "concept and views", gate: false, decision: "D2" },
  { short: "Cutout", name: "Cutout", does: "clean backgrounds", gate: false, decision: "D2" },
  { short: "Gate 2", name: "Gate 2: approve views", does: "you approve the views", gate: true, decision: "D1" },
  { short: "Batch B", name: "Batch B: shape and texture", does: "3D shape and texture", gate: false, decision: "D2" },
  { short: "Finish", name: "Finish: retopology, bake, rig", does: "a rigged .glb", gate: false, decision: "D2" },
];

export const PITCH = {
  title: "Make game-ready 3D models from a line of text or a concept image",
  short: "From an idea to a rigged, game-ready 3D model",
  body: "You list the assets your game needs. Each asset goes through seven stages: you decide at the two gates, and agents and GPUs do the rest.",
};

export const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const stageStrip = () =>
  `<ol class="stage-strip">${STAGES.map(
    (stage) =>
      `<li class="stage-cell${stage.gate ? " is-gate" : ""}" title="${esc(stage.name)}"><b>${esc(stage.short)}</b><span>${esc(stage.does)}</span></li>`,
  ).join("")}</ol>`;
