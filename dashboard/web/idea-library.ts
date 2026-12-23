import { controlled } from "./fleet-control.ts";

export type Idea = {
  id: string;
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
  used_by?: { directions: number[]; assets: string[] };
};
export type IdeaEdit = Partial<Pick<Idea, "title" | "state" | "group" | "takes" | "note" | "source" | "pinned">>;
type Library = {
  entries: Idea[];
  writable: boolean;
  limits: {
    bytes: number;
    types: string[];
    pinned: number;
    text: { title: number; note: number; group: number; source: number };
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
let unreadable = "";
let changes = 0;
let writes = 0;
let composing = false;
let drawLater = false;
let lastEdit: Promise<unknown> = Promise.resolve();

export const ideaLibrary = () => library;
export const ideas = () => library?.entries ?? [];
export const ideaOf = (id: string | null) => ideas().find((idea) => idea.id === id);
export const isComposing = () => composing;
export const isUnreadable = () => unreadable !== "";
export const groupNames = () => [...new Set(ideas().map(({ group }) => group))].filter(Boolean).sort();
export const blockedBy = () =>
  unreadable ? `The ideas could not be read: ${unreadable}` : library?.writable === false ? NO_ACCESS : "";

export function redraw() {
  drawLater = composing;
  if (!composing) render();
}

export function initIdeaLibrary(options: { base: string; render: () => void }) {
  ({ base, render } = options);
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
  const res = await fetch(`${base}/api/references`);
  const found = (await res.json().catch(() => ({}))) as Library & { error?: string };
  if (asked !== changes) return false;
  const reason = res.ok ? "" : (found.error ?? `the dashboard answered ${res.status}`);
  if (reason === unreadable && (reason || JSON.stringify(found) === JSON.stringify(library))) return false;
  unreadable = reason;
  if (!reason) library = found;
  return true;
}

export async function refreshIdeas() {
  if (writes || composing) return;
  if (await loadIdeas()) redraw();
}

export async function write<Body>(path: string, body: unknown): Promise<Answer<Body>> {
  changes++;
  writes++;
  try {
    const res = await controlled(`${base}/api/references${path}`, { body });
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

const only = (idea: Idea, names: string[]) =>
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
  return inTurn(async () => {
    const answer = await write<Idea>("/edit", { id, ...edit });
    const now = ideaOf(id);
    if (now && answer.body) Object.assign(now, only(answer.body, [...names, "state", "pinned"]));
    else if (now && !decidedByServer) Object.assign(now, before);
    return answer;
  });
}

export const removeIdea = (id: string): Promise<Answer> =>
  inTurn(async () => {
    const answer = await write<Idea>("/remove", { id });
    if (answer.body && library) library.entries = library.entries.filter((idea) => idea.id !== id);
    return answer;
  });

export const renameIdeas = (from: string, to: string): Promise<Answer> =>
  inTurn(async () => {
    const answer = await write<Idea>("/group", { from, to });
    if (answer.body) for (const idea of ideas()) if (idea.group === from) idea.group = to.trim();
    return answer;
  });
