import type { ResultType } from "./asset-types.ts";
import { emptyState } from "./empty-state.ts";
import { choose } from "./fleet-control.ts";
import { directionInForce } from "./idea-direction.ts";
import {
  blockedBy,
  changesSoFar,
  type Idea,
  ideaLibrary,
  ideaOf,
  ideas,
  loadIdeas,
  redraw,
  write,
} from "./idea-library.ts";
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";
import { nameFrom } from "./names.ts";
import { cannotCreate, pickIdeas, poseName, usualPoseOf } from "./new-asset.ts";

type Field = "name" | "kind" | "prompt";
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
  "The dashboard gave no answer. The assets may exist already: look at the rows before you try again.";
const NOTHING_READY = "The list is proposed from ready ideas. Mark at least one idea ready on the board first.";
const FACES = 3;
const FIELDS = ["name", "kind", "prompt", "entries", "subject", "pose", "state"];
const PERSON = "owner";

let base = "";
let notify: (message: string, tone?: string, action?: Undo) => void = () => {};
let rows: Row[] | undefined;
let unreadable = "";
let working = false;
let asking = false;
let saves: Promise<unknown> = Promise.resolve();
const tickedIds = new Set<string>();
const typed = new Map<string, string>();
const refusals = new Map<string, string>();
const notCreated = new Map<string, { why: string; cause: string }>();

const shownRows = () => (rows ?? []).filter(({ state }) => state !== "dismissed");
export const waitingRows = () => (rows ?? []).filter(({ state }) => state === "proposed");
const ticked = () => waitingRows().filter(({ id }) => tickedIds.has(id));
const rowAt = (target: Element) => {
  const id = target.closest<HTMLElement>("[data-row]")?.dataset.row;
  return rows?.find((row) => row.id === id);
};
const isKnown = (id: string) => ideaOf(id) !== undefined;
const isReady = (id: string) => ideaOf(id)?.state === "ready";
const causeOf = (row: Row) => JSON.stringify([row, row.entries.map(isReady)]);
const counted = (n: number) => `${n} ${n === 1 ? "asset" : "assets"}`;

export const listTabMark = () => `<span class="tab-mark">${waitingRows().length}</span>`;

export async function loadList(): Promise<boolean> {
  const asked = changesSoFar();
  const res = await fetch(`${base}/api/proposals`);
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

function forget(id: string) {
  notCreated.delete(id);
  for (const kept of [typed, refusals]) for (const key of kept.keys()) if (key.startsWith(`${id} `)) kept.delete(key);
}

async function saved(id: string, edit: Partial<Row>): Promise<boolean> {
  const { body, why } = await write<Row>("/api/proposals/edit", { id, ...edit });
  if (body) put(body);
  for (const [field, value] of Object.entries(edit)) {
    const key = `${id} ${field}`;
    if (!body) refusals.set(key, why);
    else if ((typed.get(key) ?? value) === value) {
      typed.delete(key);
      refusals.delete(key);
    }
  }
  redraw();
  if (!body) notify(why, "error");
  return body !== undefined;
}

function save(id: string, edit: Partial<Row>): Promise<boolean> {
  const turn = saves.catch(() => undefined).then(() => saved(id, edit));
  saves = turn;
  return turn;
}

const cleaned = (field: string, text: string) => (field === "name" ? nameFrom(text) : text.trim());
const EMPTY: Record<string, string> = {
  name: "Give the asset a name with letters or digits.",
  prompt: "Say what the asset is.",
};

function saveField(row: Row, field: Field, text: string) {
  const key = `${row.id} ${field}`;
  const value = cleaned(field, text);
  if (!value) {
    refusals.set(key, EMPTY[field] ?? "");
    notify(EMPTY[field] ?? "", "error");
    setTimeout(redraw);
    return;
  }
  if (typed.has(key)) typed.set(key, value);
  void save(row.id, { [field]: value });
}

export const rowAnchor = (id: string) => `row-${id}`;
const rowSelector = (id: string) => `.list-row[data-row="${CSS.escape(id)}"]`;
const focusOn = (selector: string) => document.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });

