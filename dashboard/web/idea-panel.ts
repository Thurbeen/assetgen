import { choose } from "./fleet-control.ts";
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
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";

const TAKES = ["palette", "shape", "material", "lighting", "motion"];
const KIND_NAMES: Record<Idea["kind"], string> = {
  image: "Image",
  gif: "GIF",
  asset: "Asset of this project",
  text: "Written idea",
};
const KILOBYTE = 1024;
const SHOWN_HASH = 12;

let refused: { id: string; field: string; why: string } | undefined;
let close: () => void = () => {};

export async function askGroup(title: string, ok: string, value = "", hint = ""): Promise<string | undefined> {
  const most = ideaLibrary()?.limits.text.group;
  const form = await choose(
    `<h3>${esc(title)}</h3>${hint ? `<p>${esc(hint)}</p>` : ""}<label>Group name <input name="group" list="idea-groups" autocomplete="off" maxlength="${most}" value="${esc(value)}"${hint ? "" : " required"} autofocus></label><datalist id="idea-groups">${groupNames()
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

async function save(id: string, field: string, edit: IdeaEdit) {
  refused = undefined;
  const saved = editIdea(id, edit);
  redraw();
  const { body, why } = await saved;
  if (!body) refused = { id, field, why };
  redraw();
}

async function moveTo(id: string, select: HTMLSelectElement) {
  if (select.selectedOptions[0]?.dataset.newGroup === undefined) return save(id, "group", { group: select.value });
  const name = await askGroup("New group", "Create");
  if (name) return save(id, "group", { group: name });
  select.value = ideaOf(id)?.group ?? "";
}

export const saveOpenField = () => {
  const field = document.activeElement;
  if (field instanceof HTMLElement && field.closest(".idea-panel")) field.blur();
};

export function initIdeaPanel(options: { close: () => void }) {
  close = options.close;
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
  if (body) return close();
  refused = { id: idea.id, field: "remove", why };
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
  if (action === "idea-state") void save(idea.id, "state", { state: value === "ready" ? "ready" : "draft" });
  else if (action === "idea-lead") void save(idea.id, "pinned", { pinned: !idea.pinned });
  else if (action === "idea-take")
    void save(idea.id, "takes", {
      takes: idea.takes.includes(value) ? idea.takes.filter((take) => take !== value) : [...idea.takes, value],
    });
  else if (action === "idea-remove") void remove(idea);
  else return false;
  return true;
}

const refusal = ({ id }: Idea, field: string) =>
  refused?.id === id && refused.field === field ? `<p class="idea-refusal" role="alert">${esc(refused.why)}</p>` : "";

const size = (bytes: number) =>
  bytes < KILOBYTE * KILOBYTE
    ? `${Math.max(1, Math.round(bytes / KILOBYTE))} KB`
    : `${(bytes / KILOBYTE / KILOBYTE).toFixed(1)} MB`;

function facts({ picture, added_by, used_by }: Idea): string {
  const used = [...(used_by?.directions ?? []).map((v) => `direction ${v}`), ...(used_by?.assets ?? [])];
  const about = picture
    ? [
        picture.type.replace("image/", ""),
        `${picture.width}×${picture.height}`,
        ...(picture.frames > 1 ? [`${picture.frames} frames`] : []),
        size(picture.bytes),
        `sha256 ${picture.sha256.slice(0, SHOWN_HASH)}`,
      ]
    : ["text"];
  return `<p class="mono idea-about">${esc([...about, `added by ${added_by === "owner" ? "you" : added_by}`].join(" · "))}<br>${used.length ? `Used by ${esc(used.join(", "))}` : "Not used yet"}</p>`;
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
    <header><h2>${KIND_NAMES[idea.kind]}</h2><button type="button" class="btn ghost" data-action="idea-close"><svg class="ic" aria-hidden="true"><use href="#${ICONS.close}"/></svg> Close</button></header>
    ${idea.kind === "text" ? "" : face}
    <label class="idea-field"><span>Title</span><input id="idea-title" data-idea-field="title" autocomplete="off" maxlength="${text?.title}" value="${esc(idea.title)}">${refusal(idea, "title")}</label>
    <label class="idea-field"><span>${idea.kind === "text" ? "The idea" : "What to take from it"}</span><textarea id="idea-note" data-idea-field="note" rows="3" maxlength="${text?.note}">${esc(idea.note)}</textarea>${refusal(idea, "note")}</label>
    ${takes(idea)}${groupField(idea)}
    <label class="idea-field"><span>Source</span><input id="idea-source" data-idea-field="source" autocomplete="off" maxlength="${text?.source}" placeholder="A link, a person, a file name" value="${esc(idea.source)}">${refusal(idea, "source")}</label>
    <div class="idea-field"><div class="segmented" role="group" aria-label="State">${segment("draft", "Draft")}${segment("ready", "Ready")}</div><span>${idea.state === "draft" ? "A draft is kept and never used. Mark it ready to let it set the direction and feed new assets." : "The direction and new assets may draw from it."}</span>${refusal(idea, "state")}</div>
    ${leading(idea)}
    <div class="idea-field"><button type="button" class="btn ghost" data-action="idea-remove">Remove</button>${refusal(idea, "remove")}</div>
    ${facts(idea)}</aside>`;
}
