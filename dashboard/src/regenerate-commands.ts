import { NAME } from "../../core/src/compat.ts";
import { closeRequest, changingRequests, openRequest, readRequests } from "../../core/src/regenerate-requests.ts";
import type { StepSetting } from "../../core/src/regenerate.ts";
import { agentNamed, COMMAND_LINE_AGENT } from "../../core/src/run-starter.ts";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { runLocally } from "../../core/src/runner/local.ts";
import type { TitleOf } from "../../core/src/runner/titles.ts";
import type { RegenerateRequest } from "../../core/src/schema/regenerate.ts";
import { versionNumber } from "./asset-versions.ts";
import type { Scope } from "./api.ts";
import type { Command } from "./cli.ts";
import { wrongUsage } from "./input.ts";
import {
  dryRunAnswer,
  type Plan,
  planOf,
  type QueuedBatch,
  queuePlan,
  type Regenerate,
  type Regenerated,
} from "./regenerate.ts";
import { regeneratedLines, requestLine } from "./regenerate-lines.ts";
import { commandIn, storeOf } from "./scope.ts";

type Call = Parameters<Command["run"]>[0];

function settingOf(set: string): StepSetting {
  const at = set.indexOf("=");
  const adds = at > 0 && set[at - 1] === "+";
  const target = set.slice(0, adds ? at - 1 : at).trim();
  if (at < 1 || !target.includes(".")) return wrongUsage(`--set ${set}: write STEP.KEY=VALUE, or STEP.KEY+=TEXT`);
  const text = set.slice(at + 1);
  return { target, to: adds ? { added: text } : { typed: text } };
}

function askedIn({ args, values, scope }: Call): Regenerate {
  const changes = { sets: (values.set ?? []).map(settingOf), newSeed: values["new-seed"] ?? false };
  if (values.request === undefined) {
    if (args.length === 0) return wrongUsage("asset regenerate needs an ASSET, or --request ID");
    const comment =
      values.comment?.trim() ||
      wrongUsage("asset regenerate needs --comment TEXT: what is wrong, in the person's words");
    const version = versionNumber(values.version);
    return {
      assets: args,
      comment,
      ...changes,
      ...(values.from === undefined ? {} : { from: values.from }),
      ...(version === undefined ? {} : { version }),
    };
  }
  if (args.length || [values.comment, values.from, values.version].some((each) => each !== undefined))
    return wrongUsage("--request gives the assets, the comment, the step and the version: leave them out");
  const { assets, comment, from, version } = openRequest(storeOf(scope()), values.request);
  return {
    assets,
    comment,
    ...changes,
    ...(from === undefined ? {} : { from }),
    ...(version === undefined ? {} : { version }),
  };
}

function queued(scope: Scope, plan: Plan, request: string | undefined): Promise<Regenerated> | Regenerated {
  if (request === undefined) return queuePlan(scope, plan);
  const store = storeOf(scope);
  return changingRequests(store, () => {
    openRequest(store, request);
    const answer = queuePlan(scope, plan);
    closeRequest(store, request, { state: "done", batches: answer.batches.map(({ batch }) => batch) });
    return answer;
  });
}

async function started(scope: Scope, batch: QueuedBatch): Promise<QueuedBatch> {
  const store = storeOf(scope);
  if (batch.state !== "queued") return batch;
  if (isHeld(runnerLockName(store))) return { ...batch, reason: "a run works on the store" };
  const report = await runLocally(store, batch.batch, (message) => console.error(`${NAME}: ${message}`), {
    startedBy: agentNamed(scope.agentTask ?? COMMAND_LINE_AGENT),
  });
  const { next: again, ...rest } = batch;
  const failed = report.failed[0];
  const problem = failed ? `${failed.stage} of ${failed.asset}: ${failed.error}` : report.refused[0]?.reason;
  if (problem) return { ...rest, state: "failed", reason: problem, ...(again ? { next: again } : {}) };
  const waiting = report.waiting[0];
  if (!waiting) return { ...rest, state: "done" };
  const reason = `${waiting.stage} of ${waiting.asset}: ${waiting.reason}`;
  return { ...rest, state: "waiting", reason, next: commandIn(scope, "status --text") };
}

const regenerate: Command["run"] = async (call): Promise<Regenerated> => {
  const scope = call.scope();
  const plan = planOf(scope, askedIn(call));
  if (call.values["dry-run"]) return dryRunAnswer(plan);
  const answer = await queued(scope, plan, call.values.request);
  const batches: QueuedBatch[] = [];
  for (const batch of answer.batches) batches.push(await started(scope, batch));
  return { ...answer, batches };
};

const openIn = (scope: Scope) => readRequests(storeOf(scope)).filter(({ state }) => state === "open");

export const REGENERATE_COMMANDS: Record<string, Command> = {
  "asset regenerate": {
    usage: "asset regenerate [ASSET...]",
    help: "make a new version of each ASSET: the steps of its newest version, or of --version N, run again with their recorded settings, and the old version stays. --comment TEXT says what is wrong and is recorded, never read as a setting; --set STEP.KEY=VALUE (repeats; a JSON value, else text) changes a setting, --set STEP.KEY+=TEXT adds to a recorded text, --new-seed gives every recorded seed the smallest one not used yet; --from STEP keeps the steps before it. A new version that rents is queued on hold with its cost, any other one is run; --dry-run says the plan and the cost and queues nothing; --request ID answers a request of the page, with its assets, comment, step and version. It approves nothing",
    run: regenerate,
    line: (result: Regenerated, titleOf: TitleOf) => regeneratedLines(result, titleOf),
    failed: ({ batches }: Regenerated) => batches.some(({ state }) => state === "failed"),
  },
  "asset requests": {
    usage: "asset requests",
    help: "the open requests a person recorded on the page: what is wrong with which assets, for an agent to answer with asset regenerate --request ID; a request approves nothing, not even its cost",
    run: ({ scope }) => ({ requests: openIn(scope()) }),
    line: ({ requests }: { requests: RegenerateRequest[] }) =>
      requests.map(requestLine).join("\n") || "no open request",
  },
  "asset request-dismiss": {
    usage: "asset request-dismiss ID",
    help: "close a request without running anything, with --reason TEXT",
    run: ({ args: [id], values, scope }) => {
      const reason = values.reason?.trim() || wrongUsage("asset request-dismiss needs --reason TEXT");
      const store = storeOf(scope());
      return changingRequests(store, () => closeRequest(store, id as string, { state: "dismissed", reason }));
    },
    line: ({ id }: RegenerateRequest) => `${id} dismissed`,
  },
};
