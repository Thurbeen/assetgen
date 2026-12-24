import { emptyState } from "./empty-state.ts";
import { choose } from "./fleet-control.ts";
import { directionInForce } from "./idea-direction.ts";
import { blockedBy, changesSoFar, type Idea, ideaLibrary, ideaOf, ideas, redraw, write } from "./idea-library.ts";
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";
import { nameFrom } from "./names.ts";
import { cannotCreate, pickIdeas } from "./new-asset.ts";

type Field = "name" | "kind" | "prompt";
type Row = {
  id: string;
  version: number;
  state: "proposed" | "created" | "dismissed";
  name: string;
  kind: string;
  prompt: string;
  entries: string[];
  asset?: string;
  proposed_by: string;
};
type Undo = { label: string; run: () => void };

const NOTHING_READY = "The list is proposed from ready ideas. Mark at least one idea ready on the board first.";
const FACES = 3;
const PERSON = "owner";

let base = "";
let notify: (message: string, tone?: string, action?: Undo) => void = () => {};
let rows: Row[] | undefined;
let unreadable = "";
let working = false;
let saves: Promise<unknown> = Promise.resolve();
const unticked = new Set<string>();
const typed = new Map<string, string>();
const refusals = new Map<string, string>();

const shownRows = () => (rows ?? []).filter(({ state }) => state !== "dismissed");
const waitingRows = () => (rows ?? []).filter(({ state }) => state === "proposed");
const ticked = () => waitingRows().filter(({ id }) => !unticked.has(id));
const rowAt = (target: Element) => {
  const id = target.closest<HTMLElement>("[data-row]")?.dataset.row;
  return rows?.find((row) => row.id === id);
};
const isReady = (id: string) => ideaOf(id)?.state === "ready";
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
  refusals.delete(id);
  for (const key of typed.keys()) if (key.startsWith(`${id} `)) typed.delete(key);
}

function save(id: string, edit: Partial<Row>): Promise<boolean> {
  const saved = saves.then(async () => {
    const { body, why } = await write<Row>("/api/proposals/edit", { id, ...edit });
    if (body) {
      put(body);
      refusals.delete(id);
      for (const [field, value] of Object.entries(edit))
        if (typed.get(`${id} ${field}`) === value) typed.delete(`${id} ${field}`);
    } else refusals.set(id, why);
    redraw();
    return body !== undefined;
  });
  saves = saved;
  return saved;
}

function saveField(row: Row, field: Field, text: string) {
  const value = field === "name" ? nameFrom(text) : text.trim();
  if (!value) {
    refusals.set(row.id, field === "name" ? "Give the asset a name with letters or digits." : "Say what the asset is.");
    return redraw();
  }
  if (typed.has(`${row.id} ${field}`)) typed.set(`${row.id} ${field}`, value);
  void save(row.id, { [field]: value });
}

async function propose() {
  working = true;
  redraw();
  const { body, why } = await write<{ added: Row[] }>("/api/proposals", {});
  working = false;
  if (body) rows = [...(rows ?? []), ...body.added];
  redraw();
  if (!body) return notify(why, "error");
  notify(
    body.added.length
      ? `${counted(body.added.length)} proposed. Nothing is created yet.`
      : "Every ready idea already has a row.",
  );
}

async function dismiss(row: Row) {
  const next = shownRows()[shownRows().indexOf(row) + 1];
  if (!(await save(row.id, { state: "dismissed" }))) return;
  forget(row.id);
  redraw();
  document
    .querySelector<HTMLElement>(
      next ? `[data-row="${CSS.escape(next.id)}"] [name="name"]` : '[data-action="list-propose"]',
    )
    ?.focus({ preventScroll: true });
  notify(`${row.name} dismissed.`, "", {
    label: "Undo",
    run: () => void save(row.id, { state: "proposed" }),
  });
}

async function changeIdeas(row: Row) {
  const entries = await pickIdeas(
    row.name,
    row.entries.filter((id) => isReady(id)),
  );
  if (entries) await save(row.id, { entries });
}

