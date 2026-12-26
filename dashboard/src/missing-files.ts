import { NAME } from "../../core/src/compat.ts";
import { firstMissing } from "../../core/src/files-as-made.ts";
import { loadManifest } from "../../core/src/runner/plan.ts";
import type { Command } from "./cli.ts";
import { storeOf } from "./scope.ts";
import { type Placed, rowsOf } from "./standing.ts";
import { steps } from "./steps.ts";

export type WithoutFile = { asset: string; version: number; round: string; stage: string; path: string };

export function missingFileOf(store: string, asset: string, round: string, stage: string): string | undefined {
  const outputs = loadManifest(store, asset)?.rounds[round]?.stages[stage]?.outputs;
  return outputs && firstMissing(store, { asset, stage, outputs });
}

export function resultsWithoutFiles(store: string, rows: Placed[]): WithoutFile[] {
  const found = new Map<string, WithoutFile>();
  for (const { asset, run, step } of rows) {
    const { notAsked, stage, round = run.round } = step;
    if (notAsked?.why !== "file missing") continue;
    const path = missingFileOf(store, asset, round, stage);
    if (path) found.set(`${asset}/${round}/${stage}`, { asset, version: notAsked.version, round, stage, path });
  }
  return [...found.values()];
}

export const MISSING_COMMAND = `${NAME} asset missing`;

export const cannotBeJudged = (count: number) =>
  `${count} ${count === 1 ? "result" : "results"} cannot be judged: ${count === 1 ? "its file is" : "their files are"} missing. Bring the file back, or draw it again`;

const redoOf = ({ asset, round, stage }: WithoutFile) =>
  `${NAME} review redo ${asset} ${round} ${stage} --comment "its file is missing"`;

export const MISSING_FILES: Record<string, Command> = {
  "asset missing": {
    usage: "asset missing",
    help: "the results that nobody can judge because their file is missing: asset, version and path. Bring the file back and they ask again, or draw them again with review redo",
    run: ({ scope }) => ({ missing: resultsWithoutFiles(storeOf(scope()), rowsOf(steps(scope().config))) }),
    line: ({ missing }: { missing: WithoutFile[] }) =>
      missing.length === 0
        ? "no result is without its file"
        : [
            ...missing.map(
              (each) => `${each.asset}  Version ${each.version}  ${each.path}\n  to draw it again: ${redoOf(each)}`,
            ),
            cannotBeJudged(missing.length),
          ].join("\n"),
  },
};
