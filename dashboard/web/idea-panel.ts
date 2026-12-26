import { choose } from "./ask.ts";
import {
  type Answer,
  editIdea,
  groupNames,
  type Idea,
  type IdeaEdit,
  ideaLibrary,
  ideaOf,
  ideas,
  redraw,
  removeIdea,
} from "./idea-library.ts";
import {
  assetsFromIdea,
  copyForTheChat,
  handlePanelAssetsAction,
  initPanelAssets,
  type Notify,
} from "./idea-panel-assets.ts";
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";

const TEXT_FIELDS = ["title", "note", "source"];
const TAKES = ["palette", "shape", "material", "lighting", "motion"];
const KIND_NAMES: Record<Idea["kind"], string> = {
  image: "Image",
  gif: "GIF",
  asset: "Asset of this project",
  text: "Written idea",
};
const KILOBYTE = 1024;
const SHOWN_HASH = 12;

const refusals = new Map<string, { why: string; text?: string }>();
let close: () => void = () => {};
let openIdea: () => string | null = () => null;
let notify: (message: string, tone?: string) => void = () => {};

const refusalOf = (id: string, field: string) => refusals.get(`${id} ${field}`);

export async function askGroup(
  title: string,
  ok: string,
  { value = "", hint = "", optional = false } = {},
): Promise<string | undefined> {
  const most = ideaLibrary()?.limits.text.group;
  const form = await choose(
    `<h3>${esc(title)}</h3>${hint ? `<p>${esc(hint)}</p>` : ""}<label>Group name <input name="group" list="idea-groups" autocomplete="off" maxlength="${most}" value="${esc(value)}"${optional ? "" : " required"} autofocus></label><datalist id="idea-groups">${groupNames()
      .map((name) => `<option value="${esc(name)}"></option>`)
      .join("")}</datalist>`,
    ok,
  );
  return form && String(new FormData(form).get("group") ?? "").trim();
}

export const confirmRemoval = async (what: string) =>
  Boolean(
    await choose(
      `<h3>Remove ${esc(what)}?</h3><p>The library's copy is deleted. An asset already drawn keeps its own copies.</p>`,
      "Remove",
    ),
  );

function refuse(id: string, field: string, why: string, text?: string) {
  refusals.set(`${id} ${field}`, { why, text });
  if (openIdea() !== id) notify(why, "error");
}

function forgetSettledRefusals(id: string, field: string) {
  for (const [key, { text }] of refusals) if (key === `${id} ${field}` || text === undefined) refusals.delete(key);
}

async function save(id: string, field: string, edit: IdeaEdit) {
  if (!ideaOf(id)) return;
  refusals.delete(`${id} ${field}`);
  const saved = editIdea(id, edit);
  setTimeout(redraw);
  const { body, why } = await saved;
  if (body) forgetSettledRefusals(id, field);
  else refuse(id, field, why, TEXT_FIELDS.includes(field) ? Object.values(edit).join() : undefined);
  redraw();
}

function retry(id: string, field: string) {
  const text = refusalOf(id, field)?.text;
  if (text !== undefined) void save(id, field, { [field]: text });
}

async function moveTo(id: string, select: HTMLSelectElement) {
  if (select.selectedOptions[0]?.dataset.newGroup === undefined) return save(id, "group", { group: select.value });
  const name = await askGroup("New group", "Create");
  const now = ideaOf(id)?.group ?? "";
  if (name && name !== now) return save(id, "group", { group: name });
  select.value = now;
}

export const saveOpenField = () => {
  const field = document.activeElement;
  if (field instanceof HTMLElement && field.closest(".idea-panel")) field.blur();
};

export function initIdeaPanel(options: {
  base: string;
  close: () => void;
  openIdea: () => string | null;
  toast: Notify;
}) {
  initPanelAssets(options);
  ({ close, openIdea, toast: notify } = options);
  document.addEventListener("change", (event) => {
    const field = event.target;
    if (!(field instanceof HTMLElement) || !field.dataset.ideaField) return;
    const id = field.closest<HTMLElement>(".idea-panel")?.dataset.idea ?? "";
    if (field instanceof HTMLSelectElement) void moveTo(id, field);
    else if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)
      void save(id, field.dataset.ideaField, { [field.dataset.ideaField]: field.value });
  });
}

async function remove(idea: Idea) {
  if (!(await confirmRemoval(idea.title))) return;
  const { body, why }: Answer = await removeIdea(idea.id);
  if (body && openIdea() === idea.id) return close();
  if (!body) refuse(idea.id, "remove", why);
  redraw();
}

export function handleIdeaPanelAction(action: string | undefined, target: HTMLElement): boolean {
  if (action === "idea-close") {
    close();
    return true;
  }
  const idea = ideaOf(target.closest<HTMLElement>(".idea-panel")?.dataset.idea ?? null);
  const value = target.closest<HTMLElement>("[data-value]")?.dataset.value ?? "";
  if (!idea) return false;
  if (handlePanelAssetsAction(action, idea, value)) return true;
  if (action === "idea-state") void save(idea.id, "state", { state: value === "ready" ? "ready" : "draft" });
  else if (action === "idea-lead") void save(idea.id, "pinned", { pinned: !idea.pinned });
  else if (action === "idea-take")
    void save(idea.id, "takes", {
      takes: idea.takes.includes(value) ? idea.takes.filter((take) => take !== value) : [...idea.takes, value],
    });
  else if (action === "idea-retry") retry(idea.id, value);
  else if (action === "idea-remove") void remove(idea);
  else return false;
  return true;
}

