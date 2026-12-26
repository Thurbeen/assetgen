import { own } from "./runner/files.ts";
import { canonicalJson } from "./runner/key.ts";

type Words = { runs: string[]; more: number };
export type ShortValue = string | number | boolean | null;
export type Difference = { field: string; text: string } & (
  | { what: "value"; old?: ShortValue; new?: ShortValue }
  | { what: "words"; added: string[]; removed: string[]; more_added?: number; more_removed?: number }
  | { what: "rewritten"; new: string; more?: number }
  | { what: "files" | "entries"; added: number; removed: number }
  | { what: "order" | "spacing" }
);
export type Pending = { field: string; build: () => Difference };
export type NamedFiles = Record<string, string>;
export type Differences = { list: Pending[]; files: Set<string> };

type Settings = Record<string, unknown>;
type Place = string[];

const LONGEST_VALUE = 80;
const MOST_RUNS = 8;
const MOST_WORD_PAIRS_IN_A_STEP = 4_000_000;
const SAME_START_SHOWN = 20;
const MOST_WORD_PAIRS = 250_000;
const REDRAWS = /\bRedraw\b/;
const HASH_IN_NAME = /[0-9a-f]{64}/;
const DRAWS = "draws";
const REFERENCES = "references";
const STYLE_FOLDER = `${REFERENCES}/`;
const DRAW_FIELDS: Record<string, string> = { seed: "draw seed" };

export const clipped = (text: string, longest = LONGEST_VALUE) =>
  text.length > longest ? `${text.slice(0, longest)}…` : text;

const isObject = (value: unknown): value is Settings =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isScalar = (value: unknown): value is ShortValue =>
  value === null || !["object", "undefined"].includes(typeof value);
const isProse = (value: unknown): value is string => typeof value === "string" && /\s/.test(value.trim());
const isNames = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

function sharedStart(a: ArrayLike<string>, b: ArrayLike<string>): number {
  const longest = Math.min(a.length, b.length);
  let at = 0;
  while (at < longest && a[at] === b[at]) at += 1;
  return at;
}

type Runs = { removed: string[][]; added: string[][] };
const runEach = (words: string[]) => words.map((word) => [word]);

type Effort = { wordPairs: number };

function changedRuns(old: string[], now: string[], left: Effort): Runs {
  const start = sharedStart(old, now);
  const end = sharedStart(old.slice(start).reverse(), now.slice(start).reverse());
  const [before, after] = [old.slice(start, old.length - end), now.slice(start, now.length - end)];
  const wordPairs = before.length * after.length;
  if (wordPairs > Math.min(MOST_WORD_PAIRS, left.wordPairs))
    return { removed: runEach(onlyIn(before, after)), added: runEach(onlyIn(after, before)) };
  left.wordPairs -= wordPairs;
  const width = after.length + 1;
  const shared = new Uint32Array((before.length + 1) * width);
  const sharedFrom = (i: number, j: number) => shared[i * width + j] ?? 0;
  for (let i = before.length - 1; i >= 0; i -= 1)
    for (let j = after.length - 1; j >= 0; j -= 1)
      shared[i * width + j] =
        before[i] === after[j] ? sharedFrom(i + 1, j + 1) + 1 : Math.max(sharedFrom(i + 1, j), sharedFrom(i, j + 1));
  const [removed, added]: [string[][], string[][]] = [[[]], [[]]];
  let [i, j] = [0, 0];
  while (i < before.length || j < after.length) {
    const [gone, come] = [before[i], after[j]];
    if (gone !== undefined && gone === come) {
      removed.push([]);
      added.push([]);
      i += 1;
      j += 1;
    } else if (gone !== undefined && (come === undefined || sharedFrom(i + 1, j) >= sharedFrom(i, j + 1))) {
      removed.at(-1)?.push(gone);
      i += 1;
    } else if (come !== undefined) {
      added.at(-1)?.push(come);
      j += 1;
    }
  }
  const isFilled = (run: string[]) => run.length > 0;
  return { removed: removed.filter(isFilled), added: added.filter(isFilled) };
}

const bytesOf = (text: string) => Buffer.byteLength(text);

function fitted(word: string): string {
  if (bytesOf(word) <= LONGEST_VALUE) return word;
  let [kept, room] = ["", LONGEST_VALUE];
  for (const letter of word) {
    room -= bytesOf(letter);
    if (room < 0) break;
    kept += letter;
  }
  return `${kept}…`;
}

