import { controlled } from "./ask.ts";
import { dayFormat } from "./asset-steps.ts";
import { esc } from "./labels.ts";
import type { AssetLine, LineEntry } from "./version-row.ts";

type Wanted = { version: number } | { newest: true };
type Changed = {
  current: number | null;
  was: number | null;
  was_kept: boolean;
  changed: boolean;
  kept_at: string | null;
};
type Asked = { asset: string; version: number; isSending: boolean; problem?: string };
type Done = { asset: string; keptAt: string | null; back: Wanted };
type Options = {
  base: string;
  toast: (message: string, tone?: string) => unknown;
  render: () => void;
  refresh: () => Promise<void>;
};

const LOST_ANSWER =
  "The dashboard gave no answer. It may have been recorded: open the asset again before you try once more.";

const listText = new Intl.ListFormat("en-GB");
let page: Options = { base: "", toast: () => undefined, render: () => {}, refresh: async () => {} };
let asked: Asked | undefined;
let done: Done | undefined;

const named = (versions: number[]) =>
  `${versions.length === 1 ? "Version" : "Versions"} ${listText.format(versions.map(String))}`;
const numbersAfter = ({ versions }: AssetLine, version: number) =>
  versions.map((entry) => entry.version).filter((each) => each > version);

export const mayBecomeCurrent = (line: AssetLine, { version, results }: LineEntry) =>
  line.versions.length > 1 && line.current !== null && line.current !== version && results.length > 0;

const askButton = (version: number, type: string) =>
  `<button type="button" id="${type}" class="btn ghost ${type}" data-make-current="ask" data-version="${version}">Make Version ${version} current…</button>`;
export const currentInBar = (version: number) => askButton(version, "current-in-bar");
export const currentUnderRow = (version: number) => askButton(version, "current-under-row");

function newerSince({ versions, kept_version: kept }: AssetLine): number[] {
  if (!kept) return [];
  return versions
    .filter(({ version, at }) => version > kept.version && Date.parse(at) > Date.parse(kept.kept_at))
    .map(({ version }) => version);
}

export function keptWords(line: AssetLine, shown: number): string {
  const newer = newerSince(line).filter((version) => version !== shown);
  const byYou = line.kept_version && line.current === shown ? ", kept by you" : "";
  return `${byYou}${newer.length ? ` · ${named(newer)} ${newer.length === 1 ? "is" : "are"} newer` : ""}`;
}

function wordsBefore({ asset, version, isSending, problem }: Asked, line: AssetLine): string {
  const later = numbersAfter(line, version);
  const stay = later.length
    ? ` ${named(later)} ${later.length === 1 ? "stays" : "stay"} on the line, with ${later.length === 1 ? "its" : "their"} files.`
    : "";
  const isOff = isSending ? " disabled" : "";
  return `<section class="version-told" role="group" aria-labelledby="current-question"><p><b id="current-question" tabindex="-1">Make Version ${version} the current version of ${esc(asset)}?</b></p>
    <p class="note">The lists, the review page and the next steps you start will use Version ${version}.${stay} Nothing is approved, nothing is deleted, nothing runs, nothing is spent. A batch already queued keeps the files it was given. You can change it back at any time.</p>
    ${problem ? `<p id="current-problem" role="alert" tabindex="-1">${esc(problem)}</p>` : ""}<p><button type="button" id="current-make" class="btn" data-make-current="make"${isOff}>Make Version ${version} current</button> <button type="button" id="current-cancel" class="btn ghost" data-make-current="cancel"${isOff}>Cancel</button></p></section>`;
}

export function saidThrough(by: string): string {
  const source = by.split(", through ").slice(1).join(", through ");
  return source ? `, through ${source}` : "";
}

function wordsAfter(line: AssetLine, { version, state }: LineEntry, waitsForYou: boolean): string {
  const { kept_version: kept } = line;
  if (!kept || kept.version !== version) return "";
  const newer = numbersAfter(line, version);
  const saidIn = kept.session ? `, in the session ${kept.session}` : saidThrough(kept.kept_by);
  const stay = newer.length
    ? ` ${named(newer)} ${newer.length === 1 ? "is newer and stays" : "are newer and stay"} here.`
    : "";
  const waits = waitsForYou ? ": it still waits for your review" : "";
  const standing = state === "approved" ? "" : ` Version ${version} is ${esc(state)}, not approved${waits}.`;
  const undo =
    done?.asset === line.asset && done.keptAt === kept.kept_at
      ? `<button type="button" class="btn ghost" data-make-current="undo">Undo</button> `
      : "";
  return `<section class="version-told" aria-label="The current version"><p id="current-words" role="status" tabindex="-1">Version ${version} is the current version, kept by you on ${dayFormat.format(new Date(kept.kept_at))}${esc(saidIn)}.${stay}${standing}</p>
    <p>${undo}<button type="button" class="btn ghost" data-make-current="newest" data-asset="${esc(line.asset)}">Follow the newest again</button></p></section>`;
}

