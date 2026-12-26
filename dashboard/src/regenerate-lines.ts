import type { PlannedStep } from "../../core/src/regenerate.ts";
import type { TitleOf } from "../../core/src/runner/titles.ts";
import type { RegenerateRequest } from "../../core/src/schema/regenerate.ts";
import type { SettingChange } from "../../core/src/setting-changes.ts";
import { costLines } from "./dry-run.ts";
import type { PlannedAsset, QueuedBatch, Regenerated } from "./regenerate.ts";
import { localDay } from "./status.ts";
import { arrow, LONGEST_VALUE, valueText } from "./version-lines.ts";

const SAYS = {
  runs: "runs again",
  kept: "kept",
  stays: "not part of it",
  waits: "waits",
  cannot: "cannot be repeated",
};

function changeText({ key, old, new: now, added }: SettingChange): string {
  const isCut = typeof now === "string" && now.length > LONGEST_VALUE;
  return added !== undefined && isCut
    ? `${key}: + ${JSON.stringify(added)}`
    : `${key}: ${arrow(valueText(old), valueText(now))}`;
}

function stepLine({ label, does, reason, changes }: PlannedStep): string {
  const facts = does === "runs" ? changes.map(changeText).join(", ") || "same settings" : reason;
  return ["", label, SAYS[does], ...(facts ? [facts] : [])].join("  ");
}

function assetLines({ asset, version, from_version, steps }: PlannedAsset): string[] {
  const added = steps.filter(({ does, reason }) => does === "cannot" && reason?.startsWith("made outside"));
  return [
    `${asset} → Version ${version}, from Version ${from_version}`,
    ...steps.map(stepLine),
    ...added.map(({ label }) => `  Version ${version} waits for a new file for ${label}`),
  ];
}

function batchLines({ title, state, reason, release, next, warning }: QueuedBatch): string[] {
  return [
    `${title}: ${state}${reason ? ` (${reason})` : ""}`,
    ...(release ? [`  release it: ${release}`] : []),
    ...(next ? [`  ${release ? "then start it" : "next"}: ${next}`] : []),
    ...(warning ? [`  warning: ${warning}`] : []),
  ];
}

export function regeneratedLines({ assets, costs, batches, title, dry_run }: Regenerated, titleOf: TitleOf): string {
  const readable: TitleOf = (batch) => (dry_run ? title : titleOf(batch));
  return [
    ...assets.flatMap(assetLines),
    ...(costs.length ? costs.flatMap((cost) => costLines(cost, readable)) : ["No GPU is rented: nothing is billed."]),
    ...batches.flatMap(batchLines),
    ...(dry_run ? ["dry run: nothing was queued"] : []),
    "Nothing is approved: every result waits for its review.",
  ].join("\n");
}

export const requestLine = ({ id, assets, comment, from, version, asked_by, asked_at }: RegenerateRequest): string =>
  [
    id,
    assets.join(", "),
    `"${comment}"`,
    ...(version === undefined ? [] : [`from Version ${version}`]),
    ...(from === undefined ? [] : [`starting at ${from}`]),
    `asked by ${asked_by}, ${localDay(new Date(asked_at))}`,
  ].join("  ");
