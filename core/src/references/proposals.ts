import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { kindOf, type ProjectConfig } from "../project/index.ts";
import { Refusal } from "../runner/queue.ts";
import { LIMITS, Proposal, type ProposalEdit, type ProposedRow, type Reference } from "../schema/references.ts";
import { MAX_STYLE_IMAGES } from "../workers/klein/style.ts";
import { createWhileHeld, planned, poseOf, refuseDrafts, refusingInWords, withSubject } from "./create.ts";
import { changingStyle, readLibrary } from "./library.ts";
import { ideasByLinkedAsset, repeated } from "./links.ts";
import { nameFrom, shortNameFrom } from "./names.ts";
import { assetNames, groupSource, PROPOSAL_ID_BYTES, readProposals, saveProposals } from "./proposals-file.ts";

const USUAL_KIND = "prop";
const UNNAMED = "asset";
const PROPOSED_NAME = 24;

const tidied = (text: string) => text.replaceAll("\r\n", "\n").trim();

type Source = { from: string; title: string; about: string; ideas: Reference[] };

function sourcesOf(ready: Reference[]): Source[] {
  const groups = [...new Set(ready.map(({ group }) => group))].filter(Boolean).map((group) => {
    const ideas = ready.filter((idea) => idea.group === group);
    const written = ideas.find(({ kind }) => kind === "text") ?? ideas.find(({ note }) => note);
    return { from: groupSource(group), title: group, about: [group, written?.note].filter(Boolean).join(": "), ideas };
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
  const wanted = shortNameFrom(title, PROPOSED_NAME) || UNNAMED;
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? wanted : `${wanted}-${n}`;
    if (!isTaken(name)) return name;
  }
}

function namesIn(store: string, proposals: Proposal[]): Set<string> {
  return new Set([
    ...proposals.filter(({ state }) => state !== "dismissed").map(({ name }) => name),
    ...assetNames(store),
  ]);
}

const proposed = (row: ProposedRow, by: string, from?: string): Proposal => ({
  id: randomBytes(PROPOSAL_ID_BYTES).toString("hex"),
  state: "proposed",
  ...row,
  ...(from === undefined ? {} : { from }),
  proposed_by: by,
  proposed_at: new Date().toISOString(),
});

function checked(store: string, project: ProjectConfig, wanted: Proposal, edit: ProposalEdit): Proposal {
  const { subject, pose, ...rest } = wanted;
  const row = subject
    ? { ...rest, subject, ...(pose ? { pose } : {}), entries: withSubject(rest.entries, subject) }
    : rest;
  const valid = parse(Proposal, row, "the proposed asset");
  const { family, ...others } = valid;
  const clean = {
    ...others,
    name: nameFrom(valid.name),
    prompt: tidied(valid.prompt),
    ...(family?.trim() ? { family: family.trim() } : {}),
  };
  if (!clean.prompt) throw new Refusal("the proposed asset needs a prompt: say what it is");
  if (edit.kind !== undefined) refusingInWords(() => kindOf(project, clean.kind));
  if (edit.pose) poseOf(project, { ...clean, id: clean.name });
  if (edit.entries !== undefined || edit.subject) planned(readLibrary(store), clean.entries, clean.subject);
  return clean;
}

function refuseTakenNames(store: string, proposals: Proposal[], names: string[], outcome: string) {
  const made = assetNames(store);
  const wanted = new Set(proposals.filter(({ state }) => state === "proposed").map(({ name }) => name));
  const found: [string[], string][] = [
    [names.filter((name) => wanted.has(name)), "already wanted"],
    [names.filter((name) => made.has(name)), "already an asset"],
    [repeated(names), "named twice"],
  ];
  const reasons = found.filter(([taken]) => taken.length).map(([taken, why]) => `${taken.join(", ")} ${why}`);
  if (reasons.length) throw new Refusal(`${reasons.join("; ")}: ${outcome}`, { code: "name-taken" });
}

type Added = { added: Proposal[] };

export const proposeFromIdeas = (store: string, project: ProjectConfig, by: string): Promise<Added> =>
  changingStyle(store, () => {
    const proposals = readProposals(store);
    const linked = ideasByLinkedAsset(proposals);
    const names = namesIn(store, proposals);
    const kind = USUAL_KIND in project.kinds ? USUAL_KIND : (Object.keys(project.kinds)[0] ?? "");
    const added: Proposal[] = [];
    for (const { from, title, about, ideas } of sourcesOf(
      readLibrary(store).filter(({ state }) => state === "ready"),
    )) {
      const entries = drawnFrom(ideas);
      if (proposals.some((row) => row.from === from || sameIdeas(row.entries, entries))) continue;
      if (linked.some((ideas) => sameIdeas(ideas, entries))) continue;
      const name = freeName(title, (wanted) => names.has(wanted) || existsSync(join(store, wanted)));
      names.add(name);
      added.push(proposed({ name, kind, prompt: tidied(tidied(about).slice(0, LIMITS.note)), entries }, by, from));
    }
    if (added.length) saveProposals(store, [...proposals, ...added]);
    return { added };
  });

export const proposeAssets = (store: string, project: ProjectConfig, rows: ProposedRow[], by: string): Promise<Added> =>
  changingStyle(store, () => {
    const proposals = readProposals(store);
    const added = rows.map((row) => checked(store, project, proposed(row, by), row));
    refuseTakenNames(
      store,
      proposals,
      added.map(({ name }) => name),
      "nothing was proposed",
    );
    saveProposals(store, [...proposals, ...added]);
    return { added };
  });

function openRow(proposals: Proposal[], id: string): Proposal {
  const row = proposals.find((candidate) => candidate.id === id);
  if (!row) throw new Refusal(`no proposed asset ${id} in the list`, { code: "not-found" });
  if (row.state === "created") throw new Refusal(`${row.name} already exists as an asset: its row no longer changes`);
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
    const isSubjectLeftOut = !edit.subject && before.subject && edit.entries?.includes(before.subject) === false;
    const { pose: kept, ...others } = before;
    const { kind, subject } = { ...before, ...edit };
    const isAnotherBody = kind !== before.kind || subject !== before.subject;
    const wanted = {
      ...others,
      ...(kept && !isAnotherBody ? { pose: kept } : {}),
      ...edit,
      ...(isSubjectLeftOut ? { subject: "" } : {}),
    };
    const isDecisionOnly = Object.keys(edit).every((field) => field === "state");
    const after = isDecisionOnly ? wanted : checked(store, project, wanted, edit);
    const isNewlyWanted = after.state === "proposed" && (before.state !== "proposed" || after.name !== before.name);
    if (isNewlyWanted) refuseTakenNames(store, proposals, [after.name], "the row was not changed");
    saveProposals(store, replacing(proposals, after));
    return after;
  });

