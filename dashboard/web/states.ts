export type ChipState = "queued" | "running" | "waiting-for-you" | "blocked" | "done" | "failed";

export const CHIP_ORDER: ChipState[] = ["failed", "waiting-for-you", "running", "blocked", "queued", "done"];

export const CHIP_LABEL: Record<ChipState, string> = {
  queued: "queued",
  running: "running",
  "waiting-for-you": "waiting for you",
  blocked: "blocked",
  done: "done",
  failed: "failed",
};

export type ChipStep = {
  kind: "stage" | "gate";
  stage: string;
  gate?: string;
  state: "queued" | "running" | "stopped" | "done" | "failed";
  progress?: { step?: number; total?: number };
};

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const withPercent = (text: string, percent: number | undefined) =>
  percent === undefined ? text : `${text} · ${percent} %`;

export function chipText(state: ChipState, count?: number, percent?: number): string {
  return withPercent(
    `${count === undefined ? "" : `${count} `}${CHIP_LABEL[state]}`,
    state === "running" ? percent : undefined,
  );
}

export function stateChip(state: ChipState, more: { count?: number; percent?: number; reason?: string } = {}): string {
  const title = more.reason ? ` title="${esc(more.reason)}"` : "";
  return `<span class="badge state-chip s-${state}" data-state="${state}"${title}>${esc(chipText(state, more.count, more.percent))}</span>`;
}

export function stepChipState(step: ChipStep, steps: ChipStep[]): ChipState {
  if (step.state === "stopped") return "blocked";
  if (step.state !== "queued") return step.state;
  const decided = steps.some((other) => other.kind === "stage" && other.stage === step.stage && other.state === "done");
  return step.kind === "gate" && step.gate === "owner" && decided ? "waiting-for-you" : "queued";
}

export function stepPercent(step: ChipStep): number | undefined {
  const { step: done, total } = step.progress ?? {};
  return step.state === "running" && done !== undefined && total
    ? Math.min(100, Math.round((done / total) * 100))
    : undefined;
}