export function currentWords(line: AssetLine, entry: LineEntry, waitsForYou: boolean): string {
  const isAsked = asked?.asset === line.asset && asked.version === entry.version && mayBecomeCurrent(line, entry);
  if (!isAsked) forgetTheQuestion();
  if (asked) return wordsBefore(asked, line);
  return wordsAfter(line, entry, waitsForYou);
}

export function forgetTheQuestion() {
  asked = undefined;
}

export async function sendChange<Answer extends object>(
  route: "asset-current" | "asset-detach",
  body: object,
): Promise<Answer | { problem: string }> {
  const res = await controlled(`${page.base}/api/${route}`, { body }).catch(() => undefined);
  if (!res) return { problem: LOST_ANSWER };
  const answer = (await res.json().catch(() => ({}))) as Answer & { error?: string };
  return res.ok ? answer : { problem: answer.error ?? `refused: ${res.status}` };
}

const change = (asset: string, wanted: Wanted) => sendChange<Changed>("asset-current", { asset, ...wanted });

async function make() {
  if (!asked || asked.isSending) return;
  const sent: Asked = { asset: asked.asset, version: asked.version, isSending: true };
  asked = sent;
  page.render();
  const answered = await change(sent.asset, { version: sent.version });
  if ("problem" in answered) {
    if (asked === sent) asked = { ...sent, isSending: false, problem: answered.problem };
    else page.toast(answered.problem, "error");
    page.render();
    return focusIfLost("#current-problem");
  }
  if (asked === sent) asked = undefined;
  const { was, was_kept, changed, kept_at: keptAt } = answered;
  if (changed)
    done = { asset: sent.asset, keptAt, back: was_kept && was !== null ? { version: was } : { newest: true } };
  await page.refresh();
  focusIfLost("#current-words");
}

async function goBack(asset: string, wanted: Wanted) {
  const answered = await change(asset, wanted);
  if ("problem" in answered) return page.toast(answered.problem, "error");
  done = undefined;
  page.toast(`Version ${answered.current} of ${asset} is current. Nothing was approved, deleted or run.`);
  await page.refresh();
  focusIfLost('[data-make-current="ask"]', "#current-words", '.version-entry a[aria-current="true"]');
}

export function focusOn(...selectors: string[]) {
  const found = selectors
    .flatMap((selector) => [...document.querySelectorAll<HTMLElement>(selector)])
    .find((each) => each.offsetWidth > 0);
  found?.focus({ preventScroll: true });
  found?.closest(".version-told")?.scrollIntoView({ block: "nearest" });
}

export function focusIfLost(...selectors: string[]) {
  if (!document.activeElement || document.activeElement === document.body) focusOn(...selectors);
}

export function closeCurrentWords(): boolean {
  if (!asked || !document.getElementById("current-question")) return false;
  asked = undefined;
  page.render();
  focusOn('[data-make-current="ask"]');
  return true;
}

export function initMakeCurrent(options: Options) {
  page = options;
  document.addEventListener("click", ({ target }) => {
    const pressed = target instanceof Element ? target.closest<HTMLElement>("[data-make-current]") : null;
    if (!(pressed instanceof HTMLButtonElement)) return;
    const { makeCurrent, version, asset = "" } = pressed.dataset;
    if (makeCurrent === "ask") {
      const row = document.querySelector<HTMLElement>(".version-row");
      asked = { asset: row?.dataset.asset ?? "", version: Number(version), isSending: false };
      page.render();
      focusOn("#current-question");
    } else if (makeCurrent === "cancel") closeCurrentWords();
    else if (makeCurrent === "make") void make();
    else if (makeCurrent === "undo" && done) void goBack(done.asset, done.back);
    else if (makeCurrent === "newest") void goBack(asset, { newest: true });
  });
}
