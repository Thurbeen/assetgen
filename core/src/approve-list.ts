import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readRegistry } from "./adapters.ts";
import { type AskedOfAPerson, askedOfAPerson } from "./asked-steps.ts";
import { cacheRoot } from "./compat.ts";
import type { PictureDecidedToo } from "./review-asks.ts";
import { own, writeJsonAtomic } from "./runner/files.ts";
import { loadManifest } from "./runner/plan.ts";
import {
  finishWithdrawal,
  isTheSameEntry,
  type NotedReview,
  overwrittenIn,
  readNotes,
  readReviews,
  withdrawReviews,
} from "./runner/review-log.ts";
import { Refusal } from "./runner/queue.ts";
import { copyItsImages, judgedReview, keepReviews, type NotQueued } from "./runner/reviews.ts";
import { fileIn, imagesToKeep } from "./bulk.ts";
import { hashesOnDisk, whyNotToJudge } from "./files-as-made.ts";
import { needsAPick } from "./needs-a-pick.ts";
import { recordUnlessMoved, withReviewsLocked } from "./runner/reviews-lock.ts";
import { type CopiesTakenBack, takeBackCopies } from "./undo-copies.ts";
import type { Review } from "./documents.ts";
import type { ReviewNote } from "./schema/review-notes.ts";
import { type Outputs, seenValue } from "./seen.ts";
import { readJson } from "./store.ts";
import { versionsOf } from "./versions.ts";

export type Selection = { assets: string[]; what?: "picture" | "model" };
type PictureShown = PictureDecidedToo & { files: Outputs };
export type ToApprove = Pick<AskedOfAPerson, "asset" | "round" | "stage" | "version"> & {
  what: "picture" | "model";
  outputs: Record<string, string>;
  seen: string;
  picture?: PictureShown;
  settles?: PictureShown[];
};
export type ApproveList = {
  listed: string;
  count: number;
  approves: ToApprove[];
  needs_a_choice: ToApprove[];
  left_out: LeftOut[];
  keeps: { files: number; bytes: number };
};
type KeptList = { store: string; at: string; selection: Selection; approves: ToApprove[] };
export type LeftOut = { asset: string; reason: string };

const DRAWN_AGAIN = "drawn again since you saw it";
const SETTLES_CHANGED = "what it settles changed since you saw it";
const LISTS_KEPT = 200;
const LIST_ID = /^[0-9a-f]{12}$/;

const listsFolder = () => join(cacheRoot(), "approve-lists");

const sameSelection = ({ assets, what }: Selection): Selection => ({
  assets: [...new Set(assets)].toSorted(),
  ...(what ? { what } : {}),
});

function asShown(store: string, asset: string, picture: PictureDecidedToo): PictureShown {
  const outputs = own(
    own(loadManifest(store, asset)?.rounds ?? {}, picture.round)?.stages ?? {},
    picture.stage,
  )?.outputs;
  const step = { asset, stage: picture.stage, outputs: outputs ?? {} };
  const changed = picture.void ?? whyNotToJudge(store, step);
  const { round, stage } = picture;
  return { round, stage, files: hashesOnDisk(store, step) ?? {}, ...(changed ? { void: changed } : {}) };
}

export type Progress = (doing: string, done: number, total: number) => void;

function copiesOf(store: string, items: ToApprove[]): ApproveList["keeps"] {
  const paths = items.flatMap(({ asset, outputs }) => imagesToKeep(store, asset, Object.keys(outputs)));
  return { files: paths.length, bytes: paths.reduce((sum, path) => sum + statSync(fileIn(store, path)).size, 0) };
}

type Waiting = { toApprove: ToApprove[]; toChoose: ToApprove[]; unreadable: LeftOut[] };

type Asked = Omit<ToApprove, "picture" | "settles"> & { picture?: PictureDecidedToo; settles?: PictureDecidedToo[] };

const askedNow = (store: string, { assets, what }: Selection): Asked[] =>
  askedOfAPerson(store, assets.length === 0 ? undefined : assets)
    .map(
      ({ asset, round, stage, version, group, record, picture, settles }): Asked => ({
        asset,
        round,
        stage,
        version,
        what: group === "3d" ? "model" : "picture",
        outputs: { ...record.outputs },
        seen: seenValue(record.outputs),
        ...(picture ? { picture } : {}),
        ...(settles ? { settles } : {}),
      }),
    )
    .filter(
      (item) => (assets.length === 0 || assets.includes(item.asset)) && (what === undefined || item.what === what),
    );

