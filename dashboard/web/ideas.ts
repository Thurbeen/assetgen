import { emptyState } from "./empty-state.ts";
import { controlled } from "./fleet-control.ts";
import { esc } from "./labels.ts";

type Idea = {
  id: string;
  title: string;
  kind: "image" | "gif" | "asset" | "text";
  state: "draft" | "ready";
  group: string;
  takes: string[];
  note: string;
  pinned: boolean;
  added_at: string;
  added_by: string;
  url?: string;
  still_urls?: string[];
};
type Library = {
  entries: Idea[];
  writable: boolean;
  limits: { bytes: number; types: string[]; text: { title: number; note: number } };
};
type Upload = { file: File; state: "waiting" | "sending" | "added" | "known" | "refused"; why?: string };
type Answer = { idea?: Idea & { duplicate?: boolean }; status: number; why: string };

const PERSON = "owner";
const GROUP_PAGE = 12;
const MEGABYTE = 1024 * 1024;
const UNAUTHORISED = 401;
const NO_ANSWER = "Not added: the file could not be read, or the dashboard gave no answer. Add it again.";
const NO_ACCESS = "Adding needs fleet.access in the dashboard config: an allowed login or a secret file.";
const NO_SECRET = "Not added: the dashboard secret is needed.";
const BADGES: Partial<Record<Idea["kind"], string>> = { gif: "GIF", asset: "Asset" };

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let render: () => void = () => {};
let onBoard: () => boolean = () => false;

let library: Library | undefined;
let unreadable = "";
let additions = 0;
let uploads: Upload[] = [];
let sentence = "";
let saving = false;
let composing = false;
let drawLater = false;
const shownIn = new Map<string, number>();
const addedNow = new Set<string>();
const picker = document.createElement("input");

const blockedBy = () =>
  unreadable ? `The ideas could not be read: ${unreadable}` : library?.writable === false ? NO_ACCESS : "";

function rerender() {
  drawLater = composing;
  if (!composing) render();
}

const isSending = () => uploads.some(({ state }) => state === "waiting" || state === "sending");

export async function loadIdeas(): Promise<boolean> {
  const asked = additions;
  const res = await fetch(`${base}/api/references`);
  const found = (await res.json().catch(() => ({}))) as Library & { error?: string };
  if (asked !== additions) return false;
  const reason = res.ok ? "" : (found.error ?? `the dashboard answered ${res.status}`);
  if (reason === unreadable && (reason || JSON.stringify(found) === JSON.stringify(library))) return false;
  unreadable = reason;
  if (!reason) library = found;
  return true;
}

export async function refreshIdeas() {
  if (isSending() || saving || composing) return;
  if (await loadIdeas()) rerender();
}

function keep(idea: Idea) {
  additions++;
  if (!library || library.entries.some(({ id }) => id === idea.id)) return;
  library.entries.push(idea);
  addedNow.add(idea.id);
}

async function add(path: string, body: unknown): Promise<Answer> {
  const res = await controlled(`${base}/api/references${path}`, { body }).catch(() => undefined);
  if (!res) return { status: 0, why: NO_ANSWER };
  const answer = (await res.json().catch(() => ({}))) as Idea & { duplicate?: boolean; error?: string };
  if (res.ok) return { idea: answer, status: res.status, why: "" };
  if (res.status === UNAUTHORISED) return { status: res.status, why: NO_SECRET };
  return { status: res.status, why: answer.error ?? `The dashboard answered ${res.status}.` };
}

const titleOf = (fileName: string) => fileName.replace(/\.\w+$/, "").slice(0, library?.limits.text.title);

async function send(file: File): Promise<Answer> {
  const most = library?.limits.bytes ?? Number.POSITIVE_INFINITY;
  if (file.size > most)
    return {
      status: 0,
      why: `Too large: ${Math.ceil(file.size / MEGABYTE)} MB, the limit is ${Math.floor(most / MEGABYTE)} MB.`,
    };
  return add(`/upload?${new URLSearchParams({ title: titleOf(file.name) })}`, file);
}

function settle(upload: Upload, { idea, why }: Answer) {
  if (!idea) {
    upload.state = "refused";
    upload.why = why;
    return;
  }
  upload.state = idea.duplicate ? "known" : "added";
  if (idea.duplicate) upload.why = `Already on the board as ${idea.title}.`;
  keep(idea);
}

async function sendAll() {
  for (let next = uploads.find(({ state }) => state === "waiting"); next; ) {
    next.state = "sending";
    rerender();
    const answer = await send(next.file).catch(() => ({ status: 0, why: NO_ANSWER }));
    settle(next, answer);
    if (answer.status === UNAUTHORISED)
      for (const other of uploads.filter(({ state }) => state === "waiting")) settle(other, answer);
    next = uploads.find(({ state }) => state === "waiting");
  }
  rerender();
}

function clearTray() {
  uploads = [];
  addedNow.clear();
}