function cut(runs: string[][]): Words {
  const shown: string[] = [];
  let [room, more] = [LONGEST_VALUE, 0];
  for (const run of runs) {
    const kept: string[] = [];
    for (const word of run) {
      if (room <= 0 || shown.length === MOST_RUNS || (shown.length + kept.length > 0 && bytesOf(word) > room)) {
        room = 0;
        more += 1;
        continue;
      }
      kept.push(fitted(word));
      room -= bytesOf(word) + 1;
    }
    if (kept.length) shown.push(kept.join(" "));
  }
  return { runs: shown, more };
}

function cutWhereTheyPart(added: string[][], removed: string[][]): [Words, Words] {
  const parted = (runs: string[][], others: string[]) => {
    let at = -1;
    return runs.map((run) =>
      run.map((word) => {
        at += 1;
        const from = sharedStart(word, others[at] ?? "") - SAME_START_SHOWN;
        return bytesOf(word) > LONGEST_VALUE && from > 0 ? `…${word.slice(from)}` : word;
      }),
    );
  };
  return [cut(parted(added, removed.flat())), cut(parted(removed, added.flat()))];
}

const countOf = (runs: string[][]) => runs.reduce((count, run) => count + run.length, 0);

function wordsText({ runs, more }: Words, unit: string): string {
  const rest = more ? ` and ${more} more ${unit}${more === 1 ? "" : "s"}` : "";
  return runs.map((run) => `“${run}”`).join(", ") + rest;
}

function addedAndRemoved(field: string, come: string[][], gone: string[][], unit: string): Difference {
  const [added, removed] = cutWhereTheyPart(come, gone);
  const text = [
    field,
    ...(added.runs.length ? [`+ ${wordsText(added, unit)}`] : []),
    ...(removed.runs.length ? [`− ${wordsText(removed, unit)}`] : []),
  ].join(" ");
  return {
    field,
    what: "words",
    added: added.runs,
    removed: removed.runs,
    ...(added.more ? { more_added: added.more } : {}),
    ...(removed.more ? { more_removed: removed.more } : {}),
    text,
  };
}

const isMostlyChanged = (removed: number, added: number, all: number) =>
  removed > 0 && added > 0 && removed + added > all / 2;

function rewritten(field: string, words: string[]): Difference {
  const first = cut([words]);
  return {
    field,
    what: "rewritten",
    new: first.runs.join(" "),
    ...(first.more ? { more: first.more } : {}),
    text: `new ${field} ${wordsText(first, "word")}`,
  };
}

function proseDifference(field: string, old: string, now: string, left: Effort): Difference {
  const [before, after] = [wordsOf(old), wordsOf(now)];
  const all = before.length + after.length;
  const [onlyBefore, onlyAfter] = [onlyIn(before, after).length, onlyIn(after, before).length];
  if (isMostlyChanged(onlyBefore, onlyAfter, all)) return rewritten(field, after);
  if (onlyBefore + onlyAfter === 0)
    return before.every((word, index) => word === after[index])
      ? { field, what: "spacing", text: `${field}: only spaces or line breaks differ` }
      : orderDifference(field);
  const { removed, added } = changedRuns(before, after, left);
  const [gone, come] = [countOf(removed), countOf(added)];
  if (isMostlyChanged(gone, come, all)) return rewritten(field, after);
  return addedAndRemoved(field, added, removed, "word");
}

function shortValue(value: unknown, from: number): ShortValue {
  if (isScalar(value)) {
    if (typeof value !== "string" || bytesOf(value) <= LONGEST_VALUE) return value;
    return from > 0 ? `…${fitted(value.slice(from))}` : fitted(value);
  }
  const count = Object.keys(value as object).length;
  if (Array.isArray(value)) return count ? `list of ${count}` : "empty list";
  return `${count || "no"} ${count === 1 ? "entry" : "entries"}`;
}

function valueDifference(field: string, old: unknown, now: unknown): Difference {
  const from =
    typeof old === "string" && typeof now === "string" ? Math.max(0, sharedStart(old, now) - SAME_START_SHOWN) : 0;
  const values = {
    ...(old === undefined ? {} : { old: shortValue(old, from) }),
    ...(now === undefined ? {} : { new: shortValue(now, from) }),
  };
  const looksTheSame = String(values.old) === String(values.new);
  const said = (value: ShortValue | undefined) => {
    if (value === undefined) return "not set";
    if (value === "") return "empty";
    const isQuoted = typeof value === "string" && (looksTheSame || value !== value.trim());
    return isQuoted ? `“${value}”` : String(value).replace(/\s+/g, " ");
  };
  return { field, what: "value", ...values, text: `${field} ${said(values.old)} → ${said(values.new)}` };
}