async function propose() {
  working = true;
  redraw();
  const { body, why } = await write<{ added: Row[] }>("/api/proposals", {});
  working = false;
  if (body) rows = [...(rows ?? []), ...body.added];
  redraw();
  if (!body) return notify(why, "error");
  const [first] = body.added;
  focusOn(first ? `${rowSelector(first.id)} [name="name"]` : '[data-action="list-propose"]');
  notify(
    first
      ? `${counted(body.added.length)} proposed. Nothing is created yet.`
      : "No new group or written idea to propose.",
  );
}

async function dismiss(row: Row) {
  const next = shownRows()[shownRows().indexOf(row) + 1];
  if (!(await save(row.id, { state: "dismissed" }))) return;
  forget(row.id);
  redraw();
  focusOn(next ? `${rowSelector(next.id)} [name="name"]` : '[data-action="list-propose"]');
  notify(`${row.name} dismissed.`, "", { label: "Undo", run: () => void save(row.id, { state: "proposed" }) });
}

async function changeIdeas(row: Row) {
  const { entries, subject, kind, pose } = row;
  const drawn = await pickIdeas({
    id: row.name,
    kind,
    entries: entries.filter(isKnown),
    ...(subject && isKnown(subject) ? { subject } : {}),
    ...(pose ? { pose } : {}),
  });
  if (drawn) await save(row.id, { subject: "", ...drawn });
}

function question(asked: Shown[]): string {
  const direction = directionInForce();
  return `<h3>Create ${counted(asked.length)}?</h3><ul class="list-names mono">${asked.map(({ name }) => `<li>${esc(name)}</li>`).join("")}</ul>
    <p>This queues the previews of ${asked.length === 1 ? "this asset" : "these assets"} on the local GPU. Nothing is rented.</p>
    <p class="muted">Direction: ${direction ? `v${direction.version}, confirmed` : "none confirmed: the project's own style text is used"}. Next, you pick a design for each in Review.</p>`;
}

type Made = { created: Row[]; refused: { id: string; error: string }[] };

function outcome({ created, refused }: Made): string {
  const made = created.length
    ? `${counted(created.length)} created. ${created.length === 1 ? "Its previews are" : "Their previews are"} queued.`
    : "";
  return [made, refused.length ? `${counted(refused.length)} not created: the row says why.` : ""]
    .filter(Boolean)
    .join(" ");
}

type Shown = Pick<Row, "id" | Field | "entries" | "subject" | "pose">;

function onScreen({ id }: Row): Shown | undefined {
  const row = document.querySelector<HTMLElement>(rowSelector(id));
  if (!row) return undefined;
  const now = (field: Field) => cleaned(field, row.querySelector<HTMLInputElement>(`[name="${field}"]`)?.value ?? "");
  const entries = row.dataset.entries?.split(" ").filter(Boolean) ?? [];
  const { subject, pose } = row.dataset;
  return {
    id,
    name: now("name"),
    kind: now("kind"),
    prompt: now("prompt"),
    entries,
    ...(subject ? { subject } : {}),
    ...(pose ? { pose } : {}),
  };
}

const WRITTEN = ["name", "prompt"] as const;
const isUnsaved = (row: Shown) => WRITTEN.some((field) => !row[field] || typed.has(`${row.id} ${field}`));

async function saveWhatIsTyped(shown: Shown[]) {
  await saves.catch(() => undefined);
  for (const row of shown)
    for (const field of WRITTEN)
      if (row[field] && typed.has(`${row.id} ${field}`)) {
        typed.set(`${row.id} ${field}`, row[field]);
        void save(row.id, { [field]: row[field] });
      }
  await saves.catch(() => undefined);
}

