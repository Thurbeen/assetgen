import { emptyState } from "./empty-state.ts";
import {
  assetsBeside,
  handleIdeaAssetsAction,
  initIdeaAssets,
  isFoundByAsset,
  loadAssetStates,
  wantedWithNoIdea,
} from "./idea-assets.ts";
import {
  directionInForce,
  directionTab,
  directionTabMark,
  handleDirectionAction,
  initIdeaDirection,
  loadDirection,
} from "./idea-direction.ts";
import { handleListAction, initIdeaList, listTab, listTabMark, loadList } from "./idea-list.ts";
import {
  type Answer,
  blockedBy,
  editIdea,
  holdsDrawing,
  type Idea,
  ideaLibrary,
  ideaNamed,
  ideaOf,
  ideas,
  initIdeaLibrary,
  isBusy,
  isComposing,
  isUnreadable,
  keepIdea,
  loadIdeas,
  NO_ANSWER,
  redraw,
  removeIdea,
  renameIdeas,
  UNAUTHORISED,
  write,
} from "./idea-library.ts";
import { askGroup, confirmRemoval, handleIdeaPanelAction, ideaPanel, initIdeaPanel } from "./idea-panel.ts";
import { loadProjectName } from "./idea-panel-assets.ts";
import { ICONS } from "./icons.ts";
import { handleStartAction, initIdeaStart, startSteps } from "./idea-start.ts";
import { esc } from "./labels.ts";
import { openNewAsset, startFrom } from "./new-asset.ts";

type Added = Idea & { duplicate?: boolean };
type Upload = { file: File; state: "waiting" | "sending" | "added" | "known" | "refused"; why?: string };

const PERSON = "owner";
const GROUP_PAGE = 12;
const MEGABYTE = 1024 * 1024;
const BADGES: Partial<Record<Idea["kind"], string>> = { gif: "GIF", asset: "Asset" };
const KINDS: [Idea["kind"], string][] = [
  ["image", "Image"],
  ["gif", "GIF"],
  ["text", "Text"],
  ["asset", "Asset"],
];

let page = "";
let notify: (message: string, tone?: string) => void = () => {};
let shownTab: () => string | null = () => null;
let toBoard: () => void = () => {};
let onPage: () => boolean = () => false;
let openIdea: () => string | null = () => null;
let isSheet: () => boolean = () => false;
let closePanel: () => void = () => {};

let uploads: Upload[] = [];
let sentence = "";
let saving = false;
let query = "";
let shownState: Idea["state"] | "all" = "all";
let choosing = false;
let working = false;
const shownKinds = new Set<string>();
const chosen = new Set<string>();
const shownIn = new Map<string, number>();
const addedNow = new Set<string>();
const picker = document.createElement("input");

const foldedKey = () => `thurcast-ideas-folded:${page}`;
function foldedGroups(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(foldedKey()) ?? "[]");
    return Array.isArray(kept) ? kept : [];
  } catch {
    return [];
  }
}

const isSending = () => uploads.some(({ state }) => state === "waiting" || state === "sending");
const titleOf = (fileName: string) => fileName.replace(/\.\w+$/, "").slice(0, ideaLibrary()?.limits.text.title);

function keep(idea: Idea) {
  if (keepIdea(idea)) addedNow.add(idea.id);
}

async function send(file: File): Promise<Answer<Added>> {
  const most = ideaLibrary()?.limits.bytes ?? Number.POSITIVE_INFINITY;
  if (file.size > most)
    return {
      status: 0,
      why: `Too large: ${Math.ceil(file.size / MEGABYTE)} MB, the limit is ${Math.floor(most / MEGABYTE)} MB.`,
    };
  return write<Added>(`/api/references/upload?${new URLSearchParams({ title: titleOf(file.name) })}`, file);
}

function settle(upload: Upload, { body, why }: Answer<Added>) {
  if (!body) {
    upload.state = "refused";
    upload.why = why;
    return;
  }
  upload.state = body.duplicate ? "known" : "added";
  if (body.duplicate) upload.why = `Already on the board as ${body.title}.`;
  keep(body);
}

