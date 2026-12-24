import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { kindOf, type ProjectConfig } from "../project/index.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { PIPELINE, readQueue, Refusal } from "../runner/queue.ts";
import {
  LIMITS,
  Proposal,
  type ProposalEdit,
  Proposals,
  type ProposedRow,
  type Reference,
} from "../schema/references.ts";
import { readJson } from "../store.ts";
import { MAX_STYLE_IMAGES } from "../workers/klein/style.ts";
import { type Created, chosen, createWhileHeld, refusingInWords } from "./create.ts";
import { changingStyle, readLibrary } from "./library.ts";
import { shortNameFrom } from "./names.ts";

export const PROPOSALS_FILE = `${PIPELINE}/proposals.json`;
export const MAX_PROPOSALS = 500;

const ID_BYTES = 6;
const USUAL_KIND = "prop";
const UNNAMED = "asset";
const SUFFIX_ROOM = 4;

export function readProposals(store: string): Proposal[] {
  const path = join(store, PROPOSALS_FILE);
  return existsSync(path) ? parse(Proposals, readJson(path), path).proposals : [];
}

function save(store: string, proposals: Proposal[]) {
  if (proposals.length > MAX_PROPOSALS)
    throw new Refusal(`the list holds at most ${MAX_PROPOSALS} proposed assets`, {
      code: "list-full",
      limit: MAX_PROPOSALS,
    });
  writeJsonAtomic(
    join(store, PROPOSALS_FILE),
    parse(Proposals, { version: 1, proposals } satisfies Proposals, PROPOSALS_FILE),
  );
}

type Source = { from: string; title: string; about: string; ideas: Reference[] };

function sourcesOf(ready: Reference[]): Source[] {
  const groups = [...new Set(ready.map(({ group }) => group))].filter(Boolean).map((group) => {
    const ideas = ready.filter((idea) => idea.group === group);
    const written = ideas.find(({ kind }) => kind === "text") ?? ideas.find(({ note }) => note);
    return { from: `group ${group}`, title: group, about: [group, written?.note].filter(Boolean).join(": "), ideas };
  });
  const alone = ready
    .filter(({ group, kind }) => !group && kind === "text")
    .map((idea) => ({ from: `idea ${idea.id}`, title: idea.title, about: idea.note, ideas: [idea] }));
  return [...groups, ...alone];
}

function drawnFrom(ideas: Reference[]): string[] {
  const pictures = ideas
    .filter(({ picture }) => picture)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned))
    .slice(0, MAX_STYLE_IMAGES);
  return [...pictures, ...ideas.filter(({ picture }) => !picture)].map(({ id }) => id);
}

const sameIdeas = (a: string[], b: string[]) => [...a].sort().join() === [...b].sort().join();

function freeName(title: string, isTaken: (name: string) => boolean): string {
  const wanted = shortNameFrom(title, LIMITS.assetName - SUFFIX_ROOM) || UNNAMED;
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? wanted : `${wanted}-${n}`;
    if (!isTaken(name)) return name;
  }
}

function namesIn(store: string, proposals: Proposal[]): Set<string> {
  return new Set([
    ...proposals.filter(({ state }) => state !== "dismissed").map(({ name }) => name),
    ...readQueue(store).flatMap(({ batch }) => batch.assets.map(({ id }) => id)),
  ]);
}

const proposed = (row: ProposedRow, by: string, from?: string): Proposal => ({
  id: randomBytes(ID_BYTES).toString("hex"),
  version: 1,
  state: "proposed",
  ...row,
  ...(from === undefined ? {} : { from }),
  proposed_by: by,
  proposed_at: new Date().toISOString(),
});

function checked(store: string, project: ProjectConfig, row: Proposal, edit: ProposalEdit): Proposal {
  const clean = parse(Proposal, { ...row, prompt: row.prompt.trim() }, "the proposed asset");
  if (!clean.prompt) throw new Refusal("the proposed asset needs a prompt: say what it is");
  if (edit.kind !== undefined) refusingInWords(() => kindOf(project, clean.kind));
  if (edit.entries !== undefined) chosen(readLibrary(store), clean.entries);
  return clean;
}

type Added = { added: Proposal[] };

export const proposeFromIdeas = (store: string, project: ProjectConfig, by: string): Promise<Added> =>
  changingStyle(store, () => {
    const proposals = readProposals(store);
    const names = namesIn(store, proposals);
    const kind = USUAL_KIND in project.kinds ? USUAL_KIND : (Object.keys(project.kinds)[0] ?? "");
    const added: Proposal[] = [];
    for (const { from, title, about, ideas } of sourcesOf(
      readLibrary(store).filter(({ state }) => state === "ready"),
    )) {
      const entries = drawnFrom(ideas);
      if (proposals.some((row) => row.from === from || sameIdeas(row.entries, entries))) continue;
      const name = freeName(title, (wanted) => names.has(wanted) || existsSync(join(store, wanted)));
      names.add(name);
      added.push(proposed({ name, kind, prompt: about.slice(0, LIMITS.note), entries }, by, from));
    }
    if (added.length) save(store, [...proposals, ...added]);
    return { added };
  });

export const proposeAssets = (store: string, project: ProjectConfig, rows: ProposedRow[], by: string): Promise<Added> =>
  changingStyle(store, () => {
    const added = rows.map((row) => checked(store, project, proposed(row, by), row));
    save(store, [...readProposals(store), ...added]);
    return { added };
  });

function openRow(proposals: Proposal[], id: string): Proposal {
  const row = proposals.find((candidate) => candidate.id === id);
  if (!row) throw new Refusal(`no proposed asset ${id} in the list`, { code: "not-found" });
  if (row.state === "created") throw new Refusal(`${row.name} is already created: it no longer changes here`);
  return row;
}

const replacing = (proposals: Proposal[], row: Proposal) =>
  proposals.map((before) => (before.id === row.id ? row : before));

export const editProposal = (
  store: string,
  project: ProjectConfig,
  id: string,
  edit: ProposalEdit,
): Promise<Proposal> =>
  changingStyle(store, () => {
    const proposals = readProposals(store);
    const before = openRow(proposals, id);
    const wanted = { ...before, ...edit, version: before.version + 1 };
    const isDecisionOnly = Object.keys(edit).every((field) => field === "state");
    const after = isDecisionOnly ? wanted : checked(store, project, wanted, edit);
    save(store, replacing(proposals, after));
    return after;
  });

export type Shown = { id: string; version: number };

export const createProposed = (
  store: string,
  project: ProjectConfig,
  shown: Shown,
): Promise<{ proposal: Proposal; created: Created }> =>
  changingStyle(store, () => {
    const proposals = readProposals(store);
    const row = openRow(proposals, shown.id);
    if (row.state !== "proposed" || row.version !== shown.version)
      throw new Refusal(`${row.name} changed since it was shown: look at it again`, { code: "changed" });
    const { name, kind, prompt, entries } = row;
    const created = createWhileHeld(store, project, { id: name, kind, prompt, entries });
    const proposal: Proposal = { ...row, version: row.version + 1, state: "created", asset: created.asset };
    save(store, replacing(proposals, proposal));
    return { proposal, created };
  });
