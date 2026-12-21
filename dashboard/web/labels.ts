import { type StepKind, stageIcon } from "./icons.ts";

export type StageLabel = { short: string; name: string; does: string; gate: boolean; step_kind: StepKind };

export const STAGES: StageLabel[] = [
  {
    short: "Previews",
    name: "Previews",
    does: "quick designs, on your GPU",
    gate: false,
    step_kind: "image-generator",
  },
  { short: "Gate 1", name: "Gate 1: pick a design", does: "you pick a design", gate: true, step_kind: "review" },
  {
    short: "Batch A",
    name: "Batch A: concept and views",
    does: "concept and views",
    gate: false,
    step_kind: "image-generator",
  },
  { short: "Cutout", name: "Cutout", does: "clean backgrounds", gate: false, step_kind: "cutout" },
  { short: "Gate 2", name: "Gate 2: approve views", does: "you approve the views", gate: true, step_kind: "review" },
  {
    short: "Batch B",
    name: "Batch B: shape and texture",
    does: "3D shape and texture",
    gate: false,
    step_kind: "3d-generator",
  },
  { short: "Finish", name: "Finish: retopology, bake, rig", does: "a rigged .glb", gate: false, step_kind: "rig" },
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
      `<li class="stage-cell${stage.gate ? " is-gate" : ""}" title="${esc(stage.name)}">${stageIcon({ kind: stage.gate ? "gate" : "run", step_kind: stage.step_kind }, "/icons.svg")}<b>${esc(stage.short)}</b><span>${esc(stage.does)}</span></li>`,
  ).join("")}</ol>`;
