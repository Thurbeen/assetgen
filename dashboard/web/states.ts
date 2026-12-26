import { duration } from "./estimate.ts";

export type ChipState = "queued" | "running" | "waiting-for-you" | "blocked" | "done" | "failed";

export const CHIP_ORDER: ChipState[] = ["failed", "waiting-for-you", "running", "queued", "blocked", "done"];

const leadChip = (counts: Record<ChipState, number>): ChipState | undefined =>
  CHIP_ORDER.find((name) => counts[name] > 0);

export const cannotRun = ({ counts, ran }: { counts: Record<ChipState, number>; ran: boolean }) =>
  leadChip(counts) === "blocked" && !ran;

export const CHIP_LABEL: Record<ChipState, string> = {
  queued: "queued",
  running: "running",
  "waiting-for-you": "waiting for you",
  blocked: "blocked",
  done: "done",
  failed: "failed",
};

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const withPercent = (text: string, percent: number | undefined) =>
  percent === undefined ? text : `${text} · ${percent} %`;

const withAhead = (text: string, ahead: number | undefined, startsIn: number | undefined) =>
  ahead === undefined
    ? text
    : `${text} · ${ahead} ahead${startsIn === undefined ? "" : ` · starts in ${duration(startsIn)}`}`;

export function chipText(
  state: ChipState,
  count?: number,
  percent?: number,
  ahead?: number,
  startsIn?: number,
): string {
  return withAhead(
    withPercent(
      `${count === undefined ? "" : `${count} `}${CHIP_LABEL[state]}`,
      state === "running" ? percent : undefined,
    ),
    state === "queued" ? ahead : undefined,
    startsIn,
  );
}

export function stateChip(
  state: ChipState,
  more: { said?: string; count?: number; percent?: number; reason?: string; ahead?: number; startsIn?: number } = {},
): string {
  const title = more.reason ? ` title="${esc(more.reason)}"` : "";
  const count = more.count === undefined ? "" : ` data-count="${more.count}"`;
  return `<span class="badge state-chip s-${state}" data-state="${state}"${count}${title}>${esc(more.said ?? chipText(state, more.count, more.percent, more.ahead, more.startsIn))}</span>`;
}

export function runChip<S extends { chip: ChipState }>(run: {
  state: string;
  steps: S[];
}): {
  chip: ChipState;
  step?: S;
} {
  if (run.state === "refused") return { chip: "failed" };
  for (const chip of CHIP_ORDER.filter((name) => name !== "done")) {
    const step = run.steps.find((candidate) => candidate.chip === chip);
    if (step) return { chip, step };
  }
  return { chip: "done" };
}

export function stepPercent(step: { state: string; progress?: { step?: number; total?: number } }): number | undefined {
  const { step: done, total } = step.progress ?? {};
  return step.state === "running" && done !== undefined && total
    ? Math.min(100, Math.round((done / total) * 100))
    : undefined;
}

type ReviewStep = {
  kind: "stage" | "gate";
  stage: string;
  gate?: string;
  state: string;
  chip: ChipState;
  notAsked?: { why: string };
};

export const isLeftOut = (steps: ReviewStep[], gate: ReviewStep) =>
  gate.notAsked !== undefined &&
  steps.some((step) => step.kind === "stage" && step.stage === gate.stage && step.state === "done");

export const canBeReviewed = (steps: ReviewStep[], gate: ReviewStep) =>
  awaitsReview(steps, gate) || isLeftOut(steps, gate);

export const awaitsReview = (steps: ReviewStep[], gate: ReviewStep) =>
  gate.kind === "gate" &&
  gate.gate !== "checks" &&
  gate.notAsked === undefined &&
  (gate.chip === "waiting-for-you" || gate.chip === "queued") &&
  steps.some((step) => step.kind === "stage" && step.stage === gate.stage && step.state === "done");
