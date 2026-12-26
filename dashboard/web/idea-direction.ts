import { choose } from "./ask.ts";
import { emptyState } from "./empty-state.ts";
import { blockedBy, changesSoFar, type Idea, ideaOf, redraw, write } from "./idea-library.ts";
import {
  copyAboutDirection,
  copyDirectionChange,
  copyForTheChat,
  directionChangeExample,
} from "./idea-panel-assets.ts";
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
type Part = "references" | keyof Rules;

const LEADS_CHANGED: Record<"proposed" | "confirmed", string> = {
  proposed:
    "The ideas that lead changed since this was proposed, so it cannot be confirmed. Ask in the chat for it to be proposed again.",
  confirmed: "The ideas that lead changed since this was confirmed. Ask in the chat for a new direction to use them.",
};

let base = "";
let found: Directions | undefined;
let unreadable = "";
let refused = "";
let working = false;
let notify: (message: string, tone?: string) => void = () => {};

export const directionInForce = () => found?.in_force ?? undefined;
const ideasLeading = ({ references }: Version) => references.map(({ id }) => ({ id, idea: ideaOf(id) }));

export function leadingLine(direction: Version): string {
  const count = ideasLeading(direction).length;
  const who = count === 0 ? "No idea leads" : count === 1 ? "1 idea leads" : `${count} ideas lead`;
  const changed = found?.pins_changed && !found.waiting ? " The ideas that lead changed since." : "";
  return `${who} direction v${direction.version}.${changed}`;
}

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
  const changed = !reason && JSON.stringify(answer) !== JSON.stringify(found);
  if (reason === unreadable && !changed) return false;
  unreadable = reason;
  if (changed) {
    found = answer;
    refused = "";
  }
  return true;
}

async function decide(version: number, decision: "confirmed" | "dismissed"): Promise<boolean> {
  if (working) return false;
  working = true;
  refused = "";
  redraw();
  const { body, why } = await write<Version>("/api/direction/decide", { version, decision });
  await loadDirection().catch(() => undefined);
  working = false;
  refused = why;
  redraw();
  if (body || document.activeElement === document.body)
    document.querySelector<HTMLElement>(".direction-card, .empty-state .btn")?.focus({ preventScroll: true });
  return body !== undefined;
}

async function confirm(version: number) {
  const agreed = await choose(
    `<h3>Confirm direction v${version}?</h3><p>New images follow it from now on. Images already drawn keep the version they used, and every earlier version stays in History.</p>`,
    "Confirm",
  );
  if (agreed && (await decide(version, "confirmed"))) notify(`Direction v${version} is in force for new images.`);
}

export function initIdeaDirection(options: { base: string; toast: (message: string, tone?: string) => void }) {
  ({ base, toast: notify } = options);
}

export function handleDirectionAction(action: string | undefined, target: HTMLElement): boolean {
  const version = Number(target.closest<HTMLElement>("[data-value]")?.dataset.value);
  const actions: Record<string, () => void> = {
    "direction-confirm": () => void confirm(version),
    "direction-dismiss": () => void decide(version, "dismissed"),
    "direction-copy": () => copyAboutDirection(version),
    "direction-ask": copyDirectionChange,
  };
  const act = action === undefined ? undefined : actions[action];
  act?.();
  return act !== undefined;
}

const personOr = (by: string | undefined) => (by === "owner" ? "you" : (by ?? "someone"));
const dayOf = (at: string | undefined) =>
  at ? new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";

function leads(direction: Version, page: string): string {
  const leading = ideasLeading(direction);
  if (!leading.length)
    return `<p class="muted">None. Open a ready picture on the board, press More and choose Lead the direction.</p>`;
  return `<ul class="direction-leads">${leading
    .map(({ id, idea }) => {
      if (!idea) return `<li class="muted">Removed from the board</li>`;
      const { title, url = "", still_urls: [still = url] = [] }: Idea = idea;
      return `<li><a data-nav href="${page}?idea=${encodeURIComponent(id)}"><img loading="lazy" decoding="async" src="${esc(still)}" alt=""><span>${esc(title)}</span></a></li>`;
    })
    .join("")}</ul>`;
}

const list = (rules: string[]) =>
  rules.length
    ? `<ul class="direction-rules">${rules.map((rule) => `<li>${esc(rule)}</li>`).join("")}</ul>`
    : `<p class="muted">None.</p>`;

const swatches = (palette: Rules["palette"]) =>
  palette.length
    ? `<ul class="direction-palette">${palette
        .map(
          ({ name, hex }) =>
            `<li><i style="background:${esc(hex)}"></i><span>${esc(name)}<br><code>${esc(hex)}</code></span></li>`,
        )
        .join("")}</ul>`
    : `<p class="muted">No colour.</p>`;