function countDifference(what: "files" | "entries", field: string, added: number, removed: number): Difference {
  const counts = [...(added ? [`+ ${added}`] : []), ...(removed ? [`− ${removed}`] : [])];
  return { field, what, added, removed, text: `${field}: ${counts.join(", ")}` };
}

const orderDifference = (field: string): Difference => ({ field, what: "order", text: `${field}: another order` });

function onlyIn(some: string[], others: string[]): string[] {
  const left = Map.groupBy(others, (each) => each);
  return some.filter((each) => left.get(each)?.pop() === undefined);
}

const pending = (field: string, build: () => Difference): Pending => ({ field, build });
const ready = (difference: Difference): Pending => pending(difference.field, () => difference);

const outputOf = (draw: Settings) => (typeof draw.output === "string" ? draw.output : undefined);

type Pairing = { pairs: [Settings, Settings][]; added: number; removed: number; isReordered: boolean };

const contentOf = (draw: Settings) => canonicalJson({ ...draw, output: undefined });

export function drawnFiles({ draws }: Settings): Map<string, string> {
  const drawn = Array.isArray(draws) ? draws.filter(isObject) : [];
  return new Map(
    drawn.flatMap((draw): [string, string][] => {
      const file = outputOf(draw);
      return file === undefined ? [] : [[file, contentOf(draw)]];
    }),
  );
}

function namedAs(old: string[], now: string[], ...draws: Settings[]): string {
  const isDrawnAgain = draws.some(({ prompt }) => typeof prompt === "string" && REDRAWS.test(prompt));
  const areSamples = [...old, ...now].every((name) => name.startsWith(STYLE_FOLDER));
  return areSamples && !isDrawnAgain ? "style pictures" : "reference pictures";
}

function pairDraws(old: Settings[], now: Settings[]): Pairing {
  const leftOld = new Set(old);
  const partner = new Map<Settings, Settings>();
  const pairBy = (keyOf: (draw: Settings) => string | undefined) => {
    const byKey = Map.groupBy([...leftOld].reverse(), keyOf);
    for (const draw of now) {
      const key = keyOf(draw);
      const found = partner.has(draw) || key === undefined ? undefined : byKey.get(key)?.pop();
      if (!found) continue;
      partner.set(draw, found);
      leftOld.delete(found);
    }
  };
  pairBy(outputOf);
  pairBy(contentOf);
  const leftNow = now.filter((draw) => !partner.has(draw));
  const [lastOld, lastNow] = [[...leftOld][0], leftNow[0]];
  if (leftOld.size === 1 && leftNow.length === 1 && lastOld && lastNow) {
    partner.set(lastNow, lastOld);
    leftOld.delete(lastOld);
  }
  const pairs = now.flatMap((draw): [Settings, Settings][] => {
    const before = partner.get(draw);
    return before ? [[before, draw]] : [];
  });
  const places = pairs.map(([before]) => old.indexOf(before));
  return {
    pairs,
    added: now.length - pairs.length,
    removed: leftOld.size,
    isReordered: places.some((place, index) => index > 0 && place < (places[index - 1] ?? 0)),
  };
}

