import { randomBytes } from "node:crypto";
import { readQueue, Refusal } from "../runner/queue.ts";
import { NAME_PATTERN } from "../schema/common.ts";
import { type AssetLink, LIMITS, type Proposal } from "../schema/references.ts";
import { listAssets, readManifest } from "../store.ts";
import { changingStyle, readLibrary } from "./library.ts";
import { isOnlyALink, PROPOSAL_ID_BYTES, readProposals, saveProposals } from "./proposals-file.ts";

const UNKNOWN_KIND = "unknown";
const FITS_A_ROW = new RegExp(`(?=^.{1,${LIMITS.assetName}}$)${NAME_PATTERN}`);

const isCreatedAs = (asset: string) => (row: Proposal) => row.state === "created" && row.asset === asset;
const ideasOf = (proposals: Proposal[], asset: string) =>
  proposals.filter(isCreatedAs(asset)).flatMap(({ entries }) => entries);

export type Linked = { asset: string; entries: string[] };

export const linkedLine = ({ asset, entries }: Linked): string => `${asset} comes from ${entries.join(", ")}`;

const without = (names: string[], known: Set<string>) => [...new Set(names)].filter((name) => !known.has(name));
export const repeated = (names: string[]) => [...new Set(names.filter((name, at) => names.indexOf(name) !== at))];

function manifestKind(store: string, asset: string): string | undefined {
  try {
    return readManifest(store, asset).manifest.kind || undefined;
  } catch {
    return undefined;
  }
}

const queuedKinds = (store: string) =>
  new Map(readQueue(store).flatMap(({ batch }) => batch.assets.map(({ id, kind }) => [id, kind] as const)));

function refuseWhatCannotBeLinked(store: string, links: AssetLink[], queued: Map<string, string>) {
  const names = links.map(({ asset }) => asset);
  const assets = without(names, new Set([...listAssets(store), ...queued.keys()]));
  const ideas = without(
    links.flatMap(({ entries }) => entries),
    new Set(readLibrary(store).map(({ id }) => id)),
  );
  const twice = repeated(names);
  const unfit = names.filter((name) => !assets.includes(name) && !FITS_A_ROW.test(name));
  const reasons = [
    ...(assets.length ? [`no asset ${assets.join(", ")} in the store`] : []),
    ...(ideas.length ? [`no idea ${ideas.join(", ")} in the library`] : []),
    ...(unfit.length
      ? [
          `${unfit.join(", ")} cannot be linked: the name takes at most ${LIMITS.assetName} letters, digits, dots, underscores, pluses and hyphens, a letter or digit first`,
        ]
      : []),
    ...(twice.length ? [`${twice.join(", ")} named twice`] : []),
  ];
  if (reasons.length) throw new Refusal(`${reasons.join("; ")}: nothing was linked`, { code: "not-found" });
}

function linkWhileHeld(store: string, links: AssetLink[], by: string): { linked: Linked[] } {
  const queued = queuedKinds(store);
  refuseWhatCannotBeLinked(store, links, queued);
  const linked = links.map(({ asset, entries }) => ({ asset, entries: [...new Set(entries)] }));
  const proposals = readProposals(store);
  const earlier = new Map(proposals.filter(isOnlyALink).map((row) => [row.asset, row.id]));
  const rows = new Map(
    linked.map(({ asset, entries }): [string, Proposal] => {
      const id = earlier.get(asset) ?? randomBytes(PROPOSAL_ID_BYTES).toString("hex");
      const kind = queued.get(asset) || manifestKind(store, asset) || UNKNOWN_KIND;
      return [
        id,
        {
          id,
          state: "created",
          name: asset,
          kind,
          prompt: "",
          entries,
          asset,
          proposed_by: by,
          proposed_at: new Date().toISOString(),
        },
      ];
    }),
  );
  saveProposals(store, [...new Map([...proposals.map((row) => [row.id, row] as const), ...rows]).values()]);
  return { linked };
}

export const linkAssets = (store: string, links: AssetLink[], by: string): Promise<{ linked: Linked[] }> =>
  changingStyle(store, () => linkWhileHeld(store, links, by));

export type GivenPictures = { asset: string; sha256s: string[] };

export async function linkToIdeasOfPictures(store: string, given: GivenPictures[], by: string): Promise<Linked[]> {
  if (!given.some(({ sha256s }) => sha256s.length)) return [];
  return changingStyle(store, () => {
    const library = readLibrary(store);
    const proposals = readProposals(store);
    const found = given
      .map(({ asset, sha256s }) => {
        const known = new Set(ideasOf(proposals, asset));
        const entries = library
          .filter(({ id, picture }) => picture && sha256s.includes(picture.sha256) && !known.has(id))
          .map(({ id }) => id);
        return { asset, entries };
      })
      .filter(({ asset, entries }) => entries.length && FITS_A_ROW.test(asset));
    if (!found.length) return [];
    const linkedOnly = proposals.filter(isOnlyALink);
    linkWhileHeld(
      store,
      found.map(({ asset, entries }) => ({ asset, entries: [...ideasOf(linkedOnly, asset), ...entries] })),
      by,
    );
    return found;
  });
}

export const unlinkAsset = (store: string, asset: string, ideas: string[]): Promise<Linked & { removed: string[] }> =>
  changingStyle(store, () => {
    const proposals = readProposals(store);
    const isOfAsset = isCreatedAs(asset);
    const linked = [...new Set(ideasOf(proposals, asset))];
    if (!linked.length) throw new Refusal(`${asset} is linked to no idea`, { code: "not-found" });
    const strangers = without(ideas, new Set(linked));
    if (strangers.length)
      throw new Refusal(`${asset} is not linked to ${strangers.join(", ")}: nothing was unlinked`, {
        code: "not-found",
      });
    const removed = ideas.length ? [...new Set(ideas)] : linked;
    const isKept = (id: string) => !removed.includes(id);
    saveProposals(
      store,
      proposals
        .map((row) => (isOfAsset(row) ? { ...row, entries: row.entries.filter(isKept) } : row))
        .filter((row) => !(isOfAsset(row) && isOnlyALink(row) && !row.entries.length)),
    );
    return { asset, entries: linked.filter(isKept), removed };
  });