function refusal({ id }: Idea, field: string): string {
  const refused = refusalOf(id, field);
  if (!refused) return "";
  const retry =
    refused.text === undefined
      ? ""
      : `<button type="button" class="btn" data-action="idea-retry" data-value="${field}">Try again</button>`;
  return `<div class="idea-refusal"><p role="alert">${esc(refused.why)}</p>${retry}</div>`;
}

const textIn = (idea: Idea, field: "title" | "note" | "source") => esc(refusalOf(idea.id, field)?.text ?? idea[field]);

const size = (bytes: number) =>
  bytes < KILOBYTE * KILOBYTE
    ? `${Math.max(1, Math.round(bytes / KILOBYTE))} KB`
    : `${(bytes / KILOBYTE / KILOBYTE).toFixed(1)} MB`;

function facts({ picture, added_by, used_by }: Idea): string {
  const directions = (used_by?.directions ?? []).map((v) => `direction ${v}`);
  const about = picture
    ? [
        picture.type.replace("image/", ""),
        `${picture.width}×${picture.height}`,
        ...(picture.frames > 1 ? [`${picture.frames} frames`] : []),
        size(picture.bytes),
        `sha256 ${picture.sha256.slice(0, SHOWN_HASH)}`,
      ]
    : ["text"];
  return `<p class="mono idea-about">${esc([...about, `added by ${added_by === "owner" ? "you" : added_by}`].join(" · "))}${directions.length ? `<br>Used by ${directions.join(", ")}` : ""}</p>`;
}

function takes(idea: Idea): string {
  if (idea.kind === "text") return "";
  return `<div class="idea-field"><span>Take</span><div class="chips">${TAKES.map((take) => `<button type="button" class="chip" data-action="idea-take" data-value="${take}" aria-pressed="${idea.takes.includes(take)}">${take}</button>`).join("")}</div>${refusal(idea, "takes")}</div>`;
}

function leading(idea: Idea): string {
  if (idea.kind === "text") return "";
  const most = ideaLibrary()?.limits.pinned;
  const now = ideas().filter(({ pinned }) => pinned).length;
  const ready = idea.state === "ready";
  return `<div class="idea-field"><button type="button" class="btn" data-action="idea-lead" aria-pressed="${idea.pinned}"${ready ? "" : " disabled"}>${idea.pinned ? "★ Leads the direction" : "☆ Lead the direction"}</button><span>${ready ? `${now} of ${most} lead` : "A ready picture can lead"}</span>${refusal(idea, "pinned")}</div>`;
}

const groupField = (idea: Idea) =>
  `<label class="idea-field"><span>Group</span><select id="idea-group" data-idea-field="group"><option value="">Not grouped</option>${groupNames()
    .map((name) => `<option value="${esc(name)}"${name === idea.group ? " selected" : ""}>${esc(name)}</option>`)
    .join("")}<option data-new-group>New group…</option></select>${refusal(idea, "group")}</label>`;

export function ideaPanel(idea: Idea, face: string): string {
  const text = ideaLibrary()?.limits.text;
  const segment = (state: Idea["state"], label: string) =>
    `<button type="button" data-action="idea-state" data-value="${state}" aria-pressed="${idea.state === state}">${label}</button>`;
  return `<aside class="asset-panel idea-panel" data-idea="${esc(idea.id)}" data-keep-scroll="idea" aria-label="Idea ${esc(idea.title)}" tabindex="-1">
    <header><h2>${KIND_NAMES[idea.kind]}</h2><code class="idea-short">${esc(idea.short)}</code><button type="button" class="btn ghost" data-action="idea-close"><svg class="ic" aria-hidden="true"><use href="#${ICONS.close}"/></svg> Close</button></header>
    ${copyForTheChat()}
    ${idea.kind === "text" ? "" : face}
    ${assetsFromIdea(idea)}
    <label class="idea-field"><span>Title</span><input id="idea-title" data-idea-field="title" autocomplete="off" maxlength="${text?.title}" value="${textIn(idea, "title")}"></label>${refusal(idea, "title")}
    <label class="idea-field"><span>${idea.kind === "text" ? "The idea" : "What to take from it"}</span><textarea id="idea-note" data-idea-field="note" rows="3" maxlength="${text?.note}">${textIn(idea, "note")}</textarea></label>${refusal(idea, "note")}
    ${takes(idea)}${groupField(idea)}
    <label class="idea-field"><span>Source</span><input id="idea-source" data-idea-field="source" autocomplete="off" maxlength="${text?.source}" placeholder="A link, a person, a file name" value="${textIn(idea, "source")}"></label>${refusal(idea, "source")}
    <div class="idea-field"><div class="segmented" role="group" aria-label="State">${segment("draft", "Draft")}${segment("ready", "Ready")}</div><span>${idea.state === "draft" ? "New asset and the direction leave a draft out. Mark it ready to let it set the direction and feed new assets." : "The direction and new assets may draw from it."}</span>${refusal(idea, "state")}</div>
    ${leading(idea)}
    <div class="idea-field"><button type="button" class="btn" data-action="new-asset"${idea.state === "ready" ? "" : " disabled"}>New asset from this…</button>${idea.state === "ready" ? "" : "<span>Mark it ready to create an asset from it</span>"}</div>
    <div class="idea-field"><button type="button" class="btn ghost" data-action="idea-remove">Remove</button>${refusal(idea, "remove")}</div>
    ${facts(idea)}</aside>`;
}
