import { esc } from "./labels.ts";

type FailedStep = { kind: "stage" | "gate"; stage: string; state: string };

const RETRIED_BY_THE_NEXT_RUN = ["failed", "ready to start", "running", "done"];

const inTheChat = (command: string) => `In the chat: <code class="mono">${esc(command)}</code>`;

const isFailedCheck = (step: FailedStep, steps: FailedStep[]) =>
  step.kind === "gate" &&
  steps.some((made) => made.kind === "stage" && made.stage === step.stage && made.state === "done");

function nextFor(asset: string, batch: string, standing: string | undefined, step: FailedStep, steps: FailedStep[]) {
  if (isFailedCheck(step, steps))
    return `A new run does not repeat a check that did not pass. Rerun ${esc(step.stage)} with other settings. ${inTheChat(`thurcast batch rerun ${asset} ${step.stage} --set KEY=VALUE`)}`;
  if (standing && !RETRIED_BY_THE_NEXT_RUN.includes(standing))
    return `Its batch ${esc(batch)} is ${esc(standing)}: no run tries it again until that changes. The batch says how, at the top of this page.`;
  return `The next run of ${esc(batch)} tries it again. ${inTheChat(`thurcast batch run ${batch}`)}`;
}

export function failedStepNext(
  asset: string,
  batch: { name: string; standing?: string },
  step: FailedStep,
  steps: FailedStep[],
): string {
  return step.state === "failed"
    ? `<p class="failed-next" data-failed-next>${nextFor(asset, batch.name, batch.standing, step, steps)}</p>`
    : "";
}