function addFiles(files: Iterable<File>) {
  if (blockedBy()) return notify(blockedBy(), "error");
  const running = isSending();
  if (!running) clearTray();
  uploads.push(...[...files].map((file): Upload => ({ file, state: "waiting" })));
  if (!running) void sendAll();
}

export function showSentence() {
  const field = document.querySelector<HTMLInputElement>("#idea-text");
  if (field && !composing && field.value !== sentence) field.value = sentence;
}

async function saveSentence() {
  const note = sentence.trim();
  if (!note || saving) return;
  if (blockedBy()) return notify(blockedBy(), "error");
  saving = true;
  sentence = "";
  showSentence();
  const { idea, why } = await add("", { title: note.slice(0, library?.limits.text.title), note });
  saving = false;
  if (idea) keep(idea);
  else {
    sentence ||= note;
    notify(why, "error");
  }
  rerender();
  showSentence();
}

export function initIdeas(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  render: () => void;
  onBoard: () => boolean;
}) {
  ({ base, render, onBoard } = options);
  notify = options.toast;
  picker.type = "file";
  picker.id = "idea-files";
  picker.multiple = true;
  picker.hidden = true;
  document.body.append(picker);
  picker.addEventListener("change", () => {
    addFiles([...(picker.files ?? [])]);
    picker.value = "";
  });
  const carriesFiles = (event: DragEvent) => onBoard() && event.dataTransfer?.types.includes("Files") === true;
  const dropping = (on: boolean) => document.body.classList.toggle("is-dropping", on);
  document.addEventListener("dragover", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    dropping(true);
  });
  document.addEventListener("dragleave", (event) => {
    if (event.relatedTarget === null) dropping(false);
  });
  document.addEventListener("drop", (event) => {
    dropping(false);
    if (!carriesFiles(event)) return;
    event.preventDefault();
    addFiles(event.dataTransfer?.files ?? []);
  });
  document.addEventListener("paste", (event) => {
    const files = event.clipboardData?.files;
    const typesText = event.target instanceof HTMLInputElement && event.clipboardData?.types.includes("text/plain");
    if (!onBoard() || !files?.length || typesText) return;
    event.preventDefault();
    addFiles(files);
  });
  document.addEventListener("input", (event) => {
    if (event.target instanceof HTMLInputElement && event.target.id === "idea-text") sentence = event.target.value;
  });
  document.addEventListener("compositionstart", () => {
    composing = true;
  });
  document.addEventListener("compositionend", () => {
    composing = false;
    if (drawLater) rerender();
  });
  addEventListener("beforeunload", (event) => {
    if (isSending()) event.preventDefault();
  });
  document.addEventListener("submit", (event) => {
    if (!(event.target instanceof HTMLFormElement) || !event.target.matches(".idea-write")) return;
    event.preventDefault();
    void saveSentence();
  });
}

export function handleIdeasAction(action: string | undefined, target: HTMLElement): boolean {
  if (action === "ideas-add") {
    picker.accept = library?.limits.types.join() ?? "";
    picker.click();
  } else if (action === "ideas-tray-done") {
    clearTray();
    rerender();
    document.querySelector<HTMLElement>(".idea-drop")?.focus({ preventScroll: true });
  } else if (action === "ideas-more") {
    const group = target.closest<HTMLElement>("[data-group]")?.dataset.group ?? "";
    const shown = shownIn.get(group) ?? GROUP_PAGE;
    shownIn.set(group, shown + GROUP_PAGE);
    rerender();
    document
      .querySelectorAll<HTMLElement>(`.idea-group[data-group="${CSS.escape(group)}"] .idea-card`)
      [shown]?.focus({ preventScroll: true });
  } else return false;
  return true;
}

function picture({ kind, url = "", still_urls: [still = url] = [] }: Idea): string {
  const image = `<img loading="lazy" decoding="async" draggable="false" src="${esc(kind === "gif" ? url : still)}" alt="">`;
  return kind === "gif"
    ? `<picture><source srcset="${esc(still)}" media="(prefers-reduced-motion: reduce)">${image}</picture>`
    : image;
}

function card(idea: Idea): string {
  const { id, title, kind, state, note, takes, pinned } = idea;
  const badge = BADGES[kind] ? `<span class="idea-kind">${BADGES[kind]}</span>` : "";
  const lead = pinned ? `<span class="idea-lead" role="img" aria-label="Leads the direction">★</span>` : "";
  const face =
    kind === "text"
      ? `<span class="idea-face idea-words">${esc(note || title)}</span>`
      : `<span class="idea-face">${picture(idea)}${badge}${lead}</span>`;
  const chip = state === "ready" ? ["done", "Ready"] : ["queued", "Draft"];
  return `<li class="idea-card is-${state}${addedNow.has(id) ? " is-new" : ""}" data-idea="${esc(id)}" tabindex="-1">${face}<span class="idea-title">${esc(title)}</span><span class="idea-facts"><span class="badge state-chip s-${chip[0]}" data-state="${state}">${chip[1]}</span>${idea.added_by === PERSON ? "" : `<span class="idea-agent" title="Added by ${esc(idea.added_by)}">agent</span>`}<span class="idea-takes">${kind === "text" ? "" : esc(takes.join(" · "))}</span></span></li>`;
}