export function settingDifferences(
  oldSettings: Settings,
  newSettings: Settings,
  oldFiles: NamedFiles,
  newFiles: NamedFiles,
): Differences {
  const files = new Set<string>();
  const left: Effort = { wordPairs: MOST_WORD_PAIRS_IN_A_STEP };
  const hashOf = (name: string, inputs: NamedFiles) => own(inputs, name) ?? HASH_IN_NAME.exec(name)?.[0];
  const isInput = (name: unknown) =>
    typeof name === "string" && (Object.hasOwn(oldFiles, name) || Object.hasOwn(newFiles, name));

  function filesApart(field: string, old: string[], now: string[]): Pending[] {
    for (const name of [...old, ...now]) files.add(name);
    const isKnown = (name: string) => Boolean(hashOf(name, oldFiles) && hashOf(name, newFiles));
    const contentsOf = (names: string[], others: string[], inputs: NamedFiles) =>
      names.map((name) => (others.includes(name) && !isKnown(name) ? name : (hashOf(name, inputs) ?? name)));
    const [before, after] = [contentsOf(old, now, oldFiles), contentsOf(now, old, newFiles)];
    const [added, removed] = [onlyIn(after, before).length, onlyIn(before, after).length];
    if (added || removed) return [ready(countDifference("files", field, added, removed))];
    return before.every((hash, index) => hash === after[index]) ? [] : [ready(orderDifference(field))];
  }

  function listsApart(place: Place, field: string, old: unknown[], now: unknown[]): Pending[] {
    const all = [...old, ...now];
    if (all.every(isInput)) return filesApart(field, old as string[], now as string[]);
    if (all.every(isScalar) && !all.some(isProse)) {
      const [before, after] = [old.map(canonicalJson), now.map(canonicalJson)];
      const [added, removed] = [onlyIn(after, before), onlyIn(before, after)];
      const plain = (item: string) => String(JSON.parse(item));
      const looksTheSame = onlyIn(added.map(plain), removed.map(plain)).length < added.length;
      const shown = (items: string[]) => runEach(looksTheSame ? items : items.map(plain));
      if (added.length || removed.length)
        return [pending(field, () => addedAndRemoved(field, shown(added), shown(removed), "value"))];
      return before.every((item, index) => item === after[index]) ? [] : [ready(orderDifference(field))];
    }
    const [before, after] = [old.map(canonicalJson), now.map(canonicalJson)];
    const [added, removed] = [onlyIn(after, before).length, onlyIn(before, after).length];
    const changedPlaces = before.filter((item, index) => item !== after[index]).length;
    if (added + removed === 0) return changedPlaces ? [ready(orderDifference(field))] : [];
    if (old.length === now.length && changedPlaces === added)
      return old.flatMap((item, index) => apart([...place, String(index)], item, now[index]));
    return [ready(countDifference("entries", field, added, removed))];
  }

  function drawsApart(old: Settings[], now: Settings[]): Pending[] {
    const { pairs, added, removed, isReordered } = pairDraws(old, now);
    const isOne = old.length <= 1 && now.length <= 1;
    const nameIn = (draw: Settings) => {
      const place = outputOf(draw) ?? `draw ${now.indexOf(draw) + 1}`;
      return (key: string) => `${DRAW_FIELDS[key] ?? key}${isOne ? "" : ` of ${place}`}`;
    };
    return [
      ...pairs.flatMap(([before, draw]) => {
        const nameOf = nameIn(draw);
        return keysOf(before, draw)
          .filter((key) => key !== "output")
          .flatMap((key) => {
            const [then, since] = [own(before, key) ?? [], own(draw, key) ?? []];
            return key === REFERENCES && isNames(then) && isNames(since)
              ? filesApart(nameOf(namedAs(then, since, before, draw)), then, since)
              : apart([key], own(before, key), own(draw, key), nameOf(key));
          });
      }),
      ...(added || removed ? [ready(countDifference("entries", DRAWS, added, removed))] : []),
      ...(isReordered ? [ready(orderDifference(DRAWS))] : []),
    ];
  }

  function apart(place: Place, old: unknown, now: unknown, field = clipped(place.join("."))): Pending[] {
    if (old === now) return [];
    if (isProse(old) && isProse(now)) return [pending(field, () => proseDifference(field, old, now, left))];
    const isEither = (isKind: (value: unknown) => boolean) =>
      (isKind(old) && (isKind(now) || now === undefined)) || (isKind(now) && old === undefined);
    const isEmptyBesideNothing =
      Object.keys(Object(old ?? now)).length === 0 && (old === undefined || now === undefined);
    if (isEmptyBesideNothing || !(isEither(isObject) || isEither(Array.isArray)))
      return [ready(valueDifference(field, old, now))];
    if (isEither(isObject)) {
      const [before, after] = [(old ?? {}) as Settings, (now ?? {}) as Settings];
      return keysOf(before, after).flatMap((key) =>
        apart([...place, key], own(before, key), own(after, key), clipped(`${field}.${key}`)),
      );
    }
    const [before, after] = [(old ?? []) as unknown[], (now ?? []) as unknown[]];
    const isDraws = place.length === 1 && place[0] === DRAWS && [...before, ...after].every(isObject);
    return isDraws ? drawsApart(before as Settings[], after as Settings[]) : listsApart(place, field, before, after);
  }

  const list = keysOf(oldSettings, newSettings).flatMap((key) =>
    apart([key], own(oldSettings, key), own(newSettings, key)),
  );
  return { list, files };
}

const keysOf = (a: Settings, b: Settings) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