function question(asked: Row[]): string {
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

async function create() {
  await saves;
  if (ticked().some(({ id }) => refusals.has(id) && [...typed.keys()].some((key) => key.startsWith(`${id} `))))
    return notify("Correct the marked rows first, or untick them.", "error");
  const asked = ticked();
  if (!asked.length || !(await choose(question(asked), "Create"))) return;
  working = true;
  redraw();
  const { body, why } = await write<Made>("/api/proposals/create", {
    rows: asked.map(({ id, version }) => ({ id, version })),
  });
  working = false;
  for (const row of body?.created ?? []) {
    put(row);
    forget(row.id);
  }
  for (const { id, error } of body?.refused ?? []) refusals.set(id, error);
  if (!body || body.refused.length) await loadList().catch(() => false);
  redraw();
  if (body) return notify(outcome(body), body.refused.length ? "error" : "");
  notify(why, "error");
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
    if (at && at.field.name !== "tick") typed.set(`${at.row.id} ${at.field.name}`, at.field.value);
  });
  document.addEventListener("change", ({ target }) => {
    const at = fieldOf(target);
    if (!at) return;
    if (at.field.name !== "tick") return saveField(at.row, at.field.name as Field, at.field.value);
    if (!unticked.delete(at.row.id)) unticked.add(at.row.id);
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

function from({ entries, state, name }: Row, off: string): string {
  const known = entries.map(ideaOf).filter((idea) => idea !== undefined);
  const faces = known
    .slice(0, FACES)
    .map(
      (idea) =>
        `<a data-nav href="${base}/ideas?idea=${encodeURIComponent(idea.id)}" title="${esc(idea.title)}" aria-label="From ${esc(idea.title)}">${smallFace(idea)}</a>`,
    )
    .join("");
  const more = known.length > FACES ? `<span class="muted">+${known.length - FACES}</span>` : "";
  const lost = state === "proposed" ? entries.filter((id) => !isReady(id)).length : 0;
  const change =
    state === "proposed"
      ? `<button type="button" class="btn ghost" data-action="list-ideas" aria-label="Change the ideas of ${esc(name)}"${off}>Change</button>`
      : "";
  return `<div class="list-from"><span class="list-label">From these ideas</span><div>${faces || (entries.length ? "" : `<span class="muted">none</span>`)}${more}${change}</div>${lost ? `<p class="muted">${lost} of its ideas ${lost === 1 ? "is" : "are"} no longer ready.</p>` : ""}</div>`;
}

function listRow(row: Row): string {
  const { id, name, kind, prompt, state, asset, proposed_by } = row;
  const made = state === "created";
  const off = made || working || blockedBy() ? " disabled" : "";
  const now = (field: Field, saved: string) => esc(typed.get(`${id} ${field}`) ?? saved);
  const kinds = [...new Set([...(ideaLibrary()?.kinds ?? []), kind])];
  const limits = ideaLibrary()?.limits.text;
  const why = refusals.get(id);
  const chip = made ? ["done", "Created"] : ["queued", "Proposed"];
  return `<li class="list-row" data-row="${esc(id)}"><input type="checkbox" id="tick-${esc(id)}" name="tick" aria-label="Create ${esc(name)}"${!made && !unticked.has(id) ? " checked" : ""}${off}>
    <label class="list-name"><span class="list-label">Name</span><input class="mono" id="name-${esc(id)}" name="name" autocomplete="off" spellcheck="false" maxlength="${limits?.assetName}" value="${now("name", name)}"${off}></label>
    <label class="list-kind"><span class="list-label">Kind</span><select id="kind-${esc(id)}" name="kind"${off}>${kinds.map((one) => `<option${one === kind ? " selected" : ""}>${esc(one)}</option>`).join("")}</select></label>
    <label class="list-prompt"><span class="list-label">What it is</span><textarea id="prompt-${esc(id)}" name="prompt" rows="2" maxlength="${limits?.note}"${off}>${now("prompt", prompt)}</textarea><span class="muted">${proposed_by === PERSON ? "proposed from the ready ideas" : `proposed by ${esc(proposed_by)}`}</span></label>
    ${from(row, off)}
    <div class="list-state"><span class="badge state-chip s-${chip[0]}">${chip[1]}</span>${asset ? `<a data-nav href="${base}/assets?asset=${encodeURIComponent(asset)}">Open</a>` : ""}</div>
    ${made ? "" : `<button type="button" class="btn ghost icon list-dismiss" data-action="list-dismiss" aria-label="Dismiss ${esc(name)}"${off}><svg class="ic" aria-hidden="true"><use href="#${ICONS.close}"/></svg></button>`}${why ? `<p class="list-why" role="alert">${esc(why)}</p>` : ""}</li>`;
}

const reason = (html: string) => `<p id="list-off" class="action-reason muted">${html}</p>`;

function createTool(): string {
  const count = ticked().length;
  const why = cannotCreate() || (count ? "" : "Tick an asset to create it.");
  return `<button type="button" class="btn approve main-action" data-action="list-create"${why || working ? " disabled" : ""}${why ? ` aria-describedby="list-off"` : ""}>${working ? "Working…" : `Create ${counted(count)}`}</button>${why ? reason(why) : ""}`;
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