const newestFirst = (a: Idea, b: Idea) => b.added_at.localeCompare(a.added_at);

function group(name: string, ideas: Idea[]): string {
  const shown = ideas.slice(0, shownIn.get(name) ?? GROUP_PAGE);
  const more = ideas.length - shown.length;
  const ready = ideas.filter(({ state }) => state === "ready").length;
  return `<section class="idea-group" data-group="${esc(name)}"><header><h2>${esc(name || "Not grouped")}</h2><span class="idea-count mono">${ready} of ${ideas.length} ready</span></header>
    <ul class="idea-grid">${shown.map(card).join("")}</ul>${more ? `<button type="button" class="btn ghost" data-action="ideas-more">Show ${Math.min(more, GROUP_PAGE)} more</button>` : ""}</section>`;
}

function groups(ideas: Idea[]): string {
  const newest = [...ideas].reverse().sort(newestFirst);
  const names = [...new Set(ideas.map((idea) => idea.group))].sort((a, b) => Number(a !== "") - Number(b !== ""));
  return names
    .map((name) =>
      group(
        name,
        newest.filter((idea) => idea.group === name),
      ),
    )
    .join("");
}

const write = () =>
  `<form class="idea-write"><input id="idea-text" autocomplete="off" enterkeyhint="done" maxlength="${library?.limits.text.note}" placeholder="Write an idea in a sentence" aria-label="Write an idea"><button id="idea-save" class="btn">Save draft</button></form>`;

const composer = () =>
  `<div class="idea-composer"><button type="button" class="idea-drop" data-action="ideas-add"><span aria-hidden="true">+</span> Drop images or GIFs here, paste one, or click to choose files</button>${write()}</div>`;

function trayTitle(): string {
  const count = (state: Upload["state"]) => uploads.filter((upload) => upload.state === state).length;
  if (isSending())
    return `Adding ${uploads.length} ${uploads.length === 1 ? "file" : "files"}, ${count("waiting") + count("sending")} to go`;
  const parts = [
    `${count("added")} added as ${count("added") === 1 ? "a draft" : "drafts"}`,
    count("refused") ? `${count("refused")} refused` : "",
    count("known") ? `${count("known")} already here` : "",
  ];
  return parts.filter(Boolean).join(", ");
}

function uploadRow({ file, state, why }: Upload): string {
  const chip = state === "refused" ? `<span class="badge state-chip s-failed">Refused</span>` : "";
  const progress = state === "waiting" ? "waiting" : state === "sending" ? "sending" : "";
  return `<li class="idea-upload"><span class="mono ellipsis">${esc(file.name)}</span>${chip || `<span class="muted">${progress}</span>`}${why ? `<p>${esc(why)}</p>` : ""}</li>`;
}

const tray = () =>
  uploads.length
    ? `<section class="idea-tray" aria-label="Files being added"><header><b role="status">${trayTitle()}</b>${isSending() ? "" : `<button type="button" class="btn ghost" data-action="ideas-tray-done">Done</button>`}</header><ul>${uploads
        .filter(({ state }) => state !== "added")
        .map(uploadRow)
        .join("")}</ul></section>`
    : "";

function lead(ideas: Idea[]): string {
  const ready = ideas.filter(({ state }) => state === "ready").length;
  const drafts = ideas.length - ready;
  return `${ready} ready ${ready === 1 ? "idea" : "ideas"} can set the direction. ${drafts} ${drafts === 1 ? "draft waits" : "drafts wait"} for you.`;
}

const ADD = `<button type="button" class="btn approve" data-action="ideas-add">Add ideas</button>`;

const reason = (why: string) => `<p id="ideas-off" class="action-reason muted">${esc(why)}</p>`;
const cannotAdd = (why: string) =>
  `<button type="button" class="btn approve main-action" data-action="ideas-add" disabled aria-describedby="ideas-off">Add ideas</button>${reason(why)}`;

export function ideasPage(head: (tools?: string) => string, waiting: string, doors: string): string {
  const blocked = blockedBy();
  const add = blocked ? cannotAdd(blocked) : ADD;
  if (unreadable) return head(add);
  if (!library) return `${head()}${waiting}`;
  if (!library.entries.length && !uploads.length)
    return `${head()}${emptyState(
      "ideas",
      "Start with what you have",
      "Drop mocks, concept images and GIFs anywhere on this page, or write an idea: everything starts as a draft, and nothing is drawn from a draft.",
      { label: "Add ideas", action: "ideas-add", off: blocked !== "" },
      blocked ? reason(blocked) : write(),
    )}`;
  return `${head(add)}<p class="place-lead">${lead(library.entries)}</p>${blocked ? "" : composer()}${tray()}${groups(library.entries)}${doors}`;
}