function decisions({ version }: Version): string {
  const blocked = blockedBy();
  const cannotConfirm = blocked !== "" || found?.pins_changed === true;
  const act = (decision: string, label: string, tone: string, off: boolean) =>
    `<button type="button" class="btn ${tone}" data-action="direction-${decision}" data-value="${version}"${off ? " disabled" : ""}>${label}</button>`;
  return `<div class="direction-acts">${act("confirm", `Confirm direction v${version}`, "approve main-action", working || cannotConfirm)}${act("dismiss", "Dismiss", "ghost", working || blocked !== "")}</div>${blocked ? `<p class="action-reason muted">${esc(blocked)}</p>` : ""}`;
}

const contentOf = ({ rules, references }: Version, part: Part) => {
  if (part === "references") return JSON.stringify(references);
  return JSON.stringify(part === "palette" ? rules.palette.map(({ name, hex }) => [name, hex]) : rules[part]);
};

const howToChange = () =>
  `<p class="direction-how">To change the direction, tell your agent, for example: <q>${esc(directionChangeExample())}</q></p>`;

function card(shown: Version, page: string): string {
  const { version, rules } = shown;
  const waits = shown === found?.waiting;
  const before = waits ? found?.in_force : null;
  const part = (name: Part, label: string, content: string) =>
    `<section class="direction-part" data-part="${name}"><h3>${label}${before && contentOf(shown, name) !== contentOf(before, name) ? ` <span class="is-changed">changed from v${before.version}</span>` : ""}</h3>${content}</section>`;
  const chip = waits ? ["waiting-for-you", "Waiting for you"] : ["done", "In force"];
  const proposed = `proposed by ${esc(personOr(shown.proposed_by))} · ${dayOf(shown.proposed_at)}`;
  const decided = waits ? "" : `<br>confirmed by ${esc(personOr(shown.decided_by))} · ${dayOf(shown.decided_at)}`;
  const leadsChanged = found?.pins_changed && (waits || !found.waiting);
  return `<section class="direction-card" data-version="${version}" tabindex="-1" aria-label="Direction v${version}"><header><h2>Direction v${version}</h2><span class="badge state-chip s-${chip[0]}">${chip[1]}</span><p class="muted">${proposed}${decided}</p></header>
    ${leadsChanged ? `<p class="direction-notice" role="status">${LEADS_CHANGED[waits ? "proposed" : "confirmed"]}</p>` : ""}${waits ? decisions(shown) : ""}
    ${part("style", "Style", `<p>${esc(rules.style)}</p>`)}${part("palette", "Palette", swatches(rules.palette))}
    <div class="direction-two">${part("do", "Do", list(rules.do))}${part("dont", "Do not", list(rules.dont))}</div>
    ${part("references", "Leading ideas", leads(shown, page))}
    ${waits ? copyForTheChat("direction-copy", version) : `${howToChange()}${copyForTheChat("direction-ask")}`}</section>`;
}

const projectStyle = () =>
  `<section class="direction-side"><h3>In force now</h3><p>The project's own style text.</p><p class="muted">${esc(found?.project_style)}</p></section>`;

function history(): string {
  const { versions = [], in_force: current } = found ?? {};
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
    `<li><b>v${entry.version}</b><span>${stateOf(entry)}</span><span class="muted">${esc(personOr(entry.proposed_by))} · ${dayOf(entry.proposed_at)}</span></li>`;
  return `<section class="direction-side direction-history"><h3>History</h3><ul>${versions.toReversed().map(row).join("")}</ul></section>`;
}

const noDirection = () =>
  emptyState(
    "ideas",
    "No direction yet",
    "New images follow the project's own style text until you confirm one.",
    { label: "Copy for the chat", action: "direction-ask" },
    `${howToChange()}<p>An agent proposes one with:</p><pre class="direction-commands mono">thurcast direction draft\nthurcast direction propose FILE</pre>`,
  );

export function directionTab(page: string, loading: string): string {
  if (unreadable)
    return `<p class="idea-refusal" role="alert">${esc(`The direction could not be read: ${unreadable}`)}</p>`;
  if (!found) return loading;
  const { waiting, in_force: current } = found;
  const refusal = refused ? `<p class="idea-refusal" role="alert">${esc(refused)}</p>` : "";
  const versions = [waiting, current].flatMap((shown) => (shown ? [card(shown, page)] : []));
  const shown = versions.length
    ? `<div class="direction">${versions.join("")}${current ? "" : projectStyle()}</div>`
    : noDirection();
  return `${refusal}${shown}${history()}`;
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
