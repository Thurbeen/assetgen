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
  isUnreadable,
  loadIdeas,
  NOTHING_TO_TAKE,
  redraw,
  UNAUTHORISED,
} from "./idea-library.ts";
import { handleIdeaPanelAction, ideaPanel, initIdeaPanel } from "./idea-panel.ts";
import { copyToAddIdeas, loadProjectName } from "./idea-panel-assets.ts";
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";
import { openNewAsset } from "./new-asset.ts";

const PERSON = "owner";
const GROUP_PAGE = 12;
const BADGES: Partial<Record<Idea["kind"], string>> = { gif: "GIF", asset: "Asset" };

let page = "";
let notify: (message: string, tone?: string) => void = () => {};
let shownTab: () => string | null = () => null;
let openIdea: () => string | null = () => null;
let isSheet: () => boolean = () => false;
let closePanel: () => void = () => {};

let query = "";
let shownState: Idea["state"] | "all" = "all";
let working = false;
const shownIn = new Map<string, number>();

const foldedKey = () => `thurcast-ideas-folded:${page}`;
function foldedGroups(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(foldedKey()) ?? "[]");
    return Array.isArray(kept) ? kept : [];
  } catch {
    return [];
  }
}

const everyIdeaOf = (name: string) => ideas().filter((idea) => idea.group === name);
const draftsIn = (some: Idea[]) => some.filter(({ state }) => state === "draft");

