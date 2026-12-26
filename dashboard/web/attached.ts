import { dayFormat, NOT_RECORDED } from "./asset-steps.ts";
import { esc } from "./labels.ts";
import { focusIfLost, focusOn, saidThrough, sendChange } from "./make-current.ts";
import { type AttachedEntry, keyOf, madeWithRow } from "./version-row.ts";

type Link = { asset: string; from: string; version: number };
type Options = {
  toast: (message: string, tone?: string) => unknown;
  render: () => void;
  leave: (asset: string, origin: string) => void;
  refresh: () => Promise<void>;
};
export type AttachedLinks = { origin: string; compare: { version: number; href: string } | undefined };

let page: Options = { toast: () => undefined, render: () => {}, leave: () => {}, refresh: async () => {} };
let asked: (Link & { isSending: boolean; problem?: string }) | undefined;

const dayOf = (at: string) => dayFormat.format(new Date(at));

function question({ asset, from, version, isSending, problem }: NonNullable<typeof asked>): string {
  const isOff = isSending ? " disabled" : "";
  return `<section class="version-told" role="group" aria-labelledby="detach-question"><p><b id="detach-question" tabindex="-1">Detach Version ${version} of ${esc(from)} from ${esc(asset)}?</b></p>
    <p class="note">This takes only the link and its reason away. ${esc(from)} keeps its versions and its files, and no approval changes.</p>
    ${problem ? `<p id="detach-problem" role="alert" tabindex="-1">${esc(problem)}</p>` : ""}<p><button type="button" id="detach-it" class="btn" data-detach="detach"${isOff}>Detach it</button> <button type="button" id="detach-cancel" class="btn ghost" data-detach="cancel"${isOff}>Cancel</button></p></section>`;
}

export function attachedReading(asset: string, entry: AttachedEntry, { origin, compare }: AttachedLinks): string {
  const { from, version, reason, attached_at, attached_by, made } = entry;
  const by = attached_by.startsWith("owner") ? `you${saidThrough(attached_by)}` : attached_by;
  const madeOn = made ? `, on ${dayOf(made.at)}` : "";
  const beside = compare
    ? ` · <a class="version-link compare-versions" data-nav href="${esc(compare.href)}">compare with Version ${compare.version}</a>`
    : "";
  const rows = [
    [
      "Origin",
      `made as <a data-nav href="${esc(origin)}">${esc(from)}</a>, Version ${version}${madeOn} · attached on ${dayOf(attached_at)} by ${esc(by)}`,
    ],
    ["Because", `“${esc(reason)}”`],
    ["Changed", `<span class="not-recorded">not compared: made under another name</span>${beside}`],
    ["Made with", made?.made_with ? madeWithRow(made.made_with) : NOT_RECORDED],
  ];
  const isAsked = asked?.asset === asset && keyOf(asked) === keyOf(entry);
  if (!isAsked) asked = undefined;
  return `${asked ? question(asked) : ""}<dl class="version-reading">${rows.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl><p class="attached-acts"><button type="button" class="btn ghost" data-detach="ask" data-asset="${esc(asset)}" data-from="${esc(from)}" data-version="${version}">Detach</button> <a class="btn ghost" data-nav href="${esc(origin)}">Open ${esc(from)}</a></p>`;
}

export function settleDetachQuestion() {
  if (!document.getElementById("detach-question")) asked = undefined;
}

export function closeDetachQuestion(): boolean {
  if (!asked || !document.getElementById("detach-question")) return false;
  asked = undefined;
  page.render();
  focusOn('[data-detach="ask"]');
  return true;
}

async function detach() {
  if (!asked || asked.isSending) return;
  const { asset, from, version } = asked;
  const sent = { asset, from, version, isSending: true };
  asked = sent;
  page.render();
  const answered = await sendChange("asset-detach", { asset, from, version });
  const isStillAsked = asked === sent;
  if ("problem" in answered) {
    if (isStillAsked) asked = { ...sent, isSending: false, problem: answered.problem };
    else page.toast(answered.problem, "error");
    page.render();
    return focusIfLost("#detach-problem");
  }
  if (isStillAsked) asked = undefined;
  page.leave(asset, keyOf(sent));
  await page.refresh();
  focusIfLost('.version-entry a[aria-current="true"]');
}

export function initAttached(options: Options) {
  page = options;
  document.addEventListener("click", ({ target }) => {
    const pressed = target instanceof Element ? target.closest("[data-detach]") : null;
    if (!(pressed instanceof HTMLButtonElement)) return;
    const { detach: what, asset = "", from = "", version } = pressed.dataset;
    if (what === "ask") {
      asked = { asset, from, version: Number(version), isSending: false };
      page.render();
      focusOn("#detach-question");
    } else if (what === "cancel") closeDetachQuestion();
    else void detach();
  });
}
