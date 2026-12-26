import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { PIPELINE } from "../runner/pipeline-folder.ts";
import { readQueue, Refusal } from "../runner/queue.ts";
import { type Proposal, Proposals } from "../schema/references.ts";
import { listAssets, readJson } from "../store.ts";

export const PROPOSALS_FILE = `${PIPELINE}/proposals.json`;
export const MAX_PROPOSALS = 500;
export const PROPOSAL_ID_BYTES = 6;

export const isOnlyALink = ({ state, prompt }: Proposal) => state === "created" && !prompt;

type Queue = ReturnType<typeof readQueue>;

export const assetNames = (store: string, queue: Queue = readQueue(store)): Set<string> =>
  new Set([...listAssets(store), ...queue.flatMap(({ batch }) => batch.assets.map(({ id }) => id))]);

function tiedToTheirAssets(store: string, proposals: Proposal[], queue?: Queue): Proposal[] {
  if (!proposals.some(({ state }) => state === "proposed")) return proposals;
  const made = assetNames(store, queue);
  return proposals.map((row) =>
    row.state === "proposed" && made.has(row.name) ? { ...row, state: "created", asset: row.name } : row,
  );
}

export function readProposals(store: string, queue?: Queue): Proposal[] {
  const path = join(store, PROPOSALS_FILE);
  return existsSync(path) ? tiedToTheirAssets(store, parse(Proposals, readJson(path), path).proposals, queue) : [];
}

export function saveProposals(store: string, proposals: Proposal[]) {
  if (proposals.filter(({ state }) => state === "proposed").length > MAX_PROPOSALS)
    throw new Refusal(`the list holds at most ${MAX_PROPOSALS} assets that wait: create or dismiss some first`, {
      code: "list-full",
      limit: MAX_PROPOSALS,
    });
  writeJsonAtomic(
    join(store, PROPOSALS_FILE),
    parse(Proposals, { version: 1, proposals } satisfies Proposals, PROPOSALS_FILE),
  );
}

export const groupSource = (group: string) => `group ${group}`;

export function followRenamedGroup(store: string, from: string, to: string) {
  const proposals = readProposals(store);
  if (!to || !proposals.some((row) => row.from === groupSource(from))) return;
  saveProposals(
    store,
    proposals.map((row) => (row.from === groupSource(from) ? { ...row, from: groupSource(to) } : row)),
  );
}
