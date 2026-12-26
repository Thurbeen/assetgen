import { doorsOf, doorsPanel } from "./capabilities.ts";
import { esc } from "./labels.ts";

export type StepShown = {
  name: string;
  makes: "2d" | "3d" | undefined;
  ran: boolean;
  where: string;
  position: string;
  now: string;
  here: string;
  project: string | undefined;
};

const MADE = { "2d": "Pictures", "3d": "A 3D model" };

const fact = (question: string, answer: string) =>
  `<div class="stage-answer"><span class="stage-answer-q">${question}</span><span class="stage-answer-v">${esc(answer)}</span></div>`;

export function stagePanel({ name, makes, ran, where, position, now, here, project }: StepShown): string {
  const doors = doorsOf(["pipeline.board", "pipeline.rerun"], { project, fill: { STAGE: name } });
  return `<section class="stage-panel panel" aria-label="Selected step" data-stage="${esc(name)}">
<div class="stage-panel-head"><div><p class="mono stage-panel-n">${esc([position, now].filter(Boolean).join(" · "))}</p><h2>${esc(name)}</h2></div>
<button type="button" class="btn ghost" data-action="stage-close" aria-label="Close ${esc(name)}">Close</button></div>
<div class="stage-answers">${makes ? fact("What it made", MADE[makes]) : ""}${where ? fact(ran ? "Where it ran" : "Where it will run", where) : ""}</div>
${here}
${doorsPanel(doors, "The same step for an agent")}
</section>`;
}