async function sendAll() {
  for (let next = uploads.find(({ state }) => state === "waiting"); next; ) {
    next.state = "sending";
    redraw();
    const answer = await send(next.file).catch(() => ({ status: 0, why: NO_ANSWER }));
    settle(next, answer);
    if (answer.status === UNAUTHORISED)
      for (const other of uploads.filter(({ state }) => state === "waiting")) settle(other, answer);
    next = uploads.find(({ state }) => state === "waiting");
  }
  redraw();
}

function clearTray() {
  uploads = [];
  addedNow.clear();
}

function addFiles(files: Iterable<File>) {
  if (blockedBy()) return notify(blockedBy(), "error");
  if (tabNow() !== "board") toBoard();
  const running = isSending();
  if (!running) clearTray();
  uploads.push(...[...files].map((file): Upload => ({ file, state: "waiting" })));
  if (!running) void sendAll();
}

export function showSentence() {
  const field = document.querySelector<HTMLInputElement>("#idea-text");
  if (field && !isComposing() && field.value !== sentence) field.value = sentence;
}

async function saveSentence() {
  const note = sentence.trim();
  if (!note || saving) return;
  if (blockedBy()) return notify(blockedBy(), "error");
  saving = true;
  sentence = "";
  showSentence();
  const { body, why } = await write<Added>("/api/references", {
    title: note.slice(0, ideaLibrary()?.limits.text.title),
    note,
  });
  saving = false;
  if (body) keep(body);
  else {
    sentence ||= note;
    notify(why, "error");
  }
  redraw();
  showSentence();
}

const visiblyChosen = () =>
  matching()
    .filter(({ id }) => chosen.has(id))
    .map(({ id }) => id);

async function changeAll(ids: string[], change: (id: string) => Promise<Answer>, done: string, focusAfter: string) {
  if (working || !ids.length) return;
  working = true;
  redraw();
  const refusals: string[] = [];
  let changed = 0;
  for (const id of ids) {
    const { body, status, why } = await change(id);
    if (body) changed++;
    else refusals.push(why);
    if (status === UNAUTHORISED) break;
  }
  working = false;
  for (const id of chosen) if (!ideaOf(id)) chosen.delete(id);
  if (changed) notify(`${changed} ${changed === 1 ? "idea" : "ideas"} ${done}`);
  if (refusals.length) notify(`${ids.length - changed} not changed. ${refusals[0]}`, "error");
  redraw();
  if (document.activeElement === document.body)
    (document.querySelector<HTMLElement>(focusAfter) ?? document.querySelector<HTMLElement>(CHOOSE))?.focus({
      preventScroll: true,
    });
}

const CHOOSE = '[data-action="ideas-choose"]';
const markReady = (ids: string[], focusAfter: string) =>
  changeAll(ids, (id) => editIdea(id, { state: "ready" }), "marked ready", focusAfter);

function markChosenReady() {
  const drafts = visiblyChosen().filter((id) => ideaOf(id)?.state === "draft");
  if (!drafts.length) return notify("Every selected idea is ready already.");
  void markReady(drafts, CHOOSE);
}

function putFullIdInAddress() {
  const idea = ideaNamed(openIdea());
  if (!idea || idea.id === openIdea()) return;
  const params = new URLSearchParams(location.search);
  params.set("idea", idea.id);
  history.replaceState(null, "", `${location.pathname}?${params}`);
}

async function loadIdeasAndTabs(): Promise<boolean> {
  const drawn = Promise.allSettled([loadIdeas(), loadDirection(), loadList()]);
  void loadProjectName().catch(() => undefined);
  const loads = await drawn;
  putFullIdInAddress();
  if (loads.some((load) => load.status === "fulfilled" && load.value)) return true;
  const failed = loads.find((load) => load.status === "rejected");
  if (failed) throw failed.reason;
  return false;
}

export function loadIdeasPage(): Promise<boolean> {
  const loaded = loadIdeasAndTabs();
  void loadAssetStates().catch(() => undefined);
  return loaded;
}

export async function refreshIdeasPage() {
  if (isBusy()) return;
  const loaded = loadIdeasAndTabs();
  if (tabNow() === "board") void loadAssetStates().catch(() => undefined);
  if (await loaded) redraw();
}

function closeWhenGone(before: Idea[]) {
  const open = before.find(({ id }) => id === openIdea());
  if (!open || ideaOf(open.id)) return;
  notify(`${open.title} was removed from the board.`);
  closePanel();
}

