import { own } from "./runner/files.ts";
import { canonicalJson } from "./runner/key.ts";
import { Refusal } from "./runner/queue.ts";
import { typedValue } from "./typed-value.ts";

export type Params = Record<string, unknown>;
export type SettingChange = { key: string; old: unknown; new: unknown; added?: string };
export type NewValue = { typed: string } | { added: string } | { value: unknown };
export type Edit = { key: string; to: NewValue };

const SEED = "seed";
const FIRST_SEED = 1;

const isObject = (value: unknown): value is Params =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const fieldsOf = (value: unknown): Params => (isObject(value) || Array.isArray(value) ? (value as Params) : {});

function placeOf(params: Params, key: string): string[] | undefined {
  if (Object.hasOwn(params, key)) return [key];
  const place = key.split(".");
  let within: unknown = params;
  for (const part of place) {
    if (!Object.hasOwn(fieldsOf(within), part)) return undefined;
    within = own(fieldsOf(within), part);
  }
  return place;
}

const valueAt = (params: Params, place: string[]): unknown =>
  place.reduce<unknown>((within, part) => own(fieldsOf(within), part), params);

function put(params: Params, place: string[], value: unknown) {
  const last = place.at(-1) as string;
  fieldsOf(valueAt(params, place.slice(0, -1)))[last] = value;
}

function keysIn(params: Params): string[] {
  return Object.entries(params).flatMap(([key, value]) => {
    const first = Array.isArray(value) ? value[0] : undefined;
    const inside = isObject(value) ? keysIn(value) : isObject(first) ? keysIn(first).map((name) => `0.${name}`) : [];
    return [key, ...inside.map((name) => `${key}.${name}`)];
  });
}

function seedPlaces(value: unknown, at: string[] = []): string[][] {
  return Object.entries(fieldsOf(value)).flatMap(([key, inside]) =>
    key === SEED && Number.isInteger(inside) ? [[...at, key]] : seedPlaces(inside, [...at, key]),
  );
}

export const seedsIn = (params: Params): number[] =>
  seedPlaces(params).map((place) => valueAt(params, place) as number);

function giveNewSeeds(params: Params, used: Set<number>): string[][] {
  const places = seedPlaces(params);
  const given = new Map<number, number>();
  let next = FIRST_SEED;
  for (const old of seedsIn(params)) {
    if (given.has(old)) continue;
    while (used.has(next)) next += 1;
    given.set(old, next);
    next += 1;
  }
  for (const place of places) put(params, place, given.get(valueAt(params, place) as number));
  return places;
}

export type StepSettings = { label: string; recorded: Params; asTyped: boolean };

function newValueOf({ label, asTyped }: StepSettings, { key, to }: Edit, old: unknown): unknown {
  if ("value" in to) return to.value;
  if ("typed" in to) return typedValue(to.typed, () => asTyped);
  if (typeof old !== "string")
    throw new Refusal(`${key} of ${label} is ${JSON.stringify(old)}, not a text: give its new value with =`);
  return old + to.added;
}

export function changed(
  step: StepSettings,
  edits: Edit[],
  usedSeeds: Set<number> | undefined,
): { params: Params; changes: SettingChange[] } {
  const params = structuredClone(step.recorded);
  const touched = new Map<string, { place: string[]; added?: string }>();
  for (const place of usedSeeds ? giveNewSeeds(params, usedSeeds) : []) touched.set(place.join("."), { place });
  for (const edit of edits) {
    const place = placeOf(params, edit.key);
    if (!place)
      throw new Refusal(
        `${step.label} has no setting ${edit.key}: it has ${keysIn(step.recorded).join(", ") || "none that is recorded"}`,
      );
    put(params, place, newValueOf(step, edit, valueAt(params, place)));
    const before = touched.get(edit.key);
    const isOnlyAdded = !before || before.added !== undefined;
    const added = "added" in edit.to && isOnlyAdded ? { added: (before?.added ?? "") + edit.to.added } : {};
    touched.set(edit.key, { place, ...added });
  }
  const changes = [...touched].flatMap(([key, { place, added }]): SettingChange[] => {
    const [old, now] = [valueAt(step.recorded, place), valueAt(params, place)];
    if (canonicalJson(old) === canonicalJson(now)) return [];
    return [{ key, old, new: now, ...(added === undefined ? {} : { added }) }];
  });
  return { params, changes };
}
