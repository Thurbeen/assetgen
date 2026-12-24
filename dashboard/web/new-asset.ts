import { nameFrom, shortNameFrom } from "./names.ts";
import { choose } from "./fleet-control.ts";
import { directionInForce, loadDirection } from "./idea-direction.ts";
import { blockedBy, type Idea, ideaLibrary, ideaOf, ideas, loadIdeas, write } from "./idea-library.ts";
import { esc } from "./labels.ts";

type Drawn = { entries: string[]; subject?: string };
type Asked = Drawn & { id: string; kind: string; prompt: string };
type Start = Partial<Asked> & { leftOut?: number };
type Created = { asset: string; batch: string; direction: number | null };
type Origin = { direction: number | null; subject: string | null; entries: { id: string; title?: string }[] };

const USUAL_KIND = "prop";
const HEADING = "new-asset-heading";
const LOST_ANSWER = "The dashboard gave no answer. The asset may exist already: look on Assets before you try again.";

let base = "";
let notify: (message: string, tone?: string) => void = () => {};
let openAsset: (asset: string) => void = () => {};
let render: () => void = () => {};
let inspected: () => string | null = () => null;
let opening = false;
let creating = "";
let origin: { asset: string; found: Origin | null } | undefined;

const slugOf = ({ title }: Idea) => shortNameFrom(title, ideaLibrary()?.limits.text.assetName ?? 0);

export const startFrom = (idea: Idea): Start => ({ id: slugOf(idea), prompt: idea.note, entries: [idea.id] });

const isPicture = ({ kind }: Idea) => kind !== "text";

function tooMany(entries: string[]): string {
  const most = ideaLibrary()?.limits.style_images ?? 0;
  const over = picturesIn(entries).length - most;
  return over > 0 ? `An image is drawn from at most ${most} pictures: untick ${over}.` : "";
}

export const cannotCreate = () =>
  blockedBy()
    ? esc(blockedBy())
    : ideaLibrary()?.cannot_create
      ? `This project's store cannot take new assets yet. <a href="${base}/settings/projects">See Projects and storage</a>`
      : "";
const countOf = (entries: string[]) =>
  `${picturesIn(entries).length} of ${ideaLibrary()?.limits.style_images} pictures`;

function option(idea: Idea, ticked: boolean): string {
  const { id, title, url = "", still_urls: [still = url] = [] } = idea;
  const face = isPicture(idea)
    ? `<img loading="lazy" decoding="async" src="${esc(still)}" alt="">`
    : `<span class="idea-words" aria-hidden="true">${esc(idea.note)}</span>`;
  return `<label><input type="checkbox" name="entries" value="${esc(id)}"${isPicture(idea) ? " data-picture" : ""}${ticked ? " checked" : ""}>${face}<span>${esc(title)}</span></label>`;
}

const picturesIn = (entries: string[]) =>
  entries.flatMap((id) => {
    const idea = ideaOf(id);
    return idea?.picture ? [idea] : [];
  });

const subjectOptions = (entries: string[], subject = ""): string =>
  [{ id: "", title: "None: every picture is style" }, ...picturesIn(entries)]
    .map(({ id, title }) => `<option value="${esc(id)}"${id === subject ? " selected" : ""}>${esc(title)}</option>`)
    .join("");

const subjectField = ({ entries, subject }: Drawn) =>
  `<label class="new-asset-subject"${picturesIn(entries).length ? "" : " hidden"}>Subject <select name="subject">${subjectOptions(entries, subject)}</select><span class="muted">The asset keeps the form and colours of its subject. The other pictures and the direction give the detail and finish.</span></label>`;

function ideasField({ entries, subject }: Drawn): string {
  const ready = ideas().filter(({ state }) => state === "ready");
  return `<fieldset><legend>Ready ideas to draw from${ready.length ? ` <span class="new-asset-count muted" role="status">${countOf(entries)}</span>` : ""}</legend>${
    ready.length
      ? `<div class="new-asset-ideas">${ready.map((idea) => option(idea, entries.includes(idea.id))).join("")}</div>`
      : `<p class="muted">No idea is ready. The asset is drawn from its description and the style text alone.</p>`
  }</fieldset>${subjectField({ entries, ...(subject ? { subject } : {}) })}`;
}

const reasonField = (html: string) => `<p class="new-asset-why" role="alert">${html}</p>`;

function form(asked: Asked, why: string, leftOut: number): string {
  const direction = directionInForce();
  const most = ideaLibrary()?.limits.text.note;
  return `<h3 id="${HEADING}">New asset</h3>
    <div class="new-asset-two"><label>Name <input name="id" required maxlength="${ideaLibrary()?.limits.text.assetName}" autocomplete="off" spellcheck="false" placeholder="rope-coil" value="${esc(asked.id)}"></label>
    <label>Kind <select name="kind">${(ideaLibrary()?.kinds ?? []).map((kind) => `<option${kind === asked.kind ? " selected" : ""}>${esc(kind)}</option>`).join("")}</select></label></div>
    <label>What it is <textarea name="prompt" rows="3" required maxlength="${most}" placeholder="A coil of thick rope on a wooden post">${esc(asked.prompt)}</textarea></label>
    ${ideasField(asked)}
    ${leftOut ? `<p class="muted">${leftOut} ${leftOut === 1 ? "draft is" : "drafts are"} left out: a draft is never used.</p>` : ""}
    <p class="muted">Direction: ${direction ? `v${direction.version}, confirmed` : "none confirmed: the project's own style text is used"}.</p>
    ${reasonField(why)}`;
}

