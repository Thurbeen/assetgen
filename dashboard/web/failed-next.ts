import { esc } from "./labels.ts";

export type Rents = { cost: number | null };
type FailedBatch = { name: string; standing?: string; rents?: Rents; replaced_by?: string };
type FailedStep = { kind: "stage" | "gate"; stage: string; state: string };

const RETRIED_BY_THE_NEXT_RUN = ["failed", "ready to start", "running", "done"];

const inTheChat = (command: string) => `In the chat: <code class="mono">${esc(command)}</code>`;

const isFailedCheck = (step: FailedStep, steps: FailedStep[]) =>
  step.kind === "gate" &&
  steps.some((made) => made.kind === "stage" && made.stage === step.stage && made.state === "done");

const RENTS = "It rents a machine and costs money";
const costSaid = ({ cost }: Rents) =>
  cost === null ? `${RENTS}; cost: see the dry run` : `${RENTS}, about $${cost.toFixed(2)}`;

const rentedRun = (rents: Rents | undefined, batch: string) =>
  rents
    ? ` <b>${costSaid(rents)}.</b> The dry run shows the estimate first and rents nothing: <code class="mono">${esc(`thurcast batch run ${batch} --dry-run`)}</code>`
    : "";

function nextFor(asset: string, failed: FailedBatch, step: FailedStep, steps: FailedStep[]) {
  const { name: batch, standing, rents, replaced_by: replacement } = failed;
  if (replacement) return `Batch ${esc(replacement)} replaced it: there is nothing to run again.`;
  if (isFailedCheck(step, steps))
    return `A new run does not repeat a check that did not pass. Rerun ${esc(step.stage)} with other settings. ${inTheChat(`thurcast batch rerun ${asset} ${step.stage} --set KEY=VALUE`)}${rents ? ` <b>${RENTS} when the new batch runs.</b>` : ""}`;
  if (standing && !RETRIED_BY_THE_NEXT_RUN.includes(standing))
    return `Its batch ${esc(batch)} is ${esc(standing)}: no run tries it again until that changes. The batch says how, at the top of Activity.`;
  return `The next run of ${esc(batch)} tries it again. ${inTheChat(`thurcast batch run ${batch}`)}${rentedRun(rents, batch)}`;
}

export function failedStepNext(asset: string, batch: FailedBatch, step: FailedStep, steps: FailedStep[]): string {
  return step.state === "failed"
    ? `<p class="failed-next" data-failed-next>${nextFor(asset, batch, step, steps)}</p>`
    : "";
}