async function groupChosen() {
  const ids = visiblyChosen();
  const name = await askGroup("Group these ideas", "Group", {
    hint: "An empty name takes them out of their group.",
    optional: true,
  });
  if (name !== undefined) await changeAll(ids, (id) => editIdea(id, { group: name }), "grouped", CHOOSE);
}

async function removeChosen() {
  const ids = visiblyChosen();
  if (await confirmRemoval(ids.length === 1 ? "this idea" : `these ${ids.length} ideas`))
    await changeAll(ids, removeIdea, "removed", CHOOSE);
}

function newAssetFrom(target: HTMLElement) {
  const opened = target.closest(".idea-panel") ? openIdea() : null;
  const selected = target.closest(".idea-bar") ? visiblyChosen() : undefined;
  void openNewAsset(() => {
    const idea = ideaOf(opened);
    if (idea) return startFrom(idea);
    if (!selected) return {};
    const entries = selected.filter((id) => ideaOf(id)?.state === "ready");
    return { entries, leftOut: selected.length - entries.length };
  });
}

async function renameGroup(from: string) {
  const to = await askGroup(`Rename ${from}`, "Rename", {
    value: from,
    hint: "The name of another group joins the two.",
  });
  if (!to || to === from) return;
  const { body, why } = await renameIdeas(from, to);
  if (!body) notify(why, "error");
  redraw();
}

