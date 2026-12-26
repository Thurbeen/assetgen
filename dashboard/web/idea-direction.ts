import { emptyState } from "./empty-state.ts";
import { choose } from "./ask.ts";
import {
  type Answer,
  blockedBy,
  changesSoFar,
  type Idea,
  ideaLibrary,
  ideaOf,
  ideas,
  redraw,
  write,
} from "./idea-library.ts";
import { ICONS } from "./icons.ts";
import { esc } from "./labels.ts";
import { readShared } from "./requests.ts";

type Rules = { style: string; palette: { name: string; hex: string }[]; do: string[]; dont: string[] };
type Version = {
  version: number;
  state: "proposed" | "confirmed" | "dismissed" | "replaced";
  rules: Rules;
  references: { id: string; sha256: string }[];
  proposed_by: string;
  proposed_at: string;
  decided_by?: string;
  decided_at?: string;
};
type Directions = {
  in_force: Version | null;
  waiting: Version | null;
  pins_changed: boolean;
  versions: Version[];
  project_style: string;
};
type Fields = { style: string; palette: Rules["palette"]; do: string; dont: string };
type Edited = Fields & { from: number; start: Rules };
type Part = "references" | "style" | "palette" | "do" | "dont";

const NEW_COLOUR = { name: "new colour", hex: "#808080" };
const NOTHING_READY = "A direction is drawn from ready ideas. Mark at least one idea ready on the board first.";
const PINS_CHANGED: Record<"proposed" | "confirmed", string> = {
  proposed: "The ideas that lead changed since this was proposed. Draft it again to use them.",
  confirmed: "The ideas that lead changed since this was confirmed. Draft a new direction to use them.",
};

const LEADS_MOVED =
  "The ideas that lead changed while you confirmed. Your text is kept as a proposal: look at it again, then confirm it.";

let base = "";
let found: Directions | undefined;
let unreadable = "";
let edited: Edited | undefined;
let refused = "";
let working = false;
let notify: (message: string, tone?: string) => void = () => {};

export const isDirectionKnown = () => found !== undefined;
export const directionInForce = () => found?.in_force ?? undefined;
export const directionTabMark = () =>
  found?.waiting
    ? `<span class="tab-mark is-waiting">waits for you</span>`
    : `<span class="tab-mark">${found?.in_force ? `v${found.in_force.version}` : "none"}</span>`;

export async function loadDirection(): Promise<boolean> {
  const asked = changesSoFar();
  const res = await readShared(`${base}/api/direction`);
  const answer = (await res.json().catch(() => ({}))) as Directions & { error?: string };
  if (asked !== changesSoFar()) return false;
  const reason = res.ok ? "" : (answer.error ?? `the dashboard answered ${res.status}`);
  if (reason === unreadable && (reason || JSON.stringify(answer) === JSON.stringify(found))) return false;
  unreadable = reason;
  if (!reason) found = answer;
  return true;
}

const linesOf = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

const rulesOf = ({ style, palette, do: wanted, dont }: Fields): Rules => ({
  style: style.trim(),
  palette: palette.map(({ name, hex }) => ({ name: name.trim(), hex })),
  do: linesOf(wanted),
  dont: linesOf(dont),
});

function startEditing({ version, rules }: Version) {
  refused = "";
  const fields = {
    style: rules.style,
    palette: rules.palette.map((colour) => ({ ...colour })),
    do: rules.do.join("\n"),
    dont: rules.dont.join("\n"),
  };
  edited = { ...fields, from: version, start: rulesOf(fields) };
}

function problemWith(rules: Rules): string {
  const most = ideaLibrary()?.limits.text;
  if (!rules.style) return "Write the style in a sentence first.";
  if (rules.palette.some(({ name }) => !name)) return "Give every colour a name: the image model reads it.";
  for (const [label, list] of [
    ["Do", rules.do],
    ["Do not", rules.dont],
  ] as const) {
    if (most && list.length > most.rules) return `${label} holds at most ${most.rules} rules, one per line.`;
    if (most && list.some((rule) => rule.length > most.rule))
      return `A rule in ${label} is longer than ${most.rule} characters: shorten it.`;
  }
  return "";
}

