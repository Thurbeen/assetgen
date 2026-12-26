import { designsIn, PREVIEW_STAGE } from "./designs.ts";
import type { Outputs } from "./seen.ts";
import { GATE_2_STAGE, seedsOf, WINNER_STAGE } from "./seeds.ts";

export function needsAPick({ stage, outputs }: { stage: string; outputs: Outputs }): boolean {
  const files = Object.keys(outputs);
  if (stage === PREVIEW_STAGE) return designsIn(files) > 1;
  return stage === WINNER_STAGE || (stage === GATE_2_STAGE && seedsOf(files).size > 1);
}
