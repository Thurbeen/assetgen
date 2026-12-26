import type { ResultType } from "./asset-types.ts";
import { esc } from "./labels.ts";
import { type Modelled, previewSays } from "./model-preview.ts";

export type DecidedImage = {
  asset: string;
  type: ResultType;
  round: string;
  stage: string;
  picture: string | null;
  decision: "approved" | "redo" | "qa-passed";
  by: string | null;
  at: string;
  note: string;
  waitsForARun?: true;
} & Modelled;
export type FailedImage = {
  asset: string;
  type: ResultType;
  batch: string;
  round: string;
  stage: string;
  reason: string;
  check?: true;
} & Modelled;
export type ReviewCounts = { decided: number; waiting: number; failed: number };

export const REVIEW_LISTS = ["waiting", "decided", "failed"] as const;
export type ReviewList = (typeof REVIEW_LISTS)[number];

export type ReplacedImage = {
  asset: string;
  round: string;
  stage: string;
  version: number;
  why: string;
  missing?: string;
};

type Listed = { label: string; decided: { asset: string }[]; failed: { asset: string }[] };

export const listsHolding = (groups: Listed[], asset: string | null) =>
  (["failed", "decided"] as const).flatMap((list) =>
    groups.filter((group) => group[list].some((image) => image.asset === asset)).map(({ label }) => ({ label, list })),
  );

const LIST_NAMES: Record<ReviewList, string> = { waiting: "To decide", decided: "Decided", failed: "Failed" };
const NOTHING: Record<ReviewList, (label: string) => string> = {
  waiting: (label) => `Nothing waits for you in ${label}.`,
  decided: (label) => `No image of ${label} is decided yet.`,
  failed: (label) => `No image of ${label} failed.`,
};
const DECISIONS: Record<DecidedImage["decision"], string> = {
  approved: "Approved",
  redo: "Redo",
  "qa-passed": "QA passed",
};

const sentenceCase = (label: string) => label.charAt(0).toUpperCase() + label.slice(1);

export const countsLine = (label: string, { decided, waiting, failed }: ReviewCounts) =>
  `<p class="rv-counts">${esc(sentenceCase(label))}: ${decided} decided, ${waiting} waiting for you, ${failed} failed</p>`;

export function progressBar({ decided, waiting, failed }: ReviewCounts): string {
  const total = decided + waiting + failed;
  return `<div class="rv-prog" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${decided}" aria-label="${decided} of ${total} decided"><i style="width:${total ? (decided / total) * 100 : 0}%"></i></div>`;
}

export const listSwitch = (shown: ReviewList, counts: ReviewCounts) =>
  `<div class="segmented rv-lists" role="group" aria-label="Lists">${REVIEW_LISTS.map(
    (list) =>
      `<button type="button" data-action="review-show" data-show="${list}" aria-pressed="${list === shown}">${LIST_NAMES[list]} ${counts[list]}</button>`,
  ).join("")}</div>`;

export const nothingIn = (list: ReviewList, label: string) =>
  `<p class="rv-nothing panel" role="status">${esc(NOTHING[list](label))}</p>`;

const row = (asset: string, picture: string, body: string, actions: string, below = "") =>
  `<li class="rv-row panel" data-asset="${esc(asset)}"><span class="rv-row-picture">${picture}</span><div class="rv-row-body"><h2>${esc(asset)}</h2>${body}</div><div class="rv-row-actions">${actions}</div>${below}</li>`;

export const decidedRow = (
  image: DecidedImage,
  shown: { picture: string; when: string; actions: string; note: string },
) =>
  row(
    image.asset,
    shown.picture,
    `<p class="rv-row-said"><b>${DECISIONS[image.decision]}</b>${image.by === null ? "" : ` by ${esc(image.by)}`} · ${esc(shown.when)}</p><p class="note">${esc(image.stage)} · round ${esc(image.round)}</p>${image.note ? `<p>${esc(image.note)}</p>` : ""}${image.waitsForARun ? `<p class="note">This redo waits for a run.</p>` : ""}${previewSays(image.preview)}`,
    shown.actions,
    shown.note,
  );

export const failedRow = (image: FailedImage, shown: { picture: string; batch: string; next: string }) =>
  row(
    image.asset,
    shown.picture,
    `<p class="rv-row-said"><b>${esc(image.stage)}</b> failed in batch ${esc(image.batch)} · round ${esc(image.round)}</p><p class="rv-row-reason">${esc(image.reason)}</p>${shown.batch}${previewSays(image.preview)}`,
    shown.next,
  );

export const replacedText = ({ version, why }: ReplacedImage) => `Version ${version}, ${esc(why)}`;

export const replacedNote = (image: ReplacedImage) =>
  `<p class="note" data-replaced>${replacedText(image)}. It is not in the queue. You can still decide it here.</p>`;

export const replacedRow = (image: ReplacedImage, shown: { picture: string; when: string; open: string }) =>
  row(
    image.asset,
    shown.picture,
    `<p class="rv-row-said">${replacedText(image)}${shown.when ? ` · ${esc(shown.when)}` : ""}</p><p class="note">${esc(image.stage)} · round ${esc(image.round)}</p>${image.missing ? `<p class="note mono">${esc(image.missing)}</p>` : ""}`,
    `<a class="btn ghost" data-nav href="${esc(shown.open)}" aria-label="Open Version ${image.version} of ${esc(image.asset)}">Open</a>`,
  );

export const leftOutLine = (count: number, href: string) =>
  count
    ? `<p class="note rv-left-out">${count} ${count === 1 ? "result is" : "results are"} left out. <a data-nav href="${esc(href)}">Show ${count === 1 ? "it" : "them"}</a></p>`
    : "";

export const missingLine = (count: number, href: string) =>
  count
    ? `<p class="note rv-missing">${count} ${count === 1 ? "result" : "results"} cannot be judged: ${count === 1 ? "its file is" : "their files are"} missing. Bring the file back, or draw it again. <a data-nav href="${esc(href)}">Show ${count === 1 ? "it" : "them"}</a></p>`
    : "";

export const listRows = (label: string, rows: string[]) =>
  `<ul class="rv-rows" aria-label="${esc(label)}">${rows.join("")}</ul>`;

export const redoNote = (key: string, { asset, stage }: DecidedImage, text: string) =>
  `<textarea id="decided-note-${esc(key)}" data-step-note="${esc(key)}" rows="2" aria-label="What to change on ${esc(stage)} of ${esc(asset)}" placeholder="What to change, for a redo">${esc(text)}</textarea>`;
