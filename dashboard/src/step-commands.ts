import { resolve } from "node:path";
import { NAME } from "../../core/src/compat.ts";
import { ownStepBatch } from "../../core/src/own-step.ts";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { newestProduced, queueBatch, runLocally } from "../../core/src/runner/local.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import { kindFor } from "./asset-commands.ts";
import type { Command } from "./cli.ts";
import { edits, wrongUsage } from "./input.ts";
import { commandIn, storeOf } from "./scope.ts";

type StepRun = {
  asset: string;
  step: string;
  stage: string;
  batch: string;
  round?: string;
  state: "waiting for you" | "queued";
  reason?: string;
  next: string;
};

const PLACEMENTS: Record<string, { onTheGpu: boolean }> = { cpu: { onTheGpu: false }, local: { onTheGpu: true } };

function placeOf(placement: string | undefined, gpu: boolean): { onTheGpu: boolean } {
  if (placement === undefined) return { onTheGpu: gpu };
  if (placement === "rented") throw new Refusal("step run never rents a GPU: it runs on this computer");
  const place = Object.hasOwn(PLACEMENTS, placement) ? PLACEMENTS[placement] : undefined;
  if (!place || (gpu && !place.onTheGpu))
    return wrongUsage("step run runs on this computer's CPU, or with --gpu on its GPU");
  return place;
}

function isOnTheGpu(gpu: string | undefined): boolean {
  if (gpu !== undefined && gpu !== "local")
    return wrongUsage("--gpu of step run takes no value: it is this computer's GPU");
  return gpu === "local";
}

function toolNamed(tool = ""): { name: string; version: string } {
  const at = tool.lastIndexOf("@");
  if (at < 1 || at === tool.length - 1)
    return wrongUsage("step run needs --tool NAME@VERSION: the program that does the step and its version");
  return { name: tool.slice(0, at), version: tool.slice(at + 1) };
}

const runStep: Command["run"] = async ({ args, values, scope }): Promise<StepRun> => {
  const { config, agentTask } = scope();
  const [asset, name, ...command] = args as [string, string, ...string[]];
  const tool = toolNamed(values.tool);
  const place = placeOf(values.placement, isOnTheGpu(values.gpu));
  const store = storeOf(scope());
  const { batch, stage, keepFiles } = ownStepBatch(store, {
    asset,
    kind: kindFor(scope(), asset, values.kind),
    project: config.project?.name ?? config.name,
    name,
    ...(values.title ? { title: values.title } : {}),
    tool,
    ...(values.from === undefined ? {} : { from: values.from }),
    inputs: (values.input ?? []).map((path) => resolve(path)),
    settings: edits(values.set ?? [], { asTyped: () => true }),
    ...place,
    command,
  });
  keepFiles();
  queueBatch(store, batch, "the step", agentTask);
  const queued = { asset, step: name, stage, batch: batch.name };
  const waits = { ...queued, state: "queued" as const, next: commandIn(scope(), `batch run ${batch.name}`) };
  if (isHeld(runnerLockName(store))) return { ...waits, reason: "a run works on the store" };
  const report = await runLocally(store, batch.name, (message) => console.error(`${NAME}: ${message}`));
  const problem = report.failed[0]?.error ?? report.refused[0]?.reason;
  if (problem) throw new Refusal(`${name} of ${asset} failed: ${problem}`);
  const held = report.waiting[0]?.reason;
  if (held) return { ...waits, reason: held };
  const { round } = newestProduced(store, { asset, stage });
  return {
    ...queued,
    round,
    state: "waiting for you",
    next: commandIn(scope(), `review approve ${asset} ${round} ${stage}`),
  };
};

export const STEP_COMMANDS: Record<string, Command> = {
  "step run": {
    usage: "step run ASSET NAME -- COMMAND...",
    help: "run a program of your own as a step of ASSET, so that it is recorded, reviewed and can be repeated with batch rerun: --tool NAME@VERSION says which program; --from STEP gives it the result of that step in the current version, --input FILE (repeats) a file; --set KEY=VALUE (repeats) a setting, which COMMAND reads as THURCAST_SET_KEY; --title TEXT names the batch. COMMAND runs with {in} and {out} replaced by its input and output folders, and every file it leaves in {out} is a result. It runs on the CPU of this computer, or with --gpu on its GPU, and never rents; --kind KIND is needed for an asset that is not in the project yet",
    run: runStep,
    line: ({ step, asset, round, state, reason, next }: StepRun) =>
      `${asset}: ${step}${round ? " is done," : ""} ${state}${reason ? ` (${reason})` : ""}\nnext: ${next}`,
  },
};