async function askAndCreate() {
  notCreated.clear();
  const shown = ticked()
    .map(onScreen)
    .filter((row) => row !== undefined);
  working = true;
  redraw();
  await saveWhatIsTyped(shown);
  working = false;
  if (shown.some(isUnsaved)) {
    redraw();
    focusOn('[data-action="list-create"]');
    return notify("Correct the marked rows first, or untick them.", "error");
  }
  for (const { id } of shown) forget(id);
  redraw();
  focusOn('[data-action="list-create"]');
  if (!shown.length || !(await choose(question(shown), "Create"))) return;
  working = true;
  redraw();
  const { body, status, why } = await write<Made>("/api/proposals/create", { rows: shown });
  working = false;
  for (const row of body?.created ?? []) {
    put(row);
    forget(row.id);
  }
  if (!body || body.refused.length) await Promise.allSettled([loadIdeas(), loadList()]);
  for (const { id, error } of body?.refused ?? []) {
    const row = rows?.find((one) => one.id === id);
    if (row) notCreated.set(id, { why: error, cause: causeOf(row) });
  }
  redraw();
  const [first] = body?.created ?? [];
  focusOn(first ? `${rowSelector(first.id)} .list-state a` : '[data-action="list-create"]');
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

export function initIdeaList(options: { base: string; toast: typeof notify }) {
  ({ base, toast: notify } = options);
  const fieldOf = (target: EventTarget | null) => {
    const field = target instanceof Element && target.matches(".list-row [name]") ? target : null;
    const row = field && rowAt(field);
    return row ? { row, field: field as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement } : undefined;
  };
  document.addEventListener("input", ({ target }) => {
    const at = fieldOf(target);
    if (!at || at.field.name === "tick") return;
    const key = `${at.row.id} ${at.field.name}`;
    if (at.field.value === at.row[at.field.name as Field]) typed.delete(key);
    else typed.set(key, at.field.value);
  });
  document.addEventListener("change", ({ target }) => {
    const at = fieldOf(target);
    if (!at) return;
    if (at.field.name !== "tick") return saveField(at.row, at.field.name as Field, at.field.value);
    if (!tickedIds.delete(at.row.id)) tickedIds.add(at.row.id);
    redraw();
  });
}

export function handleListAction(action: string | undefined, target: HTMLElement): boolean {
  const row = rowAt(target);
  if (action === "list-propose") void propose();
  else if (action === "list-create") void create();
  else if (action === "list-dismiss" && row) void dismiss(row);
  else if (action === "list-ideas" && row) void changeIdeas(row);
  else return false;
  return true;
}

function smallFace({ kind, title, url = "", still_urls: [still = url] = [] }: Idea): string {
  return kind === "text"
    ? `<span aria-hidden="true">${esc(title.slice(0, 1).toUpperCase())}</span>`
    : `<img loading="lazy" decoding="async" src="${esc(still)}" alt="">`;
}

function from({ entries, subject, kind, pose, state, name }: Row, off: string): string {
  const known = entries.map(ideaOf).filter((idea) => idea !== undefined);
  const faces = known
    .slice(0, FACES)
    .map(
      (idea) =>
        `<a data-nav href="${base}/ideas?idea=${encodeURIComponent(idea.id)}" title="${esc(idea.title)}" aria-label="From ${esc(idea.title)}">${smallFace(idea)}</a>`,
    )
    .join("");
  const more = known.length > FACES ? `<span class="muted">+${known.length - FACES}</span>` : "";
  const drafts = state === "proposed" ? known.filter(({ id }) => !isReady(id)).length : 0;
  const lost = state === "proposed" ? entries.length - known.length : 0;
  const change =
    state === "proposed"
      ? `<button type="button" class="btn ghost" data-action="list-ideas" aria-label="Change the ideas of ${esc(name)}"${off}>Change</button>`
      : "";
  const kept = subject && ideaOf(subject)?.title;
  const stands = poseName(pose ?? usualPoseOf({ id: name, kind }));
  return `<div class="list-from"><span class="list-label">From these ideas</span><div>${faces || (entries.length ? "" : `<span class="muted">none</span>`)}${more}${change}</div>${kept ? `<p class="muted">Subject: ${esc(kept)}${stands ? `. ${stands}` : ""}</p>` : ""}${drafts ? `<p class="muted">${drafts} of its ideas ${drafts === 1 ? "is a draft: mark it" : "are drafts: mark them"} ready before you create the asset.</p>` : ""}${lost ? `<p class="muted">${lost} of its ideas ${lost === 1 ? "is" : "are"} no longer on the board.</p>` : ""}</div>`;
}

function listRow(row: Row): string {
  const { id, name, kind, prompt, state, asset, proposed_by } = row;
  const made = state === "created";
  const off = made || working || blockedBy() ? " disabled" : "";
  const now = (field: Field, saved: string) => esc(typed.get(`${id} ${field}`) ?? saved);
  const kinds = [...new Set([...(ideaLibrary()?.kinds ?? []), kind])];
  const limits = ideaLibrary()?.limits.text;
  const refusal = notCreated.get(id);
  const why = [
    ...new Set([
      ...FIELDS.flatMap((field) => refusals.get(`${id} ${field}`) ?? []),
      ...(refusal?.cause === causeOf(row) ? [refusal.why] : []),
    ]),
  ].join(" ");
  const chip = made ? ["done", "Created"] : ["queued", "Proposed"];
  return `<li class="list-row" id="${rowAnchor(esc(id))}" data-row="${esc(id)}" data-entries="${esc(row.entries.join(" "))}"${row.subject ? ` data-subject="${esc(row.subject)}"` : ""}${row.pose ? ` data-pose="${esc(row.pose)}"` : ""}><input type="checkbox" id="tick-${esc(id)}" name="tick" aria-label="Create ${esc(name)}"${!made && tickedIds.has(id) ? " checked" : ""}${off}>
    <label class="list-name"><span class="list-label">Name</span><input class="mono" id="name-${esc(id)}" name="name" autocomplete="off" spellcheck="false" maxlength="${limits?.assetName}" value="${now("name", name)}"${off}></label>
    <label class="list-kind"><span class="list-label">Kind</span><select id="kind-${esc(id)}" name="kind"${off}>${kinds.map((one) => `<option${one === kind ? " selected" : ""}>${esc(one)}</option>`).join("")}</select></label>
    <label class="list-prompt"><span class="list-label">What it is</span><textarea id="prompt-${esc(id)}" name="prompt" rows="2" maxlength="${limits?.note}"${off}>${now("prompt", prompt)}</textarea><span class="muted">${proposed_by === PERSON ? "proposed from the ready ideas" : `proposed by ${esc(proposed_by)}`}</span></label>
    ${from(row, off)}
    <div class="list-state"><span class="badge state-chip s-${chip[0]}">${chip[1]}</span>${asset ? `<a data-nav href="${base}/assets?asset=${encodeURIComponent(asset)}">Open</a>` : ""}</div>
    ${made ? "" : `<button type="button" class="btn ghost icon list-dismiss" data-action="list-dismiss" aria-label="Dismiss ${esc(name)}"${off}><svg class="ic" aria-hidden="true"><use href="#${ICONS.close}"/></svg></button>`}${why ? `<p class="list-why">${esc(why)}</p>` : ""}</li>`;
}

const reason = (html: string) => `<p id="list-off" class="action-reason muted">${html}</p>`;

function createTool(): string {
  const count = ticked().length;
  const why =
    cannotCreate() ||
    (count ? "" : waitingRows().length ? "Tick an asset to create it." : "Every asset in the list is created.");
  return `<button type="button" class="btn approve main-action" data-action="list-create"${why || working ? " disabled" : ""}${why ? ` aria-describedby="list-off"` : ""}>${working ? "Working…" : count ? `Create ${counted(count)}` : "Create assets"}</button>${why ? reason(why) : ""}`;
}

export function listTab(page: string, loading: string): { tools: string; body: string } {
  if (unreadable) return { tools: "", body: reason(esc(`The list could not be read: ${unreadable}`)) };
  if (!rows) return { tools: "", body: loading };
  if (!shownRows().length) {
    const ready = ideas().some(({ state }) => state === "ready");
    const why = blockedBy() ? esc(blockedBy()) : "";
    return {
      tools: "",
      body: emptyState(
        "gallery",
        "No asset proposed yet",
        ready
          ? "Propose one asset per group and one per written idea, edit the list, then create what you ticked."
          : NOTHING_READY,
        { label: "Propose a list", action: "list-propose", off: !ready || why !== "" || working },
        why ? reason(why) : ready ? "" : `<a data-nav href="${page}">Go to the board</a>`,
      ),
    };
  }
  const off = working || blockedBy() ? " disabled" : "";
  const banner = directionInForce()
    ? ""
    : `<p class="list-banner">No direction is confirmed. Assets created now are drawn with the project's own style text. <a data-nav href="${page}?tab=direction">Open Direction</a></p>`;
  return {
    tools: createTool(),
    body: `${banner}<div class="list-head" aria-hidden="true"><span></span><span>Name</span><span>Kind</span><span>What it is</span><span>From these ideas</span><span>State</span><span></span></div><ul class="asset-list">${shownRows().map(listRow).join("")}</ul>
    <div class="list-more"><button type="button" class="btn" data-action="new-asset"${off}>Add an asset</button><button type="button" class="btn ghost" data-action="list-propose"${off}>Propose from new ready ideas</button></div>`,
  };
}