const focusOn = (selector: string) => document.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });

async function change(work: () => Promise<Answer<unknown>>, focusAfter = ".direction-card") {
  if (working) return;
  working = true;
  refused = "";
  redraw();
  const { body, why } = await work().catch((error: Error) => ({ body: undefined, why: error.message }));
  await loadDirection().catch(() => undefined);
  working = false;
  if (!body) refused = why;
  redraw();
  if (body) focusOn(focusAfter);
  else if (document.activeElement === document.body) focusOn(".direction-card, .empty-state .btn");
}

const propose = (rules: Rules) => write<Version>("/api/direction/propose", rules);
const decide = (version: number, decision: "confirmed" | "dismissed") =>
  write<Version>("/api/direction/decide", { version, decision });

async function proposeAndEdit(rules: Rules) {
  const answer = await propose(rules);
  if (answer.body) startEditing(answer.body);
  return answer;
}

async function draft(): Promise<Answer<unknown>> {
  const res = await readShared(`${base}/api/direction/draft`);
  const rules = (await res.json().catch(() => ({}))) as Rules & { error?: string };
  if (!res.ok) return { status: res.status, why: rules.error ?? `The dashboard answered ${res.status}.` };
  return propose(rules);
}

function changedRules(): Rules | undefined {
  const rules = edited && rulesOf(edited);
  const proposed = found?.waiting;
  const same =
    proposed?.version === edited?.from &&
    !found?.pins_changed &&
    JSON.stringify(rules) === JSON.stringify(proposed?.rules);
  return same ? undefined : rules;
}

const hasTyped = () => edited !== undefined && JSON.stringify(rulesOf(edited)) !== JSON.stringify(edited.start);

async function confirm(version: number) {
  const rules = changedRules();
  const shown = JSON.stringify(pinned());
  refused = rules ? problemWith(rules) : "";
  if (refused) return redraw();
  const agreed = await choose(
    `<h3>${rules ? "Confirm my changes?" : `Confirm direction v${version}?`}</h3><p>New images follow it from now on. Images already drawn keep the version they used, and you can go back to an earlier version from History.</p>`,
    "Confirm",
  );
  if (!agreed) return;
  await change(async () => {
    if (!rules) {
      const decided = await decide(version, "confirmed");
      if (decided.body) edited = undefined;
      return decided;
    }
    const proposed = await propose(rules);
    if (!proposed.body) return proposed;
    edited = undefined;
    if (JSON.stringify(proposed.body.references) !== shown) return { status: proposed.status, why: LEADS_MOVED };
    return decide(proposed.body.version, "confirmed");
  });
  if (!refused) notify(`Direction v${found?.in_force?.version} is in force for new images.`);
}

async function stopEditing() {
  if (
    hasTyped() &&
    !(await choose(
      "<h3>Drop your changes?</h3><p>What you typed is not saved. The proposal stays as it was.</p>",
      "Drop them",
    ))
  )
    return;
  edited = undefined;
  refused = "";
  redraw();
  focusOn(".direction-card");
}

