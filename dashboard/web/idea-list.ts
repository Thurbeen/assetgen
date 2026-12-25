import { type ResultType, TYPE_LABEL } from "./asset-types.ts";
import { choose } from "./ask.ts";
import { copyText } from "./clipboard.ts";
import { emptyState } from "./empty-state.ts";
import { directionInForce } from "./idea-direction.ts";
import {
  blockedBy,
  changesSoFar,
  type Idea,
  ideaOf,
  ideas,
  loadIdeas,
  redraw,
  UNAUTHORISED,
  write,
} from "./idea-library.ts";
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";
import { cannotCreate, poseName, usualPoseOf } from "./new-asset.ts";
import { readShared } from "./requests.ts";

export type ListRow = {
  id: string;
  state: "proposed" | "created" | "dismissed";
  name: string;
  kind: string;
  prompt: string;
  entries: string[];
  subject?: string;
  pose?: string;
  asset?: string;
  ends_as?: ResultType;
  family?: string;
  proposed_by: string;
};
type Row = ListRow;
type Undo = { label: string; run: () => void };

const LOST_ANSWER =
  "The dashboard gave no answer. The assets may exist already: look at the list and on Assets before you try again.";
const NOTHING_READY = "The list is proposed from ready ideas. Mark at least one idea ready on the board first.";
const PERSON = "owner";
const NO_FAMILY = "";
const CREATE = '[data-action="list-create"]';
const PROPOSE = '[data-action="list-propose"]';

let base = "";
let notify: (message: string, tone?: string, action?: Undo) => void = () => {};
let rows: Row[] | undefined;
let rowsOnScreen: Row[] = [];
let familiesOnScreen: Family[] = [];
let unreadable = "";
let working = false;
let asking = false;
let query = "";
const tickedIds = new Set<string>();
const openedFamilies = new Set<string>();
const foldedInSearch = new Set<string>();
const notCreated = new Map<string, { why: string; cause: string }>();

export const waitingRows = () => (rows ?? []).filter(({ state }) => state === "proposed");
const createdRows = () => (rows ?? []).filter(({ state }) => state === "created");
const ticked = () => waitingRows().filter(({ id }) => tickedIds.has(id));
const isReady = (id: string) => ideaOf(id)?.state === "ready";
const causeOf = (row: Row) => JSON.stringify([row, row.entries.map(isReady)]);
const counted = (n: number) => `${n} ${n === 1 ? "asset" : "assets"}`;
const knownIdeas = ({ entries }: Row) => entries.map(ideaOf).filter((idea) => idea !== undefined);

export const listTabMark = () => `<span class="tab-mark">${waitingRows().length}</span>`;

export async function loadList(): Promise<boolean> {
  const asked = changesSoFar();
  const res = await readShared(`${base}/api/proposals`);
  const answer = (await res.json().catch(() => ({}))) as { proposals?: Row[]; error?: string };
  if (asked !== changesSoFar()) return false;
  const reason = res.ok ? "" : (answer.error ?? `the dashboard answered ${res.status}`);
  if (reason === unreadable && (reason || JSON.stringify(answer.proposals) === JSON.stringify(rows))) return false;
  unreadable = reason;
  if (!reason) rows = answer.proposals;
  return true;
}

function put(row: Row) {
  rows = rows?.map((before) => (before.id === row.id ? row : before));
}

const ROW_ANCHOR = "row-";
export const rowAnchor = (id: string) => `${ROW_ANCHOR}${id}`;
const isAskedFor = ({ id }: Row) => location.hash === `#${rowAnchor(id)}`;

function dropTheAnchor() {
  if (location.hash.startsWith(`#${ROW_ANCHOR}`))
    history.replaceState(history.state, "", `${location.pathname}${location.search}`);
}

const familyOf = ({ family = NO_FAMILY }: Row) => family;
const searched = () => query.trim().toLowerCase();

function isFound(row: Row): boolean {
  const ideaWords = knownIdeas(row).flatMap(({ short, title }) => [short, title]);
  return [row.name, familyOf(row), ...ideaWords].some((text) => text.toLowerCase().includes(searched()));
}

const listedRows = () => waitingRows().filter((row) => isFound(row) || isAskedFor(row));

type Family = { name: string; members: Row[] };

