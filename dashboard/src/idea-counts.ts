import { usesByEntry } from "../../core/src/references/create.ts";
import { readLibrary } from "../../core/src/references/library.ts";
import { readProposals } from "../../core/src/references/proposals-file.ts";

export type IdeaCounts = { total: number; drafts: number; wanted: number; assets_from_no_idea: number };

export function ideaCounts(store: string, assets: string[]): IdeaCounts {
  const library = readLibrary(store);
  const uses = usesByEntry(store);
  const fromAnIdea = new Set(library.flatMap(({ id }) => (uses.get(id) ?? []).map(({ asset }) => asset)));
  return {
    total: library.length,
    drafts: library.filter(({ state }) => state === "draft").length,
    wanted: readProposals(store).filter(({ state }) => state === "proposed").length,
    assets_from_no_idea: assets.filter((asset) => !fromAnIdea.has(asset)).length,
  };
}

const counted = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export const ideaCountsLine = ({ total, drafts, wanted, assets_from_no_idea: loose }: IdeaCounts): string =>
  [
    `${counted(total, "idea")}, ${counted(drafts, "draft")}`,
    `${counted(wanted, "wanted asset")} not created`,
    `${counted(loose, "asset comes", "assets come")} from no idea`,
  ].join("; ");
