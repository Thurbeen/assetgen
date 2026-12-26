import { existsSync } from "node:fs";
import { fileIn, notFoundIn, placeOf } from "./bulk.ts";
import { PREVIEW_STAGE } from "./designs.ts";
import type { Outputs } from "./seen.ts";
import { sha256OfFileSync } from "./runner/file-hash.ts";

type MadeStep = { asset: string; stage: string; outputs: Outputs };

function filesToJudge(store: string, { asset, stage, outputs }: MadeStep): Outputs {
  if (stage !== PREVIEW_STAGE) return outputs;
  const left = Object.entries(outputs).filter(([path]) => existsSync(fileIn(store, `${asset}/${path}`)));
  return left.length ? Object.fromEntries(left) : outputs;
}

export const firstMissing = (store: string, step: MadeStep): string | undefined =>
  Object.keys(filesToJudge(store, step))
    .map((path) => `${step.asset}/${path}`)
    .find((path) => !existsSync(fileIn(store, path)));

export const whyNotToJudge = (store: string, step: MadeStep): string | undefined =>
  whatChangedOnDisk(store, step.asset, filesToJudge(store, step));

const whyUnread = (store: string, path: string) =>
  placeOf(store, path) === "missing"
    ? `its file was ${notFoundIn(store)}: ${path}`
    : `its file cannot be read: ${path}`;

function hashOnDisk(path: string): string | undefined {
  try {
    return sha256OfFileSync(path);
  } catch {
    return undefined;
  }
}

export function hashesOnDisk(store: string, step: MadeStep): Outputs | undefined {
  const found: Outputs = {};
  for (const path of Object.keys(filesToJudge(store, step))) {
    const sha256 = hashOnDisk(fileIn(store, `${step.asset}/${path}`));
    if (sha256 === undefined) return undefined;
    found[path] = sha256;
  }
  return found;
}

export function whatChangedOnDisk(store: string, asset: string, outputs: Outputs): string | undefined {
  for (const [path, sha256] of Object.entries(outputs)) {
    const found = hashOnDisk(fileIn(store, `${asset}/${path}`));
    if (found === undefined) return whyUnread(store, `${asset}/${path}`);
    if (found !== sha256) return `its file changed since it was made: ${asset}/${path}`;
  }
  return undefined;
}
