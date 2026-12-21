import { type StepKind, stageIcon } from "./icons.ts";

type StripStage = {
  label: string;
  kind: string;
  step_kind?: StepKind;
  board?: boolean;
  place?: string;
  storage?: string;
  decides?: string;
  reviews?: string;
};

const DECIDER: Record<string, string> = { owner: "the owner", editor: "an editor", agent: "an agent" };

export function stageDoes(stage: StripStage, places: Record<string, string>): string {
  if (stage.kind === "gate")
    return `${DECIDER[stage.decides ?? "owner"] ?? stage.decides} decides${stage.reviews ? `: ${stage.reviews}` : ""}`;
  const where = stage.place ? (places[stage.place] ?? stage.place) : "any machine";
  const to = stage.storage === "bulk" ? " · to the bulk folder" : stage.storage === "store" ? " · to the store" : "";
  return `${stage.kind === "agent" ? "an agent, " : ""}${where}${to}`;
}

export const shownStages = <T extends StripStage>(stages: T[]) => stages.filter((stage) => stage.board !== false);

export const PITCH = {
  title: "Make game-ready 3D models from a line of text or a concept image",
  short: "From an idea to a rigged, game-ready 3D model",
  body: "You list the assets your game needs. Each asset goes through the stages of your pipeline: you decide at its gates, and agents and GPUs do the rest.",
};

export const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const stageStrip = (stages: StripStage[], places: Record<string, string>) =>
  `<ol class="stage-strip">${shownStages(stages)
    .map(
      (stage) =>
        `<li class="stage-cell${stage.kind === "gate" ? " is-gate" : ""}" title="${esc(stage.label)}">${stageIcon(stage, "/icons.svg")}<b>${esc(stage.label)}</b><span>${esc(stageDoes(stage, places))}</span></li>`,
    )
    .join("")}</ol>`;