async function markGroupReady(name: string, drawn: string[]) {
  if (working) return;
  working = true;
  redraw();
  const drafts = draftsIn(everyIdeaOf(name)).filter(({ id }) => drawn.includes(id));
  const refusals: string[] = [];
  let marked = 0;
  for (const { id } of drafts) {
    const { body, status, why } = await editIdea(id, { state: "ready" });
    if (body) marked++;
    else refusals.push(why);
    if (status === UNAUTHORISED) break;
  }
  working = false;
  if (marked) notify(`${marked} ${marked === 1 ? "idea" : "ideas"} marked ready`);
  if (refusals.length) notify(`${drafts.length - marked} not changed. ${refusals[0]}`, "error");
  redraw();
  if (document.activeElement === document.body)
    document
      .querySelector<HTMLElement>(`[data-group="${CSS.escape(name)}"] :is(.idea-fold, .idea-open)`)
      ?.focus({ preventScroll: true });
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
  void loadProjectName().then(
    (isNamed) => isNamed && tabNow() === "direction" && redraw(),
    () => undefined,
  );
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

export function initIdeas(options: {
  base: string;
  toast: (message: string, tone?: string, action?: { label: string; run: () => void }) => void;
  render: () => void;
  navigate: (path: string) => void;
  shownTab: () => string | null;
  openIdea: () => string | null;
  isSheet: () => boolean;
  thumbnailOf: (path: string) => string;
}) {
  ({ shownTab, openIdea, isSheet } = options);
  page = `${options.base}/ideas`;
  notify = options.toast;
  initIdeaDirection(options);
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
  document.addEventListener("input", (event) => {
    if (!(event.target instanceof HTMLInputElement) || event.target.id !== "idea-search") return;
    query = event.target.value;
    redraw();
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

export function handleIdeasAction(action: string | undefined, target: HTMLElement): boolean {
  if (
    handleIdeaPanelAction(action, target) ||
    handleDirectionAction(action, target) ||
    handleListAction(action, target) ||
    handleIdeaAssetsAction(action, target)
  )
    return true;
  const group = target.closest<HTMLElement>("[data-group]")?.dataset.group ?? "";
  const value = target.closest<HTMLElement>("[data-value]")?.dataset.value ?? "";
  const actions: Record<string, () => void> = {
    "ideas-copy": copyToAddIdeas,
    "ideas-more": () => showMore(group),
    "ideas-fold": () => fold(group),
    "ideas-group-ready": () => void markGroupReady(group, value.split(" ")),
    "ideas-state": () => {
      shownState = value === "draft" || value === "ready" ? value : "all";
      redraw();
    },
    "new-asset": () => void openNewAsset(),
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

type InGrid = { below: string };

const groupLabel = (name: string) => esc(name || "Not grouped");

function card(idea: Idea, inGrid?: InGrid): string {
  const { id, short, title, kind, state, takes, group: name } = idea;
  const chip = state === "ready" ? ["done", "Ready"] : ["queued", "Draft"];
  const lastLine = inGrid
    ? `<span class="idea-group-name" title="${groupLabel(name)}">${groupLabel(name)}</span>`
    : kind === "text"
      ? ""
      : `<span class="idea-takes">${esc(takes.join(" · ") || NOTHING_TO_TAKE)}</span>`;
  const body = `${face(idea)}<span class="idea-title">${esc(title)}</span><span class="idea-facts"><span class="badge state-chip s-${chip[0]}" data-state="${state}">${chip[1]}</span>${idea.added_by === PERSON ? "" : `<span class="idea-agent" title="Added by ${esc(idea.added_by)}">agent</span>`}</span>${lastLine}`;
  return `<li class="idea-card is-${state}" data-idea="${esc(id)}"${inGrid ? ` data-group="${esc(name)}"` : ""}><a class="idea-open" data-nav href="${page}?idea=${encodeURIComponent(id)}"${openIdea() === id ? ` aria-current="true"` : ""}>${body}</a><code class="idea-short">${esc(short)}</code>${inGrid?.below ?? ""}</li>`;
}

const newestFirst = (a: Idea, b: Idea) => b.added_at.localeCompare(a.added_at);

const searched = () => query.trim().toLowerCase();

function matching(): Idea[] {
  const words = searched();
  return ideas().filter(
    (idea) =>
      (shownState === "all" || idea.state === shownState) &&
      (`${idea.title}\n${idea.note}\n${idea.group}`.toLowerCase().includes(words) || isFoundByAsset(idea, words)),
  );
}

const showsEveryDraft = (name: string, members: Idea[]) =>
  draftsIn(members).length > 0 && draftsIn(members).length === draftsIn(everyIdeaOf(name)).length;

const markReady = (name: string, members: Idea[]) =>
  `<button type="button" class="btn ghost" data-action="ideas-group-ready" data-value="${draftsIn(members)
    .map(({ id }) => esc(id))
    .join(
      " ",
    )}" aria-label="Mark group ready: ${groupLabel(name)}"${working || blockedBy() ? " disabled" : ""}>Mark group ready</button>`;

function group(name: string, members: Idea[], assets: string, folded: boolean): string {
  const shown = folded ? [] : members.slice(0, shownIn.get(name) ?? GROUP_PAGE);
  const more = folded ? 0 : members.length - shown.length;
  const label = groupLabel(name);
  const showMoreIdeas = more
    ? `<button type="button" class="btn ghost" data-action="ideas-more">Show ${Math.min(more, GROUP_PAGE)} more</button>`
    : "";
  return `<section class="idea-group" data-group="${esc(name)}"><header><button type="button" class="idea-fold" data-action="ideas-fold" aria-expanded="${!folded}" aria-label="${folded ? "Open" : "Close"} ${label}"><svg class="ic sm" aria-hidden="true"><use href="#${ICONS.next}"/></svg></button><h2>${label}</h2><span class="idea-count mono">${members.length - draftsIn(members).length} of ${members.length} ready</span>${showsEveryDraft(name, members) ? markReady(name, members) : ""}</header>
    ${folded ? "" : `<div class="idea-row"><div class="idea-own"><ul class="idea-grid">${shown.map((idea) => card(idea)).join("")}</ul>${showMoreIdeas}</div>${assets}</div>`}</section>`;
}

function cardsInGrid(name: string, members: Idea[]): string {
  const offersReady = members.length > 1 && showsEveryDraft(name, members);
  const firstDraft = offersReady ? draftsIn(members)[0] : undefined;
  return members.map((idea) => card(idea, { below: idea === firstDraft ? markReady(name, members) : "" })).join("");
}

const withoutAsset = (cards: string, count: number) =>
  `<section class="idea-without-asset" aria-labelledby="ideas-without-asset"><h2 id="ideas-without-asset">No asset yet <span class="idea-count mono">${count}</span></h2><ul class="idea-grid is-dense">${cards}</ul></section>`;

function groups(shown: Idea[]): string {
  if (!shown.length) return `<p class="muted">No idea matches. Clear the search or the filters.</p>`;
  const newest = [...shown].reverse().sort(newestFirst);
  const names = [...new Set(shown.map((idea) => idea.group))].sort((a, b) => Number(a !== "") - Number(b !== ""));
  const folded = foldedGroups();
  let rows = "";
  let grid = "";
  let countInGrid = 0;
  for (const name of names) {
    const members = newest.filter((idea) => idea.group === name);
    const assets = assetsBeside(name, everyIdeaOf(name), searched());
    if (assets) rows += group(name, members, assets, folded.includes(name));
    else {
      grid += cardsInGrid(name, members);
      countInGrid += members.length;
    }
  }
  return `${rows}${grid ? withoutAsset(grid, countInGrid) : ""}`;
}

function found(): string {
  const shown = matching();
  const wanted = wantedWithNoIdea(searched());
  const onlyWanted = !shown.length && searched() !== "" && wanted !== "";
  return `${onlyWanted ? "" : groups(shown)}${wanted}`;
}

function tools(): string {
  const all = ideas();
  const count = (state: Idea["state"]) => all.filter((idea) => idea.state === state).length;
  const segment = (value: typeof shownState, label: string, n: number) =>
    `<button type="button" data-action="ideas-state" data-value="${value}" aria-pressed="${shownState === value}">${label} <span class="mono">${n}</span></button>`;
  return `<div class="idea-tools"><label class="search"><svg class="ic sm" aria-hidden="true"><use href="#${ICONS.search}"/></svg><input type="search" id="idea-search" aria-label="Search ideas and assets" placeholder="Search ideas and assets" enterkeyhint="search" value="${esc(query)}"></label>
    <div class="segmented" role="group" aria-label="State">${segment("all", "All", all.length)}${segment("draft", "Drafts", count("draft"))}${segment("ready", "Ready", count("ready"))}</div></div>`;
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

export type Waiting = { direction: boolean; review: number; reviewHref: string };

function waitingLine({ direction, review, reviewHref }: Waiting): string {
  const links = [
    direction ? `<a data-nav href="${page}?tab=direction">a direction to confirm</a>` : "",
    review ? `<a data-nav href="${esc(reviewHref)}">${review} in Review</a>` : "",
  ].filter(Boolean);
  return links.length ? `<p class="place-lead idea-waiting"><b>Waiting for you</b>: ${links.join(" · ")}</p>` : "";
}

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

function newPage(
  head: (tools?: string) => string,
  loading: string,
  doorsTo: (capability: string) => string,
  waiting: Waiting,
): string {
  const blocked = blockedBy();
  const reason = blocked ? `<p class="action-reason muted">${esc(blocked)}</p>` : "";
  if (isUnreadable()) return `${head()}${reason}`;
  if (!ideaLibrary()) return `${head()}${loading}`;
  const shown = tabNow();
  if (shown !== "board") {
    const { tools: act, body } =
      shown === "direction" ? { tools: "", body: directionTab(page, loading) } : listTab(page, loading);
    return `${head(act)}<p class="place-lead">${lead()}</p>${tabs(shown)}${body}${doorsTo(shown === "direction" ? "assets.direction" : "assets.list")}`;
  }
  if (!ideas().length)
    return `${head()}${waitingLine(waiting)}${tabs("board")}${emptyState(
      "ideas",
      "Start with what you have",
      "Give your agent mocks, concept images, GIFs or a sentence in its chat, and each lands here as a draft.",
      { label: "Copy for the chat", action: "ideas-copy" },
    )}${wantedWithNoIdea("")}`;
  const open = ideaOf(openIdea());
  return `<div class="idea-board"${open && isSheet() ? " inert" : ""}>${head()}${waitingLine(waiting) || `<p class="place-lead">${lead()}</p>`}${tabs("board")}${reason}<div data-keep="ideas-found">${tools()}${found()}</div></div>${open ? ideaPanel(open, face(open)) : ""}`;
}
