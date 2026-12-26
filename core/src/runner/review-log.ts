import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { parseReviews, type Review } from "../documents.ts";
import { type ReviewNote, ReviewNotes } from "../schema/review-notes.ts";
import { readJson } from "../store.ts";
import { writeJsonAtomic } from "./files.ts";
import { PIPELINE } from "./pipeline-folder.ts";

export type NotedReview = Review & Pick<ReviewNote, "call" | "words" | "file_was_lost" | "copied">;

const reviewsPath = (store: string) => join(store, PIPELINE, "reviews.json");
const notesPath = (store: string) => join(store, PIPELINE, "review-notes.json");

const keyOf = ({ asset, round, stage, at }: Pick<Review, "asset" | "round" | "stage" | "at">) =>
  JSON.stringify([asset, round, stage, at]);

type Entry = Parameters<typeof keyOf>[0];
export const isTheSameEntry = (a: Entry) => (b: Entry) => keyOf(a) === keyOf(b);

const recordedIn = (store: string): Review[] =>
  existsSync(reviewsPath(store)) ? parseReviews(readJson(reviewsPath(store)), reviewsPath(store)).entries : [];

export const readNotes = (store: string): ReviewNote[] =>
  existsSync(notesPath(store)) ? parse(ReviewNotes, readJson(notesPath(store)), notesPath(store)).notes : [];

function standingIn(store: string): Review[] {
  const withdrawn = new Set(readNotes(store).flatMap((note) => (note.withdrawn ? [keyOf(note)] : [])));
  return recordedIn(store).filter((entry) => !withdrawn.has(keyOf(entry)));
}

type Noted = Pick<ReviewNote, "call" | "words" | "file_was_lost" | "copied">;

const notedOf = ({ call, words, file_was_lost, copied }: { [Field in keyof Noted]?: Noted[Field] | undefined }) => ({
  ...(call === undefined ? {} : { call }),
  ...(words === undefined ? {} : { words }),
  ...(file_was_lost ? { file_was_lost } : {}),
  ...(copied?.length ? { copied } : {}),
});

export function readReviews(store: string): NotedReview[] {
  const notes = new Map(readNotes(store).map((note) => [keyOf(note), note]));
  return standingIn(store).map((entry) => ({ ...entry, ...notedOf(notes.get(keyOf(entry)) ?? {}) }));
}

function writeNotes(store: string, notes: ReviewNote[]) {
  writeJsonAtomic(notesPath(store), parse(ReviewNotes, { version: 1, notes }, notesPath(store)));
}

function writeReviews(store: string, entries: Review[]) {
  writeJsonAtomic(reviewsPath(store), parseReviews({ version: 2, entries }, reviewsPath(store)));
}

export const overwrittenIn = (file: string) =>
  `not recorded: another program wrote ${file} at the same moment. Look at what waits, then decide again`;

function notKept(store: string, reviews: NotedReview[]): NotedReview[] {
  const kept = new Map(readReviews(store).map((entry) => [keyOf(entry), entry]));
  return reviews.filter((entry) => {
    const found = kept.get(keyOf(entry));
    return (
      found?.decision !== entry.decision || found.call !== entry.call || found.file_was_lost !== entry.file_was_lost
    );
  });
}

function takeBack(store: string, reviews: NotedReview[]) {
  const taken = new Set(reviews.map(keyOf));
  const recorded = recordedIn(store);
  const others = recorded.filter((entry) => !taken.has(keyOf(entry)));
  if (others.length < recorded.length) writeReviews(store, others);
}

export function appendReviews(store: string, reviews: NotedReview[]): { lost: NotedReview[] } {
  const notes = reviews.flatMap(({ asset, round, stage, at, ...rest }): ReviewNote[] => {
    const noted = notedOf(rest);
    return Object.keys(noted).length ? [{ asset, round, stage, at, ...noted }] : [];
  });
  if (notes.length) writeNotes(store, [...readNotes(store), ...notes]);
  const entries = reviews.map(
    ({ call: _call, words: _words, file_was_lost: _lost, copied: _copied, ...entry }): Review => entry,
  );
  writeReviews(store, [...standingIn(store), ...entries]);
  const lost = notKept(store, reviews);
  if (lost.length) takeBack(store, lost);
  return { lost };
}

const stillRecorded = (store: string, entries: Review[]): Review[] => {
  const recorded = new Set(recordedIn(store).map(keyOf));
  return entries.filter((entry) => recorded.has(keyOf(entry)));
};

export type Withdrawal = { withdrawn: Review[]; lost: Review[] };

export function finishWithdrawal(store: string): Withdrawal {
  const standing = standingIn(store);
  const stands = new Set(standing.map(keyOf));
  const withdrawn = recordedIn(store).filter((entry) => !stands.has(keyOf(entry)));
  if (withdrawn.length) writeReviews(store, standing);
  const lost = stillRecorded(store, withdrawn);
  return { withdrawn: withdrawn.filter((entry) => !lost.includes(entry)), lost };
}

export function withdrawReviews(store: string, withdrawn: NotedReview[], by: string): Withdrawal {
  const at = new Date().toISOString();
  const goes = new Set(withdrawn.map(keyOf));
  const entries = recordedIn(store);
  writeNotes(
    store,
    readNotes(store).map((note) => {
      const review = goes.has(keyOf(note)) ? entries.find((entry) => keyOf(entry) === keyOf(note)) : undefined;
      return review ? { ...note, withdrawn: { at, by, review } } : note;
    }),
  );
  finishWithdrawal(store);
  const lost = stillRecorded(store, withdrawn);
  return { withdrawn: withdrawn.filter((entry) => !lost.includes(entry)), lost };
}
