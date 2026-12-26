import { isDeepStrictEqual } from "node:util";
import { NAME } from "./compat.ts";
import { PREVIEW_STAGE } from "./designs.ts";
import { hashesOnDisk } from "./files-as-made.ts";
import type { StepOfRound } from "./review-asks.ts";
import { own } from "./runner/files.ts";
import { loadManifest } from "./runner/plan.ts";
import { Refusal } from "./runner/queue.ts";
import { type BeforeWriting, type Outputs, seenValue } from "./seen.ts";

export type Showing = StepOfRound & { asset: string; seen: string | undefined; isRequired: boolean };

const drawnAgain = (asset: string) => `${asset} was drawn again since it was shown`;

export function outputsAsShown(store: string, showing: Showing): Outputs | undefined {
  const { asset, round, stage, seen, isRequired } = showing;
  const outputs = own(own(loadManifest(store, asset)?.rounds ?? {}, round)?.stages ?? {}, stage)?.outputs;
  const onDisk = outputs && hashesOnDisk(store, { asset, stage, outputs });
  if (!outputs || !onDisk) return undefined;
  const sheet =
    stage === PREVIEW_STAGE
      ? `${NAME} sheet previews ${asset}`
      : `${NAME} sheet asset ${asset} (for an older version: ${NAME} asset compare ${asset} N M --json)`;
  if (seen === undefined && !isRequired) return undefined;
  if (seen === undefined)
    throw new Refusal(`this needs --seen VALUE: show ${asset} with ${sheet}, which prints it; nothing changed`);
  if (seen !== seenValue(onDisk))
    throw new Refusal(`${drawnAgain(asset)}: show it again with ${sheet}; nothing changed`);
  return { ...outputs };
}

export function onlyAsShown(store: string, showing: Showing): BeforeWriting {
  const shown = outputsAsShown(store, showing);
  return (current) => {
    if (shown && !isDeepStrictEqual(shown, { ...current })) throw new Refusal(drawnAgain(showing.asset));
  };
}