function waitingIn(store: string, asked: Asked[], tell: Progress): Waiting {
  const waiting = asked.map(({ picture, settles, ...item }, index) => {
    const reason = whyNotToJudge(store, item);
    const shown: ToApprove = {
      ...item,
      ...(picture ? { picture: asShown(store, item.asset, picture) } : {}),
      ...(settles ? { settles: settles.map((each) => asShown(store, item.asset, each)) } : {}),
    };
    tell("checked", index + 1, asked.length);
    return { item: shown, reason };
  });
  const readable = waiting.filter(({ reason }) => reason === undefined).map(({ item }) => item);
  return {
    toApprove: readable.filter((item) => !needsAPick(item)),
    toChoose: readable
      .filter(needsAPick)
      .map((item) => ({ ...item, seen: seenValue(hashesOnDisk(store, item) ?? item.outputs) })),
    unreadable: waiting.flatMap(({ item: { asset }, reason }) => (reason === undefined ? [] : [{ asset, reason }])),
  };
}

const idOf = (list: KeptList) => createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 12);

function keep(list: KeptList): string {
  const folder = listsFolder();
  const id = idOf(list);
  writeJsonAtomic(join(folder, `${id}.json`), list);
  const byAge = readdirSync(folder)
    .map((name) => ({ path: join(folder, name), at: statSync(join(folder, name)).mtimeMs }))
    .toSorted((a, b) => b.at - a.at);
  for (const { path } of byAge.slice(LISTS_KEPT)) rmSync(path, { force: true });
  return id;
}

export function listToApprove(store: string, asked: Selection, tell: Progress): ApproveList {
  const selection = sameSelection(asked);
  const { toApprove: approves, toChoose, unreadable } = waitingIn(store, askedNow(store, selection), tell);
  const found = [...approves, ...toChoose, ...unreadable];
  const nothing = selection.assets.filter((asset) => !found.some((item) => item.asset === asset));
  if (nothing.length) throw new Refusal(`${nothing.join(", ")} has nothing that waits for a decision`);
  const listed = keep({ store: realpathSync(store), at: new Date().toISOString(), selection, approves });
  return {
    listed,
    count: approves.length,
    approves,
    needs_a_choice: toChoose,
    left_out: unreadable,
    keeps: copiesOf(store, approves),
  };
}

function keptList(store: string, id: string, asked: Selection): KeptList {
  const again = "list again with --dry-run; nothing changed";
  const path = join(listsFolder(), `${id}.json`);
  if (!LIST_ID.test(id) || !existsSync(path)) throw new Refusal(`no list ${id} is kept here: ${again}`);
  const list = readJson(path) as KeptList;
  if (idOf(list) !== id) throw new Refusal(`the list ${id} was changed since it was printed: ${again}`);
  if (list.store !== realpathSync(store)) throw new Refusal(`the list ${id} is of another store: ${again}`);
  if (!isDeepStrictEqual(list.selection, sameSelection(asked)))
    throw new Refusal(`the list ${id} is of another selection: ${again}`);
  if (readNotes(store).some(({ call }) => call === id)) throw new Refusal(`the list ${id} was used already: ${again}`);
  return list;
}

const isSameModelOrPicture = (a: Asked) => (b: Asked) =>
  a.asset === b.asset && a.round === b.round && a.stage === b.stage && isDeepStrictEqual(a.outputs, b.outputs);
const picturesDecidedBy = ({ picture, settles = [] }: Asked) => (picture ? [picture, ...settles] : settles);
const isStillAsShown = (before: Asked) => (now: Asked) =>
  isSameModelOrPicture(before)(now) &&
  picturesDecidedBy(now).every((each) => picturesDecidedBy(before).some((known) => isDeepStrictEqual(known, each)));

export type Said = { words: string; by: string };
export type Approved = {
  call: string;
  approved: ToApprove[];
  left_out: LeftOut[];
  not_copied: LeftOut[];
  not_recorded: LeftOut[];
} & NotQueued;