export async function pickIdeas(name: string, drawn: Drawn): Promise<Drawn | undefined> {
  const why = tooMany(drawn.entries);
  const answered = await choose(
    `<h3 id="${HEADING}">Ideas ${esc(name)} comes from</h3>${ideasField(drawn)}${reasonField(why)}`,
    "Use these",
    { className: "new-asset", labelledBy: HEADING, confirmDisabled: why !== "" },
  );
  if (!answered) return undefined;
  const { entries, subject } = read(new FormData(answered));
  return { entries, ...(subject ? { subject } : {}) };
}

function read(data: FormData): Asked {
  const entries = data.getAll("entries").map(String);
  const subject = String(data.get("subject") ?? "");
  return {
    id: nameFrom(String(data.get("id") ?? "")),
    kind: String(data.get("kind") ?? ""),
    prompt: String(data.get("prompt") ?? "").trim(),
    entries,
    ...(entries.includes(subject) ? { subject } : {}),
  };
}

function followTicks({ target }: Event) {
  if (!(target instanceof HTMLInputElement) || target.name !== "entries") return;
  const dialog = target.closest("dialog.new-asset");
  const fields = dialog?.querySelector("form");
  if (!dialog || !fields) return;
  const { entries, subject } = read(new FormData(fields));
  const isCreating = fields.elements.namedItem("id") !== null;
  const why = (isCreating && cannotCreate()) || tooMany(entries);
  const [count, reason, create] = [".new-asset-count", ".new-asset-why", 'button[value="ok"]'].map((part) =>
    dialog.querySelector(part),
  );
  if (count) count.textContent = countOf(entries);
  const subjects = fields.elements.namedItem("subject");
  if (subjects instanceof HTMLSelectElement) {
    subjects.innerHTML = subjectOptions(entries, subject);
    subjects.closest("label")?.toggleAttribute("hidden", !picturesIn(entries).length);
  }
  if (reason) {
    reason.innerHTML = why;
    if (why) reason.scrollIntoView({ block: "nearest" });
  }
  if (create instanceof HTMLButtonElement) create.disabled = why !== "";
}

const problemWith = ({ id, prompt }: Asked) =>
  !id ? "Give the asset a name with letters or digits." : !prompt ? "Say what the asset is." : "";

export async function openNewAsset(start: () => Start) {
  if (creating) notify(creating);
  if (opening) return;
  opening = true;
  try {
    await askAndCreate(start);
  } finally {
    opening = false;
    creating = "";
  }
}

function focusTheOpener() {
  if (document.activeElement !== document.body) return;
  const button = '[data-action="new-asset"]';
  (
    document.querySelector<HTMLElement>(`.idea-panel ${button}`) ?? document.querySelector<HTMLElement>(button)
  )?.focus();
}

async function askAndCreate(start: () => Start) {
  const loaded = await Promise.all([loadIdeas(), loadDirection()]).then(
    (changed) => {
      if (changed.some(Boolean)) render();
      return true;
    },
    () => false,
  );
  if (!loaded || !ideaLibrary()) return notify(blockedBy() || "The ideas could not be read. Try again.", "error");
  const { leftOut = 0, ...given } = start();
  const kinds = ideaLibrary()?.kinds ?? [];
  let asked: Asked = {
    id: "",
    kind: kinds.includes(USUAL_KIND) ? USUAL_KIND : (kinds[0] ?? ""),
    prompt: "",
    entries: ideaLibrary()?.leading ?? [],
    ...given,
  };
  for (let why = ""; ; ) {
    const off = cannotCreate() || tooMany(asked.entries);
    const answered = await choose(form(asked, off || esc(why), leftOut), "Create and draw previews", {
      className: "new-asset",
      labelledBy: HEADING,
      confirmDisabled: off !== "",
    });
    if (!answered) return focusTheOpener();
    asked = read(new FormData(answered));
    why = problemWith(asked);
    if (why) continue;
    creating = `Creating ${asked.id}…`;
    notify(creating);
    const askedOn = location.href;
    const { body, status, why: refused } = await write<Created>("/api/assets/create", asked);
    if (body) {
      notify(`${body.asset} created. Its previews are queued.`);
      if (location.href === askedOn) openAsset(body.asset);
      return;
    }
    creating = "";
    why = status === 0 ? LOST_ANSWER : refused;
  }
}

export async function loadOrigin(asset: string) {
  const res = await fetch(`${base}/api/asset/origin?id=${encodeURIComponent(asset)}`);
  if (!res.ok) return;
  const answer = { asset, found: ((await res.json()) as { origin: Origin | null }).origin };
  if (inspected() !== asset || JSON.stringify(answer) === JSON.stringify(origin)) return;
  origin = answer;
  render();
}

export function cameFrom(asset: string): string {
  const found = origin?.asset === asset ? origin.found : null;
  if (!found) return "";
  const { direction, subject, entries } = found;
  const links = entries.map(({ id, title }) =>
    title === undefined
      ? `<li class="muted">An idea removed since</li>`
      : `<li><a class="btn ghost" data-nav href="${base}/ideas?idea=${encodeURIComponent(id)}">${esc(title)}</a>${id === subject ? `<span class="muted">subject: its form and colours</span>` : ""}</li>`,
  );
  return `<section class="came-from" aria-label="Came from"><h2>Came from</h2>${links.length ? `<ul>${links.join("")}</ul>` : `<p class="muted">No idea: its description alone.</p>`}<p class="muted">Drawn with ${direction === null ? "the project's own style text: no direction was confirmed" : `direction v${direction}`}.${links.length ? " The pictures were copied into the asset, so a later change on the board does not alter it." : ""}</p></section>`;
}

export function initNewAsset(options: {
  base: string;
  toast: (message: string, tone?: string) => void;
  render: () => void;
  openAsset: (asset: string) => void;
  inspected: () => string | null;
}) {
  ({ base, toast: notify, render, openAsset, inspected } = options);
  document.addEventListener("change", followTicks);
}
