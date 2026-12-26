import { controlled } from "./ask.ts";
import { readShared } from "./requests.ts";

export type Idea = {
  id: string;
  short: string;
  title: string;
  kind: "image" | "gif" | "asset" | "text";
  state: "draft" | "ready";
  group: string;
  takes: string[];
  note: string;
  source: string;
  pinned: boolean;
  added_at: string;
  added_by: string;
  picture?: { type: string; width: number; height: number; frames: number; bytes: number; sha256: string };
  url?: string;
  still_urls?: string[];
  used_by?: { directions: number[]; assets: string[]; links?: { asset: string; by: string }[] };
};
export type IdeaEdit = Partial<Pick<Idea, "title" | "state" | "group" | "takes" | "note" | "source" | "pinned">>;
type Library = {
  entries: Idea[];
  writable: boolean;
  leading: string[];
  kinds: string[];
  poses: Record<string, string>;
  own_poses: Record<string, Record<string, string>>;
  cannot_create: string | null;
  has_assets: boolean;
  limits: {
    bytes: number;
    types: string[];
    pinned: number;
    style_images: number;
    text: Record<
      "title" | "note" | "group" | "source" | "style" | "rule" | "rules" | "colours" | "colourName" | "assetName",
      number
    >;
  };
};
export type Answer<Body = Idea> = { body?: Body; status: number; why: string };

export const UNAUTHORISED = 401;
export const NO_ANSWER = "Not saved: the file could not be read, or the dashboard gave no answer. Try again.";
const NO_SECRET = "Not saved: the dashboard secret is needed.";
const NO_ACCESS = "Adding needs fleet.access in the dashboard config: an allowed login or a secret file.";

let base = "";
let render: () => void = () => {};
let library: Library | undefined;
let afterLoading: (before: Idea[]) => void = () => {};
let unreadable = "";
let changes = 0;
let writes = 0;
let composing = false;
let pressing = false;
let drawLater = false;
let lastEdit: Promise<unknown> = Promise.resolve();
let edits = 0;
const newestEditOf = new Map<string, number>();

export const ideaLibrary = () => library;
export const ideas = () => library?.entries ?? [];
export const ideaOf = (id: string | null) => ideas().find((idea) => idea.id === id);
const SHORTEST_NAME = 4;
export function ideaNamed(name: string | null): Idea | undefined {
  if (!name || name.length < SHORTEST_NAME) return undefined;
  const matches = ideas().filter(({ id }) => id.startsWith(name));
  return matches.length === 1 ? matches[0] : undefined;
}
export const isComposing = () => composing;
export const isUnreadable = () => unreadable !== "";
export const groupNames = () => [...new Set(ideas().map(({ group }) => group))].filter(Boolean).sort();
export const blockedBy = () =>
  unreadable ? `The ideas could not be read: ${unreadable}` : library?.writable === false ? NO_ACCESS : "";

export function redraw() {
  drawLater = composing || pressing;
  if (!drawLater) render();
}

export function holdsDrawing(): boolean {
  if (pressing) drawLater = true;
  return pressing;
}

function release() {
  pressing = false;
  setTimeout(() => {
    if (drawLater) redraw();
  });
}

export function initIdeaLibrary(options: { base: string; render: () => void; afterLoading: (before: Idea[]) => void }) {
  ({ base, render, afterLoading } = options);
  document.addEventListener(
    "mousedown",
    () => {
      pressing = true;
    },
    true,
  );
  for (const end of ["mouseup", "dragend", "contextmenu"]) document.addEventListener(end, release, true);
  addEventListener("blur", release);
  document.addEventListener("compositionstart", () => {
    composing = true;
  });
  document.addEventListener("compositionend", () => {
    composing = false;
    if (drawLater) redraw();
  });
}

export async function loadIdeas(): Promise<boolean> {
  const asked = changes;
  const res = await readShared(`${base}/api/references`);
  const found = (await res.json().catch(() => ({}))) as Library & { error?: string };
  if (asked !== changes) return false;
  const reason = res.ok ? "" : (found.error ?? `the dashboard answered ${res.status}`);
  if (reason === unreadable && (reason || JSON.stringify(found) === JSON.stringify(library))) return false;
  unreadable = reason;
  const before = ideas();
  if (!reason) library = found;
  afterLoading(before);
  return true;
}

export const changesSoFar = () => changes;
const isPickingColour = () => document.activeElement?.matches("input[type=color]") === true;
export const isBusy = () => writes > 0 || composing || isPickingColour();

export async function write<Body>(path: string, body: unknown): Promise<Answer<Body>> {
  changes++;
  writes++;
  try {
    const res = await controlled(`${base}${path}`, { body });
    const answer = (await res.json().catch(() => ({}))) as Body & { error?: string };
    if (res.ok) return { body: answer, status: res.status, why: "" };
    const why = res.status === UNAUTHORISED ? NO_SECRET : (answer.error ?? `The dashboard answered ${res.status}.`);
    return { status: res.status, why };
  } catch {
    return { status: 0, why: NO_ANSWER };
  } finally {
    writes--;
    changes++;
  }
}

export function keepIdea(idea: Idea): boolean {
  if (!library || ideaOf(idea.id)) return false;
  library.entries.push(idea);
  return true;
}

const only = (idea: Partial<Idea>, names: string[]) =>
  Object.fromEntries(Object.entries(idea).filter(([k]) => names.includes(k)));

function inTurn<Result>(work: () => Promise<Result>): Promise<Result> {
  const next = lastEdit.then(work);
  lastEdit = next;
  return next;
}

export function editIdea(id: string, edit: IdeaEdit): Promise<Answer> {
  const names = Object.keys(edit);
  const idea = ideaOf(id);
  const before = idea && only(idea, names);
  const decidedByServer = edit.state !== undefined || edit.pinned !== undefined;
  if (idea && !decidedByServer) Object.assign(idea, edit);
  const turn = ++edits;
  for (const name of names) newestEditOf.set(`${id} ${name}`, turn);
  return inTurn(async () => {
    const answer = await write<Idea>("/api/references/edit", { id, ...edit });
    const now = ideaOf(id);
    const settled = names.filter((name) => newestEditOf.get(`${id} ${name}`) === turn);
    if (now && answer.body) Object.assign(now, only(answer.body, [...settled, "state", "pinned"]));
    else if (now && before && !decidedByServer) Object.assign(now, only(before, settled));
    return answer;
  });
}

export const removeIdea = (id: string): Promise<Answer> =>
  inTurn(async () => {
    const answer = await write<Idea>("/api/references/remove", { id });
    if (answer.body && library) library.entries = library.entries.filter((idea) => idea.id !== id);
    return answer;
  });

export const renameIdeas = (from: string, to: string): Promise<Answer> =>
  inTurn(async () => {
    const answer = await write<Idea>("/api/references/group", { from, to });
    if (answer.body) for (const idea of ideas()) if (idea.group === from) idea.group = to.trim();
    return answer;
  });