export function approveListed(store: string, asked: Selection, listed: string, said: Said, tell: Progress): Approved {
  const list = keptList(store, listed, asked);
  const before = askedNow(store, list.selection);
  const itsAssets = { ...list.selection, assets: list.approves.map(({ asset }) => asset) };
  const checked = waitingIn(store, before, tell);
  const done = recordUnlessMoved(
    store,
    () => {
      keptList(store, listed, asked);
      return list.approves.length === 0 ? [] : askedNow(store, itsAssets);
    },
    (now) => recordTheList(store, list, { before, checked, now }, { ...said, call: listed }),
    list.approves.map(({ asset }) => asset),
  );
  return { call: listed, ...done, not_copied: copyPictures(store, done.approved, tell) };
}

function copyPictures(store: string, approved: ToApprove[], tell: Progress): LeftOut[] {
  return approved.flatMap((item, index) => {
    const { not_copied: reason } = copyItsImages(store, item);
    tell("finished", index + 1, approved.length);
    return reason === undefined ? [] : [{ asset: item.asset, reason }];
  });
}

type Checked = { before: Asked[]; checked: Waiting; now: Asked[] };

function recordTheList(
  store: string,
  list: KeptList,
  { before, checked: { toApprove: waiting, unreadable }, now }: Checked,
  said: Said & { call: string },
): Pick<Approved, "approved" | "left_out" | "not_recorded" | "rounds_not_queued"> {
  const at = new Date();
  const isOfTheSame = (a: ToApprove) => (b: ToApprove) => a.asset === b.asset && a.what === b.what;
  const whyNot = (item: ToApprove): string | undefined => {
    const { reason } = unreadable.find(({ asset }) => asset === item.asset) ?? {};
    if (reason) return reason;
    if (!waiting.some(isOfTheSame(item))) return "it waits no longer";
    if (!waiting.some(isSameModelOrPicture(item))) return DRAWN_AGAIN;
    if (!waiting.some(isStillAsShown(item))) return SETTLES_CHANGED;
    const checked = before.find(isSameModelOrPicture(item));
    if (!now.some(isSameModelOrPicture(item))) return "it waits no longer";
    return checked && now.some(isStillAsShown(checked)) ? undefined : SETTLES_CHANGED;
  };
  const approved: ToApprove[] = [];
  const entries: NotedReview[] = [];
  const left_out: LeftOut[] = [];
  for (const item of list.approves) {
    const { asset, round, stage } = item;
    try {
      const reason = whyNot(item);
      if (reason) throw new Refusal(reason);
      const request = { asset, round, stage, decision: "approved", comment: "", ...said } as const;
      const beforeWriting = (current: Outputs) => {
        if (!isDeepStrictEqual(item.outputs, { ...current })) throw new Refusal(DRAWN_AGAIN);
      };
      entries.push(judgedReview(store, request, at, { filesAreChecked: true, beforeWriting }));
      approved.push(item);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      left_out.push({ asset, reason: error.message });
    }
  }
  const { lost, ...notQueued } = keepReviews(store, entries);
  const isLost = ({ asset, round, stage }: ToApprove) =>
    lost.some((entry) => entry.asset === asset && entry.round === round && entry.stage === stage);
  for (const item of waiting)
    if (!list.approves.some(isOfTheSame(item))) left_out.push({ asset: item.asset, reason: "made after the list" });
  left_out.push(...unreadable.filter(({ asset }) => !left_out.some((left) => left.asset === asset)));
  return {
    approved: approved.filter((item) => !isLost(item)),
    left_out,
    not_recorded: overwritten(lost),
    ...notQueued,
  };
}

function madeFrom(store: string, { asset, round, stage, outputs, at }: NotedReview): string | undefined {
  const files = new Set(Object.values(outputs));
  const isLater = (started: string | undefined) => started === undefined || Date.parse(started) >= Date.parse(at);
  for (const { number, steps } of versionsOf(loadManifest(store, asset)))
    for (const step of steps) {
      const isTheResult = step.round === round && step.stage === stage;
      const usesIt = Object.values(step.record.inputs).some((sha256) => files.has(sha256));
      if (!step.kept && !isTheResult && usesIt && isLater(step.record.run?.started_at))
        return `${step.stage} of Version ${number} was made from it`;
    }
  const trained = Object.values(readRegistry(store)?.loops ?? {})
    .flatMap(({ rounds }) => rounds)
    .find(({ queued_at }) => isLater(queued_at));
  return trained && `the adapter round ${trained.asset} was queued with it`;
}