export type ToDismiss = { ids: string[] } | { family: string };

function rowsToDismiss(proposals: Proposal[], asked: ToDismiss): Proposal[] {
  if ("family" in asked) {
    const wanted = proposals.filter(({ state }) => state === "proposed");
    const family = wanted.filter((row) => row.family === asked.family);
    if (!family.length) {
      const known = [...new Set(wanted.flatMap((row) => row.family ?? []))].sort().join(", ") || "none";
      throw new Refusal(`no wanted asset belongs to the family ${asked.family}; families: ${known}`, {
        code: "not-found",
      });
    }
    return family;
  }
  const named = [...new Set(asked.ids)].map((id) => openRow(proposals, id));
  const earlier = named.filter(({ state }) => state === "dismissed").map(({ name }) => name);
  if (earlier.length) throw new Refusal(`already dismissed: ${earlier.join(", ")}`);
  return named;
}

export const dismissProposals = (store: string, asked: ToDismiss): Promise<{ dismissed: Proposal[] }> =>
  changingStyle(store, () => {
    const proposals = readProposals(store);
    const chosen = new Set(rowsToDismiss(proposals, asked).map(({ id }) => id));
    const after = proposals.map((row): Proposal => (chosen.has(row.id) ? { ...row, state: "dismissed" } : row));
    saveProposals(store, after);
    return { dismissed: after.filter(({ id }) => chosen.has(id)) };
  });

export type Shown = ProposedRow & { id: string };

const looksLike = (row: ProposedRow, shown: ProposedRow) =>
  row.name === shown.name &&
  row.kind === shown.kind &&
  row.prompt === shown.prompt &&
  row.subject === shown.subject &&
  row.pose === shown.pose &&
  sameIdeas(row.entries, shown.entries);

export const createProposed = (
  store: string,
  project: ProjectConfig,
  shown: Shown,
): Promise<{ proposal: Proposal; batch: string }> =>
  changingStyle(store, async () => {
    const proposals = readProposals(store);
    const row = openRow(proposals, shown.id);
    if (row.state !== "proposed" || !looksLike(row, shown))
      throw new Refusal(`${row.name} changed since it was shown: look at it again`, { code: "changed" });
    const { name, kind, prompt, entries, subject, pose } = row;
    refuseDrafts(planned(readLibrary(store), entries, subject), name);
    const { batch } = await createWhileHeld(store, project, {
      id: name,
      kind,
      prompt,
      entries,
      ...(subject ? { subject } : {}),
      ...(pose ? { pose } : {}),
    });
    const proposal: Proposal = { ...row, state: "created", asset: name };
    saveProposals(store, replacing(proposals, proposal));
    return { proposal, batch };
  });