export function initIdeaDirection(options: { base: string; toast: (message: string, tone?: string) => void }) {
  ({ base, toast: notify } = options);
  addEventListener("beforeunload", (event) => {
    if (hasTyped()) event.preventDefault();
  });
  document.addEventListener("input", ({ target }) => {
    if (!edited || !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
    const { directionField: field, colour } = target.dataset;
    if (field === "style" || field === "do" || field === "dont") edited[field] = target.value;
    const chosen = edited.palette[Number(colour)];
    if (chosen && (field === "name" || field === "hex")) chosen[field] = target.value;
  });
}

export function handleDirectionAction(action: string | undefined, target: HTMLElement): boolean {
  const value = Number(target.closest<HTMLElement>("[data-value]")?.dataset.value);
  const { waiting, in_force: current, versions = [] } = found ?? {};
  const actions: Record<string, () => void> = {
    "direction-draft": () => void change(draft),
    "direction-change": () => current && void change(() => proposeAndEdit(current.rules)),
    "direction-edit": () => {
      if (!waiting) return;
      startEditing(waiting);
      redraw();
      focusOn("#direction-style");
    },
    "direction-edit-stop": () => void stopEditing(),
    "direction-colour-add": () => {
      edited?.palette.push({ ...NEW_COLOUR });
      redraw();
      focusOn(`#direction-colour-${(edited?.palette.length ?? 1) - 1}`);
    },
    "direction-colour-remove": () => {
      edited?.palette.splice(value, 1);
      redraw();
      focusOn('[data-action="direction-colour-add"]');
    },
    "direction-confirm": () => void confirm(value),
    "direction-dismiss": () => void change(() => decide(value, "dismissed"), ".direction-now"),
    "direction-again": () => {
      const earlier = versions.find(({ version }) => version === value);
      if (earlier) void change(() => propose(earlier.rules));
    },
  };
  const act = action === undefined ? undefined : actions[action];
  act?.();
  return act !== undefined;
}

const personOr = (by: string | undefined) => (by === "owner" ? "you" : (by ?? "someone"));
const dayOf = (at: string | undefined) =>
  at ? new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
const button = (action: string, label: string, tone = "", off = working || blockedBy() !== "", value?: number) =>
  `<button type="button" class="btn${tone ? ` ${tone}` : ""}" data-action="direction-${action}"${value === undefined ? "" : ` data-value="${value}"`}${off ? " disabled" : ""}>${label}</button>`;

const isReady = () => ideas().some(({ state }) => state === "ready");

function mainAction(): string {
  const why = blockedBy() || (needsDraft() && !isReady() ? NOTHING_READY : "");
  const [action, label] = edited
    ? ["confirm", "Confirm my changes"]
    : needsDraft()
      ? ["draft", "Draft a new direction"]
      : found?.waiting
        ? ["confirm", `Confirm direction v${found.waiting.version}`]
        : ["change", "Change the direction"];
  return `${button(action, label, why ? "approve main-action" : "approve", working || why !== "", found?.waiting?.version)}${why ? `<p class="action-reason muted">${esc(why)}</p>` : ""}`;
}

const needsDraft = () => !edited && found?.pins_changed === true && (isReady() || found.waiting !== null);

function leads(references: Version["references"], page: string): string {
  if (!references.length)
    return `<p class="muted">None. Open a ready picture on the board and choose Lead the direction.</p>`;
  return `<ul class="direction-leads">${references
    .map(({ id }) => {
      const idea = ideaOf(id);
      if (!idea) return `<li class="muted">Removed from the board</li>`;
      const { title, url = "", still_urls: [still = url] = [] }: Idea = idea;
      return `<li><a data-nav href="${page}?idea=${encodeURIComponent(id)}"><img loading="lazy" decoding="async" src="${esc(still)}" alt=""><span>${esc(title)}</span></a></li>`;
    })
    .join("")}</ul>`;
}

const list = (rules: string[]) =>
  rules.length
    ? `<ul class="direction-rules">${rules.map((rule) => `<li>${esc(rule)}</li>`).join("")}</ul>`
    : `<p class="muted">None yet.</p>`;

const swatches = (palette: Rules["palette"]) =>
  palette.length
    ? `<ul class="direction-palette">${palette
        .map(
          ({ name, hex }) =>
            `<li><i style="background:${esc(hex)}"></i><span>${esc(name)}<br><span class="mono muted">${esc(hex)}</span></span></li>`,
        )
        .join("")}</ul>`
    : `<p class="muted">No colour yet: colours are taken from the pictures that lead.</p>`;

function fields({ style, palette, do: wanted, dont }: Edited): Record<Exclude<Part, "references">, string> {
  const most = ideaLibrary()?.limits.text;
  const text = (field: "style" | "do" | "dont", value: string, label: string, length?: number) =>
    `<textarea id="direction-${field}" data-direction-field="${field}" rows="4" aria-label="${label}"${length ? ` maxlength="${length}"` : ""}>${esc(value)}</textarea>`;
  const colours = palette
    .map(
      ({ name, hex }, at) =>
        `<li><input type="color" id="direction-hex-${at}" data-direction-field="hex" data-colour="${at}" value="${esc(hex)}" aria-label="Colour ${at + 1}"><input id="direction-colour-${at}" data-direction-field="name" data-colour="${at}" maxlength="${most?.colourName}" autocomplete="off" value="${esc(name)}" aria-label="Name of colour ${at + 1}"><button type="button" class="btn ghost icon" data-action="direction-colour-remove" data-value="${at}" aria-label="Remove ${esc(name)}"><svg class="ic sm" aria-hidden="true"><use href="#${ICONS.close}"/></svg></button></li>`,
    )
    .join("");
  return {
    style: text("style", style, "Style", most?.style),
    palette: `<ul class="direction-palette is-edited">${colours}</ul>${button("colour-add", "Add a colour", "ghost", palette.length >= (most?.colours ?? 0))}`,
    do: text("do", wanted, "Do, one rule per line"),
    dont: text("dont", dont, "Do not, one rule per line"),
  };
}

const pinned = (): Version["references"] =>
  ideas().flatMap(({ id, pinned: leading, picture }) => (leading && picture ? [{ id, sha256: picture.sha256 }] : []));

function changedMeanwhile({ from }: Edited): string {
  const latest = found?.versions.at(-1);
  if (!latest || (latest.version === from && latest.state === "proposed")) return "";
  const by = personOr(latest.state === "proposed" ? latest.proposed_by : latest.decided_by);
  return `v${latest.version} was ${latest.state} by ${by} while you were editing. Confirming puts your text in force instead.`;
}

function card(shown: Version, page: string): string {
  const { rules } = shown;
  const references = edited ? pinned() : shown.references;
  const before = found?.in_force;
  const differs = (part: Part) =>
    before &&
    !edited &&
    shown.version !== before.version &&
    (part === "references"
      ? JSON.stringify(references) !== JSON.stringify(before.references)
      : JSON.stringify(rules[part]) !== JSON.stringify(before.rules[part]));
  const shownAs = edited
    ? fields(edited)
    : {
        style: `<p>${esc(rules.style)}</p>`,
        palette: swatches(rules.palette),
        do: list(rules.do),
        dont: list(rules.dont),
      };
  const part = (name: Part, label: string, content: string) =>
    `<section class="direction-part" data-part="${name}"><h3>${label}${differs(name) ? ` <span class="is-changed">changed from v${before?.version}</span>` : ""}</h3>${content}</section>`;
  const proposed = shown.state === "proposed";
  const notice = edited
    ? changedMeanwhile(edited)
    : needsDraft()
      ? PINS_CHANGED[proposed ? "proposed" : "confirmed"]
      : "";
  const chip = proposed ? ["waiting-for-you", "Waits for you"] : ["done", "In force"];
  const acts = edited
    ? button("edit-stop", "Stop editing", "ghost", working)
    : proposed
      ? `${needsDraft() ? "" : button("edit", "Edit before confirming")}${button("dismiss", "Dismiss", "ghost", working || blockedBy() !== "", shown.version)}`
      : "";
  return `<section class="direction-card" tabindex="-1" aria-label="Direction v${shown.version}"><header><h2>${edited ? "Your changes" : `Direction v${shown.version}`}</h2>${edited ? "" : `<span class="badge state-chip s-${chip[0]}">${chip[1]}</span><span class="muted">${proposed ? `proposed by ${esc(personOr(shown.proposed_by))} · ${dayOf(shown.proposed_at)}` : `confirmed by ${esc(personOr(shown.decided_by))} · ${dayOf(shown.decided_at)}`}</span>`}</header>
    ${notice ? `<p class="direction-notice" role="status">${esc(notice)}</p>` : ""}${refusal()}
    ${part("references", "Leading ideas", leads(references, page))}${part("style", "Style", shownAs.style)}${part("palette", "Palette", shownAs.palette)}
    <div class="direction-two">${part("do", "Do", shownAs.do)}${part("dont", "Do not", shownAs.dont)}</div>
    ${acts ? `<div class="direction-acts">${acts}</div>` : ""}</section>`;
}

const refusal = () => (refused ? `<p class="idea-refusal" role="alert">${esc(refused)}</p>` : "");

function now(): string {
  const current = found?.in_force;
  const ready = ideas().filter(({ state }) => state === "ready");
  return `<section class="direction-side direction-now" tabindex="-1" aria-label="In force now"><h3>In force now</h3>${
    current
      ? `<p><b>v${current.version}</b>, confirmed by ${esc(personOr(current.decided_by))} on ${dayOf(current.decided_at)}.</p><p class="muted">${esc(current.rules.style)}</p>`
      : `<p>The project's own style text.</p><p class="muted">${esc(found?.project_style)}</p>`
  }<dl><dt>Can feed it</dt><dd>${ready.length} ready, ${ready.filter(({ pinned: leading }) => leading).length} leading</dd><dt>Not used</dt><dd>${ideas().length - ready.length} drafts</dd><dt>Applies to</dt><dd>new images only: an image already drawn keeps the version it used</dd></dl></section>`;
}

function history(): string {
  const { versions = [], in_force: current, waiting } = found ?? {};
  if (!versions.length) return "";
  const stateOf = ({ version, state }: Version) =>
    version === current?.version
      ? "in force"
      : state === "confirmed"
        ? "was in force"
        : state === "proposed"
          ? "waits for you"
          : state;
  const row = (entry: Version) =>
    `<li><b>v${entry.version}</b><span>${stateOf(entry)}</span><span class="muted">${esc(personOr(entry.proposed_by))} · ${dayOf(entry.proposed_at)}</span>${
      entry.version === current?.version || entry.version === waiting?.version
        ? ""
        : `<button type="button" class="btn ghost" data-action="direction-again" data-value="${entry.version}"${working || edited || blockedBy() ? " disabled" : ""}>Propose again</button>`
    }</li>`;
  return `<section class="direction-side direction-history"><h3>History</h3><ul>${versions.toReversed().map(row).join("")}</ul></section>`;
}

export function directionTab(page: string, loading: string): { tools: string; body: string } {
  if (unreadable)
    return {
      tools: "",
      body: `<p class="idea-refusal" role="alert">${esc(`The direction could not be read: ${unreadable}`)}</p>`,
    };
  if (!found) return { tools: "", body: loading };
  const shown = found.waiting ?? found.in_force ?? (edited && found.versions.at(-1));
  if (shown)
    return {
      tools: mainAction(),
      body: `<div class="direction">${card(shown, page)}<div class="direction-aside">${now()}${history()}</div></div>`,
    };
  const why = blockedBy() || (isReady() ? "" : NOTHING_READY);
  return {
    tools: "",
    body: `${emptyState(
      "ideas",
      "No direction yet",
      "Draft one from the ready ideas: the pictures that lead, a style sentence, a palette, what to do and what not to. You confirm it before it is used. Until then new images follow the project's own style text.",
      { label: "Draft a direction", action: "direction-draft", off: working || why !== "" },
      `${why ? `<p class="action-reason muted">${esc(why)}</p>` : ""}${refusal()}${isReady() ? "" : `<a class="btn ghost" data-nav href="${page}">Go to the board</a>`}`,
    )}${history()}`,
  };
}

export function directionInSettings(page: string): string {
  if (!found || unreadable)
    return `<div class="answer"><span class="dim">Direction</span><span>${unreadable ? esc(`It could not be read: ${unreadable}`) : "Loading…"}</span></div>`;
  const current = found.in_force;
  const style = current
    ? `<b>v${current.version}</b> ${esc(current.rules.style)}`
    : "None confirmed: the project's own style text is used.";
  return `<div class="answer"><span class="dim">Direction</span><div><p>${style}</p><a class="btn ghost" data-nav href="${page}?tab=direction">${current ? "Open the direction" : "Set a direction"}</a></div></div>`;
}
