import { esc } from "./labels.ts";

type FailedStep = { kind: "stage" | "gate"; stage: string; state: string };

const inTheChat = (command: string) => `In the chat: <code class="mono">${esc(command)}</code>`;

const isFailedCheck = (step: FailedStep, steps: FailedStep[]) =>
  step.kind === "gate" &&
  steps.some((made) => made.kind === "stage" && made.stage === step.stage && made.state === "done");

export function failedStepNext(asset: string, batch: string, step: FailedStep, steps: FailedStep[]): string {
  if (step.state !== "failed") return "";
  const said = isFailedCheck(step, steps)
    ? `A new run does not repeat a check that did not pass. Rerun ${esc(step.stage)} with other settings. ${inTheChat(`thurcast batch rerun ${asset} ${step.stage} --set KEY=VALUE`)}`
    : `The next run of ${esc(batch)} tries it again. ${inTheChat(`thurcast batch run ${batch}`)}`;
  return `<p class="failed-next" data-failed-next>${said}</p>`;
}