type Withdrawn = { withdrawn: Review[]; kept: LeftOut[]; not_recorded: LeftOut[] };
export type Undone = Omit<Withdrawn, "withdrawn"> &
  CopiesTakenBack & { withdrawn: { asset: string }[]; refused?: string };

const overwritten = (lost: { asset: string }[]): LeftOut[] =>
  lost.map(({ asset }) => ({ asset, reason: overwrittenIn("the reviews") }));

const isNewest = (reviews: NotedReview[]) => (entry: NotedReview) =>
  reviews.findLast(
    ({ asset, round, stage }) => asset === entry.asset && round === entry.round && stage === entry.stage,
  ) === entry;

const namesOf = (entries: { asset: string }[]) => entries.map(({ asset }) => ({ asset }));

export function undoApprovals(store: string, call: string, by: string): Undone {
  const notesOfTheCall = () => readNotes(store).filter((note) => note.call === call);
  const takeBack = () =>
    takeBackCopies(
      store,
      notesOfTheCall().flatMap(({ copied, withdrawn }) =>
        copied && withdrawn ? [{ ...withdrawn.review, copied }] : [],
      ),
    );
  try {
    const { withdrawn, ...undone } = withdrawApprovals(store, call, by, notesOfTheCall());
    return { withdrawn: namesOf(withdrawn), ...undone, ...takeBack() };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const copies = takeBack();
    if (copies.copies_removed.length + copies.copies_left.length === 0) throw error;
    const someStand = readReviews(store).some((entry) => entry.call === call);
    const refused = someStand ? { refused: error.message.replace(/; nothing changed$/, "") } : {};
    return { withdrawn: [], kept: [], not_recorded: [], ...refused, ...copies };
  }
}

function withdrawApprovals(store: string, call: string, by: string, notes: ReviewNote[]): Withdrawn {
  if (notes.length === 0) throw new Refusal(`no approval call ${call} is in this store; nothing changed`);
  const isOfTheCall = (entry: Parameters<typeof isTheSameEntry>[0]) => notes.some(isTheSameEntry(entry));
  const cutShort = withReviewsLocked(store, () => finishWithdrawal(store));
  const finished = cutShort.withdrawn.filter(isOfTheCall);
  const notFinished = cutShort.lost.filter(isOfTheCall);
  const undoTheRest = () =>
    recordUnlessMoved(
      store,
      () => approvalsToWithdraw(store, call, finished.length + notFinished.length > 0),
      (judged) => {
        const goes = judged.filter(({ reason }) => reason === undefined).map(({ entry }) => entry);
        const { withdrawn, lost } = goes.length ? withdrawReviews(store, goes, by) : { withdrawn: [], lost: [] };
        return {
          withdrawn: [...finished, ...withdrawn],
          kept: judged.flatMap(({ entry: { asset }, reason }) => (reason === undefined ? [] : [{ asset, reason }])),
          not_recorded: overwritten([...notFinished, ...lost]),
        };
      },
      notes.map(({ asset }) => asset),
    );
  try {
    return undoTheRest();
  } catch (error) {
    if (!(error instanceof Refusal) || finished.length === 0) throw error;
    const { message: reason } = error;
    const rest = readReviews(store).filter((entry) => entry.call === call);
    return {
      withdrawn: finished,
      kept: rest.map(({ asset }) => ({ asset, reason })),
      not_recorded: overwritten(notFinished),
    };
  }
}

type ToWithdraw = { entry: NotedReview; reason: string | undefined };

function approvalsToWithdraw(store: string, call: string, someAreFinished: boolean): ToWithdraw[] {
  const reviews = readReviews(store);
  const ofTheCall = reviews.filter((entry) => entry.call === call);
  if (ofTheCall.length === 0 && !someAreFinished) {
    const wasWithdrawn = readNotes(store).some((note) => note.call === call && note.withdrawn);
    const why = wasWithdrawn ? "was withdrawn already" : "stopped before it approved anything";
    throw new Refusal(`the approval call ${call} ${why}; nothing changed`);
  }
  const decidedAgain = ofTheCall.filter((entry) => !isNewest(reviews)(entry)).map(({ asset }) => asset);
  if (decidedAgain.length)
    throw new Refusal(
      `${decidedAgain.join(", ")} has a later decision than the approval call ${call}, so it cannot be undone; nothing changed`,
    );
  return ofTheCall.map((entry) => ({ entry, reason: madeFrom(store, entry) }));
}
