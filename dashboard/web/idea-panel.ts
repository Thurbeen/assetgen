import { choose } from "./ask.ts";
import {
  type Answer,
  editIdea,
  type Idea,
  type IdeaEdit,
  ideaLibrary,
  ideaOf,
  ideas,
  NOTHING_TO_TAKE,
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

const KIND_NAMES: Record<Idea["kind"], string> = {
  image: "Image",
  gif: "GIF",
  asset: "Asset of this project",
  text: "Written idea",
};
const KILOBYTE = 1024;
const SHOWN_HASH = 12;
const MORE = "idea-more";
const A_LINK = /^https?:\/\//i;

const refusals = new Map<string, string>();
let moreOpenFor = "";
let close: () => void = () => {};
let openIdea: () => string | null = () => null;
let notify: (message: string, tone?: string) => void = () => {};

const confirmRemoval = async (what: string) =>
  Boolean(
    await choose(
      `<h3>Remove ${esc(what)}?</h3><p>The library's copy is deleted. An asset already drawn keeps its own copies.</p>`,
      "Remove",
    ),
  );

function refuse(id: string, field: string, why: string) {
  refusals.set(`${id} ${field}`, why);
  if (openIdea() !== id) notify(why, "error");
}

async function save(id: string, field: string, edit: IdeaEdit) {
  const { body, why } = await editIdea(id, edit);
  if (body) refusals.clear();
  else refuse(id, field, why);
  redraw();
}

export function initIdeaPanel(options: {
  base: string;
  close: () => void;
  openIdea: () => string | null;
  toast: Notify;
}) {
  initPanelAssets(options);
  ({ close, openIdea, toast: notify } = options);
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
  else if (action === "idea-remove") void remove(idea);
  else if (action === "idea-more") {
    moreOpenFor = moreOpenFor === idea.id ? "" : idea.id;
    redraw();
  } else return false;
  return true;
}

function refusal({ id }: Idea, field: string): string {
  const why = refusals.get(`${id} ${field}`);
  return why ? `<p class="idea-refusal" role="alert">${esc(why)}</p>` : "";
}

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

const sourceText = (source: string) =>
  A_LINK.test(source)
    ? `<a href="${esc(source)}" target="_blank" rel="noreferrer noopener">${esc(source)}</a>`
    : esc(source);

function told({ kind, note, takes, group, source }: Idea): string {
  const said: [string, string][] = [
    [kind === "text" ? "The idea" : "What to take from it", esc(note)],
    ["Take", kind === "text" ? "" : esc(takes.join(" · ") || NOTHING_TO_TAKE)],
    ["Group", esc(group || "Not grouped")],
    ["Source", sourceText(source)],
  ];
  return `<dl class="idea-told">${said
    .filter(([, value]) => value)
    .map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`)
    .join("")}</dl>`;
}

function leading(idea: Idea): string {
  if (idea.kind === "text") return "";
  const most = ideaLibrary()?.limits.pinned;
  const now = ideas().filter(({ pinned }) => pinned).length;
  const ready = idea.state === "ready";
  return `<div class="idea-field"><button type="button" class="btn" data-action="idea-lead" aria-pressed="${idea.pinned}"${ready ? "" : " disabled"}>${idea.pinned ? "★ Leads the direction" : "☆ Lead the direction"}</button><span>${ready ? `${now} of ${most} lead the direction` : "A ready picture can lead the direction"}</span>${refusal(idea, "pinned")}</div>`;
}

function more(idea: Idea): string {
  const open = moreOpenFor === idea.id;
  const segment = (state: Idea["state"], label: string) =>
    `<button type="button" data-action="idea-state" data-value="${state}" aria-pressed="${idea.state === state}">${label}</button>`;
  const decisions = `<div class="idea-field"><div class="segmented" role="group" aria-label="State">${segment("draft", "Draft")}${segment("ready", "Ready")}</div><span>${idea.state === "draft" ? "New asset and the direction leave a draft out. Mark it ready to let it set the direction and feed new assets." : "The direction and new assets may draw from it."}</span>${refusal(idea, "state")}</div>
    ${leading(idea)}
    <div class="idea-field"><button type="button" class="btn ghost" data-action="idea-remove">Remove</button>${refusal(idea, "remove")}</div>`;
  return `<button type="button" class="btn idea-more" data-action="idea-more" aria-expanded="${open}" aria-controls="${MORE}">More</button><div id="${MORE}" class="idea-decisions"${open ? "" : " hidden"}>${open ? decisions : ""}</div>`;
}

const standing = ({ kind, state, pinned }: Idea) =>
  [KIND_NAMES[kind], state === "ready" ? "Ready" : "Draft", pinned ? "Leads the direction" : ""]
    .filter(Boolean)
    .join(" · ");

export function ideaPanel(idea: Idea | undefined, faceOf: (idea: Idea) => string): string {
  if (moreOpenFor !== idea?.id) moreOpenFor = "";
  if (!idea) return "";
  return `<aside class="asset-panel idea-panel" data-idea="${esc(idea.id)}" data-keep-scroll="idea" aria-label="Idea ${esc(idea.title)}" tabindex="-1">
    <header><h2>${esc(idea.title)}</h2><code class="idea-short">${esc(idea.short)}</code><button type="button" class="btn ghost" data-action="idea-close"><svg class="ic" aria-hidden="true"><use href="#${ICONS.close}"/></svg> Close</button></header>
    <p class="idea-standing muted">${standing(idea)}</p>
    ${copyForTheChat()}
    ${idea.kind === "text" ? "" : faceOf(idea)}
    ${assetsFromIdea(idea)}
    ${told(idea)}
    ${more(idea)}
    ${facts(idea)}</aside>`;
}