export function initIdeas(options: {
  base: string;
  toast: (message: string, tone?: string, action?: { label: string; run: () => void }) => void;
  render: () => void;
  navigate: (path: string) => void;
  onPage: () => boolean;
  shownTab: () => string | null;
  openIdea: () => string | null;
  isSheet: () => boolean;
  thumbnailOf: (path: string) => string;
}) {
  ({ onPage, shownTab, openIdea, isSheet } = options);
  page = `${options.base}/ideas`;
  notify = options.toast;
  toBoard = () => options.navigate(page);
  initIdeaDirection(options);
  initIdeaStart(options);
  initIdeaList(options);
  initIdeaAssets(options);
  initIdeaLibrary({ ...options, afterLoading: closeWhenGone });
  closePanel = () => {
    const was = openIdea();
    options.navigate(page);
    document
      .querySelector<HTMLElement>(`.idea-card[data-idea="${CSS.escape(was ?? "")}"] .idea-open`)
      ?.focus({ preventScroll: true });
  };
  initIdeaPanel({ base: options.base, close: closePanel, openIdea, toast: options.toast });
  picker.type = "file";
  picker.id = "idea-files";
  picker.multiple = true;
  picker.hidden = true;
  document.body.append(picker);
  picker.addEventListener("change", () => {
    addFiles([...(picker.files ?? [])]);
    picker.value = "";
  });
  const carriesFiles = (event: DragEvent) => onPage() && event.dataTransfer?.types.includes("Files") === true;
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
    const typesText =
      (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) &&
      event.clipboardData?.types.includes("text/plain");
    if (!onPage() || !files?.length || typesText) return;
    event.preventDefault();
    addFiles(files);
  });
  document.addEventListener("input", (event) => {
    if (!(event.target instanceof HTMLInputElement)) return;
    if (event.target.id === "idea-text") sentence = event.target.value;
    if (event.target.id !== "idea-search") return;
    query = event.target.value;
    redraw();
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

function showMore(name: string) {
  const shown = shownIn.get(name) ?? GROUP_PAGE;
  shownIn.set(name, shown + GROUP_PAGE);
  redraw();
  document
    .querySelectorAll<HTMLElement>(`.idea-group[data-group="${CSS.escape(name)}"] .idea-open`)
    [shown]?.focus({ preventScroll: true });
}

function fold(name: string) {
  const folded = foldedGroups();
  const next = folded.includes(name) ? folded.filter((other) => other !== name) : [...folded, name];
  localStorage.setItem(foldedKey(), JSON.stringify(next));
  redraw();
}

const toggled = (set: Set<string>, value: string) => {
  if (!set.delete(value)) set.add(value);
  redraw();
};

export function handleIdeasAction(action: string | undefined, target: HTMLElement): boolean {
  if (
    handleIdeaPanelAction(action, target) ||
    handleDirectionAction(action, target) ||
    handleListAction(action, target) ||
    handleIdeaAssetsAction(action, target) ||
    handleStartAction(action)
  )
    return true;
  const group = target.closest<HTMLElement>("[data-group]")?.dataset.group ?? "";
  const value = target.closest<HTMLElement>("[data-value]")?.dataset.value ?? "";
  const actions: Record<string, () => void> = {
    "ideas-add": () => {
      picker.accept = ideaLibrary()?.limits.types.join() ?? "";
      picker.click();
    },
    "ideas-tray-done": () => {
      clearTray();
      redraw();
      document.querySelector<HTMLElement>(".idea-drop")?.focus({ preventScroll: true });
    },
    "ideas-more": () => showMore(group),
    "ideas-fold": () => fold(group),
    "ideas-rename": () => void renameGroup(group),
    "ideas-group-ready": () =>
      void markReady(
        matching()
          .filter((idea) => idea.group === group && idea.state === "draft")
          .map(({ id }) => id),
        `.idea-group[data-group="${CSS.escape(group)}"] .idea-fold`,
      ),
    "ideas-state": () => {
      shownState = value === "draft" || value === "ready" ? value : "all";
      redraw();
    },
    "ideas-kind": () => toggled(shownKinds, value),
    "ideas-choose": () => {
      choosing = !choosing;
      chosen.clear();
      redraw();
    },
    "ideas-pick": () => toggled(chosen, target.closest<HTMLElement>("[data-idea]")?.dataset.idea ?? ""),
    "new-asset": () => newAssetFrom(target),
    "ideas-chosen-group": () => void groupChosen(),
    "ideas-chosen-ready": markChosenReady,
    "ideas-chosen-remove": () => void removeChosen(),
  };
  const act = action === undefined ? undefined : actions[action];
  act?.();
  return act !== undefined;
}

function picture({ kind, url = "", still_urls: [still = url] = [] }: Idea): string {
  const image = `<img loading="lazy" decoding="async" draggable="false" src="${esc(kind === "gif" ? url : still)}" alt="">`;
  return kind === "gif"
    ? `<picture><source srcset="${esc(still)}" media="(prefers-reduced-motion: reduce)">${image}</picture>`
    : image;
}

function face(idea: Idea): string {
  const { kind, title, note, pinned } = idea;
  if (kind === "text") return `<span class="idea-face idea-words">${esc(note || title)}</span>`;
  const badge = BADGES[kind] ? `<span class="idea-kind">${BADGES[kind]}</span>` : "";
  const lead = pinned ? `<span class="idea-lead" role="img" aria-label="Leads the direction">★</span>` : "";
  return `<span class="idea-face">${picture(idea)}${badge}${lead}</span>`;
}

function card(idea: Idea): string {
  const { id, short, title, kind, state, takes } = idea;
  const chip = state === "ready" ? ["done", "Ready"] : ["queued", "Draft"];
  const body = `${face(idea)}<span class="idea-title">${esc(title)}</span><span class="idea-facts"><span class="badge state-chip s-${chip[0]}" data-state="${state}">${chip[1]}</span>${idea.added_by === PERSON ? "" : `<span class="idea-agent" title="Added by ${esc(idea.added_by)}">agent</span>`}</span>${kind === "text" ? "" : `<span class="idea-takes">${esc(takes.join(" · ") || "nothing to take yet")}</span>`}`;
  const control = choosing
    ? `<button type="button" class="idea-open" data-action="ideas-pick" aria-pressed="${chosen.has(id)}">${body}</button>`
    : `<a class="idea-open" data-nav href="${page}?idea=${encodeURIComponent(id)}"${openIdea() === id ? ` aria-current="true"` : ""}>${body}</a>`;
  return `<li class="idea-card is-${state}${addedNow.has(id) ? " is-new" : ""}" data-idea="${esc(id)}">${control}<code class="idea-short">${esc(short)}</code></li>`;
}

const newestFirst = (a: Idea, b: Idea) => b.added_at.localeCompare(a.added_at);

const searched = () => query.trim().toLowerCase();

function matching(): Idea[] {
  const words = searched();
  return ideas().filter(
    (idea) =>
      (shownState === "all" || idea.state === shownState) &&
      (!shownKinds.size || shownKinds.has(idea.kind)) &&
      (`${idea.title}\n${idea.note}\n${idea.group}`.toLowerCase().includes(words) || isFoundByAsset(idea, words)),
  );
}

const everyIdeaOf = (name: string) => ideas().filter((idea) => idea.group === name);

function group(name: string, members: Idea[], folded: boolean): string {
  const shown = folded ? [] : members.slice(0, shownIn.get(name) ?? GROUP_PAGE);
  const more = folded ? 0 : members.length - shown.length;
  const drafts = members.filter(({ state }) => state === "draft").length;
  const label = esc(name || "Not grouped");
  const showMoreIdeas = more
    ? `<button type="button" class="btn ghost" data-action="ideas-more">Show ${Math.min(more, GROUP_PAGE)} more</button>`
    : "";
  const off = working || blockedBy() ? " disabled" : "";
  const rename = name ? `<button type="button" class="btn ghost" data-action="ideas-rename"${off}>Rename</button>` : "";
  const ready = drafts
    ? `<button type="button" class="btn ghost" data-action="ideas-group-ready"${off}>Mark ${drafts} ready</button>`
    : "";
  return `<section class="idea-group" data-group="${esc(name)}"><header><button type="button" class="idea-fold" data-action="ideas-fold" aria-expanded="${!folded}" aria-label="${folded ? "Open" : "Close"} ${label}"><svg class="ic sm" aria-hidden="true"><use href="#${ICONS.next}"/></svg></button><h2>${label}</h2><span class="idea-count mono">${members.length - drafts} of ${members.length} ready</span><span class="idea-group-acts">${rename}${ready}</span></header>
    ${folded ? "" : `<div class="idea-row"><div class="idea-own"><ul class="idea-grid">${shown.map(card).join("")}</ul>${showMoreIdeas}</div>${assetsBeside(name, everyIdeaOf(name), searched())}</div>`}</section>`;
}

function groups(shown: Idea[]): string {
  if (!shown.length) return `<p class="muted">No idea matches. Clear the search or the filters.</p>`;
  const newest = [...shown].reverse().sort(newestFirst);
  const names = [...new Set(shown.map((idea) => idea.group))].sort((a, b) => Number(a !== "") - Number(b !== ""));
  const folded = foldedGroups();
  return names
    .map((name) =>
      group(
        name,
        newest.filter((idea) => idea.group === name),
        folded.includes(name),
      ),
    )
    .join("");
}

function found(): string {
  const shown = matching();
  const wanted = wantedWithNoIdea(searched());
  const onlyWanted = !shown.length && searched() !== "" && wanted !== "";
  return `${onlyWanted ? "" : groups(shown)}${wanted}`;
}

const inForm = () =>
  `<form class="idea-write"><input id="idea-text" autocomplete="off" enterkeyhint="done" maxlength="${ideaLibrary()?.limits.text.note}" placeholder="Write an idea in a sentence" aria-label="Write an idea"><button id="idea-save" class="btn">Save draft</button></form>`;

const composer = () =>
  `<div class="idea-composer"><button type="button" class="idea-drop" data-action="ideas-add"><span aria-hidden="true">+</span> Drop images or GIFs here, paste one, or click to choose files</button>${inForm()}</div>`;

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

function tools(): string {
  const all = ideas();
  const count = (state: Idea["state"]) => all.filter((idea) => idea.state === state).length;
  const segment = (value: typeof shownState, label: string, n: number) =>
    `<button type="button" data-action="ideas-state" data-value="${value}" aria-pressed="${shownState === value}">${label} <span class="mono">${n}</span></button>`;
  const kinds = KINDS.map(
    ([kind, label]) =>
      `<button type="button" class="chip" data-action="ideas-kind" data-value="${kind}" aria-pressed="${shownKinds.has(kind)}">${label}</button>`,
  ).join("");
  return `<div class="idea-tools"><label class="search"><svg class="ic sm" aria-hidden="true"><use href="#${ICONS.search}"/></svg><input type="search" id="idea-search" aria-label="Search ideas and assets" placeholder="Search ideas and assets" enterkeyhint="search" value="${esc(query)}"></label>
    <div class="segmented" role="group" aria-label="State">${segment("all", "All", all.length)}${segment("draft", "Drafts", count("draft"))}${segment("ready", "Ready", count("ready"))}</div>
    <div class="chips" role="group" aria-label="Kind">${kinds}</div>
    <button type="button" class="btn ghost" data-action="ideas-choose" aria-pressed="${choosing}"${blockedBy() ? " disabled" : ""}>${choosing ? "Done selecting" : "Select"}</button></div>`;
}

function chosenBar(): string {
  if (!choosing) return "";
  const count = visiblyChosen().length;
  const off = working || !count ? " disabled" : "";
  const act = (action: string, label: string) =>
    `<button type="button" class="btn" data-action="ideas-chosen-${action}"${off}>${label}</button>`;
  return `<div class="idea-bar" role="group" aria-label="Selected ideas"><b role="status">${working ? "Working…" : `${count} selected`}</b><button type="button" class="btn" data-action="new-asset"${off}>New asset…</button>${act("group", "Group…")}${act("ready", "Mark ready")}${act("remove", "Remove")}</div>`;
}

function lead(): string {
  if (!ideas().length) return "No idea yet.";
  const ready = ideas().filter(({ state }) => state === "ready").length;
  const drafts = ideas().length - ready;
  const current = directionInForce();
  const first = ready
    ? `${ready} ready ${ready === 1 ? "idea" : "ideas"} ${current ? `${ready === 1 ? "feeds" : "feed"} direction v${current.version}` : "can set the direction"}.`
    : "No idea is ready yet.";
  return `${first} ${drafts} ${drafts === 1 ? "draft waits" : "drafts wait"} for you.`;
}

const ADD = `<button type="button" class="btn approve" data-action="ideas-add">Add ideas</button>`;
const reason = (why: string) => `<p id="ideas-off" class="action-reason muted">${esc(why)}</p>`;
const cannotAdd = (why: string) =>
  `<button type="button" class="btn approve main-action" data-action="ideas-add" disabled aria-describedby="ideas-off">Add ideas</button>${reason(why)}`;

type Tab = "board" | "direction" | "assets";
const tabNow = (): Tab => {
  const asked = shownTab();
  return asked === "direction" || asked === "assets" ? asked : "board";
};

function tabs(shown: Tab): string {
  const tab = (id: Tab, label: string, mark: string) =>
    `<a data-nav href="${page}${id === "board" ? "" : `?tab=${id}`}"${id === shown ? ` aria-current="page"` : ""}>${label} ${mark}</a>`;
  return `<nav class="settings-tabs idea-tabs" aria-label="Ideas views">${tab("board", "Board", `<span class="tab-mark">${ideas().length}</span>`)}${tab("direction", "Direction", directionTabMark())}${tab("assets", "Asset list", listTabMark())}</nav>`;
}

let drawnPage = "";
let drawnAddress = "";

export function ideasPage(...asked: Parameters<typeof newPage>): string {
  if (drawnAddress === location.href && holdsDrawing()) return drawnPage;
  drawnAddress = location.href;
  drawnPage = newPage(...asked);
  return drawnPage;
}

function newPage(head: (tools?: string) => string, waiting: string, doorsTo: (capability: string) => string): string {
  const blocked = blockedBy();
  const add = blocked ? cannotAdd(blocked) : ADD;
  if (isUnreadable()) return head(add);
  if (!ideaLibrary()) return `${head()}${waiting}`;
  const shown = tabNow();
  const start = startSteps();
  if (shown !== "board") {
    const { tools: act, body } = shown === "direction" ? directionTab(page, waiting) : listTab(page, waiting);
    return `${head(act)}<p class="place-lead">${lead()}</p>${start}${tabs(shown)}${body}${doorsTo(shown === "direction" ? "assets.direction" : "assets.list")}`;
  }
  if (!ideas().length && !uploads.length)
    return `${head()}${start}${tabs("board")}${emptyState(
      "ideas",
      "Start with what you have",
      "Drop mocks, concept images and GIFs anywhere on this page, or write an idea: everything starts as a draft, and New asset draws from ready ideas only.",
      { label: "Add ideas", action: "ideas-add", off: blocked !== "" },
      blocked ? reason(blocked) : inForm(),
    )}${wantedWithNoIdea("")}`;
  const open = ideaOf(openIdea());
  return `<div class="idea-board"${open && isSheet() ? " inert" : ""}>${head(add)}<p class="place-lead">${lead()}</p>${start}${tabs("board")}${blocked ? "" : composer()}${tray()}${tools()}${found()}${chosenBar()}${doorsTo("assets.ideas")}</div>${open ? ideaPanel(open, face(open)) : ""}`;
}