function families(): Family[] {
  const listed = listedRows();
  return [...new Set(listed.map(familyOf))]
    .map((name) => ({ name, members: listed.filter((row) => familyOf(row) === name) }))
    .sort(
      (a, b) =>
        Number(a.name === NO_FAMILY) - Number(b.name === NO_FAMILY) ||
        a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
}

const isOpen = ({ name, members }: Family) =>
  openedFamilies.has(name) || (searched() !== "" && !foldedInSearch.has(name)) || members.some(isAskedFor);

const rowSelector = (id: string) => `.list-row[data-row="${CSS.escape(id)}"]`;
const focusOn = (...selectors: string[]) =>
  selectors
    .map((selector) => document.querySelector<HTMLElement>(selector))
    .find((found) => found !== null)
    ?.focus({ preventScroll: true });

function focusIfDropped(...selectors: string[]) {
  if (document.activeElement === document.body) focusOn(...selectors);
}

function show(shown: Row[]) {
  if (!shown.every(isFound)) query = "";
  for (const row of shown) openedFamilies.add(familyOf(row));
}

function fold(family: Family) {
  if (isOpen(family)) {
    openedFamilies.delete(family.name);
    foldedInSearch.add(family.name);
    if (family.members.some(isAskedFor)) dropTheAnchor();
  } else {
    openedFamilies.add(family.name);
    foldedInSearch.delete(family.name);
  }
  redraw();
}

async function propose() {
  working = true;
  redraw();
  const { body, why } = await write<{ added: Row[] }>("/api/proposals", {});
  working = false;
  if (body) {
    rows = [...(rows ?? []), ...body.added];
    show(body.added);
  }
  redraw();
  if (!body) return notify(why, "error");
  const [first] = body.added;
  focusIfDropped(first ? `${rowSelector(first.id)} [name="tick"]` : PROPOSE);
  notify(
    first
      ? `${counted(body.added.length)} proposed. Nothing is created yet.`
      : "No new group or written idea to propose.",
  );
}

type Decided = { done: Row[]; left: Row[]; unsure: Row[]; why: string };

async function decide(asked: Row[], state: "proposed" | "dismissed"): Promise<Decided> {
  const done: Row[] = [];
  const left: Row[] = [];
  const unsure: Row[] = [];
  let why = "";
  for (const [at, row] of asked.entries()) {
    const answer = await write<Row>("/api/proposals/edit", { id: row.id, state });
    if (answer.body) {
      put(answer.body);
      done.push(row);
      continue;
    }
    why ||= answer.why;
    left.push(row);
    if (answer.status === 0) unsure.push(row);
    if (answer.status === 0 || answer.status === UNAUTHORISED) {
      left.push(...asked.slice(at + 1));
      break;
    }
  }
  if (left.length)
    void loadList().then(
      (changed) => changed && redraw(),
      () => undefined,
    );
  return { done, left, unsure, why };
}

const named = (some: Row[]) => (some.length === 1 ? (some[0]?.name ?? "") : counted(some.length));

async function wantAgain(dismissed: Row[]) {
  const { left, why } = await decide(dismissed, "proposed");
  redraw();
  if (left.length)
    notify(`${named(left)} ${left.length === 1 ? "stays" : "stay"} dismissed. ${why}`, "error", {
      label: "Undo",
      run: () => void wantAgain(left),
    });
}

async function dismiss(asked: Row[], what: string, pressed: string, focusAfter: string) {
  working = true;
  redraw();
  const { done, left, unsure, why } = await decide(asked, "dismissed");
  working = false;
  redraw();
  focusIfDropped(done.length ? focusAfter : pressed, PROPOSE);
  const undo = { label: "Undo", run: () => void wantAgain([...done, ...unsure]) };
  if (done.length) notify(`${left.length ? `${done.length} of ${counted(asked.length)}` : what} dismissed.`, "", undo);
  if (unsure.length)
    notify(
      `The dashboard gave no answer: ${named(unsure)} may be dismissed already. Look at the list before you try again.`,
      "error",
      done.length ? undefined : undo,
    );
  else if (left.length) notify(`${named(left)} not dismissed. ${why}`, "error");
}

const familyKey = (name: string) => `family-${encodeURIComponent(name)}`;
const dismissButton = (key: string) => `#${CSS.escape(`dismiss-${key}`)}`;

function besideFamily(name: string): string {
  const at = familiesOnScreen.findIndex((family) => family.name === name);
  const beside = familiesOnScreen[at + 1] ?? familiesOnScreen[at - 1];
  return beside ? `.list-family[data-family="${CSS.escape(beside.name)}"] .list-fold` : PROPOSE;
}

function dismissRow(row: Row) {
  const members = familiesOnScreen.find(({ name }) => name === familyOf(row))?.members ?? [];
  const at = members.findIndex(({ id }) => id === row.id);
  const next = members[at + 1] ?? members[at - 1];
  void dismiss(
    [row],
    row.name,
    dismissButton(row.id),
    next ? `${rowSelector(next.id)} [name="tick"]` : besideFamily(familyOf(row)),
  );
}

const dismissFamily = ({ name, members }: Family) =>
  void dismiss(
    members,
    `${counted(members.length)} of ${name || "no family"}`,
    dismissButton(familyKey(name)),
    besideFamily(name),
  );

async function copyForTheChat({ id, name }: Row) {
  if (await copyText(`Wanted asset ${name} (row ${id}): `))
    notify("Copied: paste it in the chat and finish the sentence");
  else notify("The browser refused the copy", "error");
}

function question(asked: Shown[]): string {
  const direction = directionInForce();
  return `<h3>Create ${counted(asked.length)}?</h3><ul class="list-names mono">${asked.map(({ name }) => `<li>${esc(name)}</li>`).join("")}</ul>
    <p>This queues the previews of ${asked.length === 1 ? "this asset" : "these assets"} on the local GPU. Nothing is rented.</p>
    <p class="muted">Direction: ${direction ? `v${direction.version}, confirmed` : "none confirmed: the project's own style text is used"}. Next, you pick a design for each in Review.</p>`;
}

type Made = { created: Row[]; refused: { id: string; error: string }[] };

function outcome({ created, refused }: Made): string {
  const onARow = refused.filter(({ id }) => notCreated.has(id));
  const gone = refused.filter(({ id }) => !notCreated.has(id));
  const made = created.length
    ? `${counted(created.length)} created. ${created.length === 1 ? "Its previews are" : "Their previews are"} queued.`
    : "";
  const refusedOnARow = onARow.length ? `${counted(onARow.length)} not created: the row says why.` : "";
  const refusedAndGone = gone.length ? `${counted(gone.length)} not created: ${gone[0]?.error}.` : "";
  return [made, refusedOnARow, refusedAndGone].filter(Boolean).join(" ");
}

type Shown = Pick<Row, "id" | "name" | "kind" | "prompt" | "entries" | "subject" | "pose">;

const asShown = ({ id, name, kind, prompt, entries, subject, pose }: Row): Shown => ({
  id,
  name,
  kind,
  prompt,
  entries,
  ...(subject ? { subject } : {}),
  ...(pose ? { pose } : {}),
});

async function askAndCreate() {
  notCreated.clear();
  const shown = rowsOnScreen.filter(({ id }) => tickedIds.has(id)).map(asShown);
  redraw();
  if (!shown.length || !(await choose(question(shown), "Create"))) return;
  working = true;
  redraw();
  const { body, status, why } = await write<Made>("/api/proposals/create", { rows: shown });
  working = false;
  for (const row of body?.created ?? []) put(row);
  if (!body || body.refused.length) await Promise.allSettled([loadIdeas(), loadList()]);
  const refusedRows = (body?.refused ?? []).flatMap(({ id, error }) => {
    const row = waitingRows().find((one) => one.id === id);
    if (row) notCreated.set(id, { why: error, cause: causeOf(row) });
    return row ?? [];
  });
  show(refusedRows);
  redraw();
  focusIfDropped(body?.created.length ? ".list-created a" : CREATE);
  if (body) return notify(outcome(body), body.refused.length ? "error" : "");
  notify(status === 0 ? LOST_ANSWER : why, "error");
}

async function create() {
  if (asking) return;
  asking = true;
  try {
    await askAndCreate();
  } finally {
    asking = false;
  }
}

const rowAt = (target: Element) => {
  const id = target.closest<HTMLElement>("[data-row]")?.dataset.row;
  return waitingRows().find((row) => row.id === id);
};
const familyAt = (target: Element) => {
  const name = target.closest<HTMLElement>("[data-family]")?.dataset.family;
  return familiesOnScreen.find((family) => family.name === name);
};

function tick(members: Row[], on: boolean) {
  for (const { id } of members)
    if (on) tickedIds.add(id);
    else tickedIds.delete(id);
  redraw();
}

export function initIdeaList(options: { base: string; toast: typeof notify }) {
  ({ base, toast: notify } = options);
  document.addEventListener("input", ({ target }) => {
    if (!(target instanceof HTMLInputElement) || target.id !== "list-search") return;
    query = target.value;
    foldedInSearch.clear();
    dropTheAnchor();
    redraw();
  });
  document.addEventListener("change", ({ target }) => {
    if (!(target instanceof HTMLInputElement) || !target.closest(".list-family")) return;
    const row = rowAt(target);
    tick(row ? [row] : (familyAt(target)?.members ?? []), target.checked);
  });
}

export function handleListAction(action: string | undefined, target: HTMLElement): boolean {
  const row = rowAt(target);
  const family = familyAt(target);
  if (action === "list-propose") void propose();
  else if (action === "list-create") void create();
  else if (action === "list-fold" && family) fold(family);
  else if (action === "list-dismiss-family" && family) dismissFamily(family);
  else if (action === "list-dismiss" && row) dismissRow(row);
  else if (action === "list-copy" && row) void copyForTheChat(row);
  else return false;
  return true;
}

const icon = (key: "close" | "copy" | "next" | "search") =>
  `<svg class="ic sm" aria-hidden="true"><use href="#${ICONS[key]}"/></svg>`;

const ideaLink = ({ id, short, title }: Idea) =>
  `<a class="mono" data-nav href="${base}/ideas?idea=${encodeURIComponent(id)}" title="${esc(title)}" aria-label="From ${esc(title)}, ${esc(short)}">${esc(short)}</a>`;

function from(row: Row): string {
  const { entries, subject, kind, pose, name } = row;
  const known = knownIdeas(row);
  const drafts = known.filter(({ state }) => state === "draft").length;
  const lost = entries.length - known.length;
  const kept = subject && ideaOf(subject)?.title;
  const stands = poseName(pose ?? usualPoseOf({ id: name, kind }));
  const notes = [
    kept ? `Subject: ${esc(kept)}${stands ? `. ${stands}` : ""}` : "",
    drafts
      ? `${drafts} of its ideas ${drafts === 1 ? "is a draft: mark it" : "are drafts: mark them"} ready before you create the asset.`
      : "",
    lost ? `${lost} of its ideas ${lost === 1 ? "is" : "are"} no longer on the board.` : "",
  ].filter(Boolean);
  return `<div class="list-from">${known.map(ideaLink).join("") || (entries.length ? "" : `<span class="muted">no idea</span>`)}${notes.map((note) => `<p class="muted">${note}</p>`).join("")}</div>`;
}

function listRow(row: Row, off: string): string {
  const { id, name, kind, prompt, ends_as: type, proposed_by: by } = row;
  const refusal = notCreated.get(id);
  const why = refusal?.cause === causeOf(row) ? refusal.why : "";
  return `<li class="list-row${isAskedFor(row) ? " is-asked-for" : ""}" id="${rowAnchor(esc(id))}" data-row="${esc(id)}"><input type="checkbox" id="tick-${esc(id)}" name="tick" aria-label="Create ${esc(name)}"${tickedIds.has(id) ? " checked" : ""}${off}>
    <div class="list-what"><span class="list-name mono">${esc(name)}</span><span class="list-facts muted">${type ? `<span class="list-type">${TYPE_LABEL[type]}</span>` : ""}<span class="list-kind">${esc(kind)}</span></span></div>
    <div class="list-about"><p class="list-prompt">${esc(prompt)}</p><span class="muted">${by === PERSON ? "proposed from the ready ideas" : `proposed by ${esc(by)}`}</span></div>
    ${from(row)}
    <div class="list-acts"><button type="button" class="btn ghost icon" id="copy-${esc(id)}" data-action="list-copy" aria-label="Copy ${esc(name)} for the chat" title="Copy for the chat">${icon("copy")}</button><button type="button" class="btn ghost icon" id="dismiss-${esc(id)}" data-action="list-dismiss" aria-label="Dismiss ${esc(name)}" title="Dismiss"${off}>${icon("close")}</button></div>${why ? `<p class="list-why">${esc(why)}</p>` : ""}</li>`;
}

function familyHtml(family: Family, off: string): string {
  const { name, members } = family;
  const open = isOpen(family);
  const label = esc(name || "no family");
  const on = members.filter(({ id }) => tickedIds.has(id)).length;
  const key = familyKey(name);
  return `<section class="list-family" data-family="${esc(name)}"><header><input type="checkbox" id="tick-${key}" name="tick-family" aria-label="Tick the ${counted(members.length)} of ${label}"${on === members.length ? " checked" : ""}${off}><button type="button" class="list-fold" id="fold-${key}" data-action="list-fold" aria-expanded="${open}">${icon("next")}<span class="list-family-name">${label}</span><span class="list-count mono muted">${members.length}${on ? `, ${on} ticked` : ""}</span></button><button type="button" class="btn ghost icon" id="dismiss-${key}" data-action="list-dismiss-family" aria-label="Dismiss the ${counted(members.length)} of ${label}" title="Dismiss the family"${off}>${icon("close")}</button></header>${open ? `<ul class="asset-list">${members.map((row) => listRow(row, off)).join("")}</ul>` : ""}</section>`;
}

const reason = (html: string) => `<p id="list-off" class="action-reason muted">${html}</p>`;

function createTool(): string {
  const count = ticked().length;
  const why =
    cannotCreate() ||
    (count ? "" : waitingRows().length ? "Tick an asset to create it." : "Every asset in the list is created.");
  return `<button type="button" class="btn approve main-action" data-action="list-create"${why || working ? " disabled" : ""}${why ? ` aria-describedby="list-off"` : ""}>${working ? "Working…" : count ? `Create ${counted(count)}` : "Create assets"}</button>${why ? reason(why) : ""}`;
}

const search = () =>
  `<label class="search list-search">${icon("search")}<input type="search" id="list-search" aria-label="Search the wanted assets" placeholder="Search by name, family or idea" enterkeyhint="search" value="${esc(query)}"></label>`;

const createdLine = (count: number) =>
  `<p class="list-created muted">${counted(count)} of this list ${count === 1 ? "is" : "are"} created. <a data-nav href="${base}/assets">Open Assets</a></p>`;

export function listTab(page: string, loading: string): { tools: string; body: string } {
  if (unreadable) return { tools: "", body: reason(esc(`The list could not be read: ${unreadable}`)) };
  if (!rows) return { tools: "", body: loading };
  rowsOnScreen = waitingRows();
  familiesOnScreen = families();
  const created = createdRows().length;
  if (!rowsOnScreen.length && !created) {
    const ready = ideas().some(({ state }) => state === "ready");
    const why = blockedBy() ? esc(blockedBy()) : "";
    return {
      tools: "",
      body: emptyState(
        "gallery",
        "No asset proposed yet",
        ready ? "Propose one asset per group and one per written idea, then create the ones you tick." : NOTHING_READY,
        { label: "Propose a list", action: "list-propose", off: !ready || why !== "" || working },
        why ? reason(why) : ready ? "" : `<a data-nav href="${page}">Go to the board</a>`,
      ),
    };
  }
  const off = working || blockedBy() ? " disabled" : "";
  const banner = directionInForce()
    ? ""
    : `<p class="list-banner">No direction is confirmed. Assets created now are drawn with the project's own style text. <a data-nav href="${page}?tab=direction">Open Direction</a></p>`;
  const listed = familiesOnScreen.map((family) => familyHtml(family, off)).join("");
  const waiting = rowsOnScreen.length
    ? `${search()}<div class="list-families">${listed || `<p class="muted">No wanted asset matches. Clear the search.</p>`}</div>`
    : "";
  return {
    tools: createTool(),
    body: `${banner}${waiting}${created ? createdLine(created) : ""}
    <div class="list-more"><button type="button" class="btn" data-action="new-asset"${off}>Add an asset</button><button type="button" class="btn ghost" data-action="list-propose"${off}>Propose from new ready ideas</button></div>`,
  };
}
