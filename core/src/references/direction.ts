import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import type { ProjectConfig } from "../project/schema.ts";
import { canonicalJson } from "../runner/key.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { PIPELINE } from "../runner/pipeline-folder.ts";
import { Refusal } from "../runner/queue.ts";
import { DirectionRules, Directions, type DirectionVersion, type Reference } from "../schema/references.ts";
import { readJson } from "../store.ts";
import { promptTokens } from "../workers/klein/length.ts";
import { changingStyle, readLibrary } from "./library.ts";

const DIRECTION_TOKENS = 190;

export const DIRECTION_FILE = `${PIPELINE}/direction.json`;

export function readDirections(store: string): DirectionVersion[] {
  const path = join(store, DIRECTION_FILE);
  return existsSync(path) ? parse(Directions, readJson(path), path).versions : [];
}

export const inForce = (versions: DirectionVersion[]) => versions.findLast(({ state }) => state === "confirmed");

export const waiting = (versions: DirectionVersion[]) =>
  versions.at(-1)?.state === "proposed" ? versions.at(-1) : undefined;

export type DirectionShown = Pick<DirectionVersion, "version"> & Pick<DirectionRules, "style">;

export function directionShown(store: string): DirectionShown | null {
  const confirmed = inForce(readDirections(store));
  return confirmed ? { version: confirmed.version, style: confirmed.rules.style } : null;
}

export const directionLine = (shown: DirectionShown | null): string =>
  shown
    ? `direction ${shown.version} is in force: ${shown.style.trim().replaceAll(/\s+/g, " ")}`
    : "no direction is confirmed";

const save = (store: string, versions: DirectionVersion[]) =>
  writeJsonAtomic(
    join(store, DIRECTION_FILE),
    parse(Directions, { version: 1, versions } satisfies Directions, DIRECTION_FILE),
  );

const pinsIn = (library: Reference[]) =>
  library
    .filter(({ pinned }) => pinned)
    .flatMap(({ id, picture }) => (picture ? [{ id, sha256: picture.sha256 }] : []));

export const pinsChangedSince = (direction: DirectionVersion, library: Reference[]) =>
  canonicalJson(direction.references) !== canonicalJson(pinsIn(library));

export const tokensOver = (rules: DirectionRules) => promptTokens(rulesText(rules)) - DIRECTION_TOKENS;

export const proposeDirection = (store: string, asked: unknown, by: string): Promise<DirectionVersion> =>
  changingStyle(store, () => {
    const rules = parse(DirectionRules, asked, "the direction");
    const over = tokensOver(rules);
    if (over > 0)
      throw new Refusal(`the direction is about ${over} words or signs too long for the image model: shorten it`, {
        code: "too-long",
      });
    const versions = readDirections(store).map((earlier) =>
      earlier.state === "proposed" ? { ...earlier, state: "replaced" as const } : earlier,
    );
    const proposed: DirectionVersion = {
      version: versions.length + 1,
      state: "proposed",
      rules,
      references: pinsIn(readLibrary(store)),
      proposed_by: by,
      proposed_at: new Date().toISOString(),
    };
    save(store, [...versions, proposed]);
    return proposed;
  });

export const decideDirection = (
  store: string,
  version: number,
  state: "confirmed" | "dismissed",
  by: string,
): Promise<DirectionVersion> =>
  changingStyle(store, () => {
    const versions = readDirections(store);
    const proposed = waiting(versions);
    if (!proposed || proposed.version !== version)
      throw new Refusal(`direction ${version} does not wait for a decision: read the direction again`);
    if (state === "confirmed" && pinsChangedSince(proposed, readLibrary(store)))
      throw new Refusal("the pinned entries changed since this direction was proposed: propose it again");
    const decided = { ...proposed, state, decided_by: by, decided_at: new Date().toISOString() };
    save(store, [...versions.slice(0, -1), decided]);
    return decided;
  });

const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

export const rulesText = ({ style, palette, do: wanted, dont }: DirectionRules): string =>
  [
    sentence(style),
    palette.length ? `Palette: ${palette.map(({ name, hex }) => `${name} ${hex}`).join(", ")}.` : "",
    ...wanted.map(sentence),
    dont.length ? `Never: ${dont.map((rule) => rule.trim().replace(/[.!?]$/, "")).join("; ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");

const REDRAW = "Redraw this subject alone. Keep its design and proportions.";
const REDRAW_IN_ITS_COLOURS = "Redraw this subject alone. Keep its design, its colours and its proportions.";

export type StyleInForce = { style: string; editStyle: string; direction?: number };

export function styleInForce(project: ProjectConfig, confirmed: DirectionVersion | undefined): StyleInForce {
  if (!confirmed) return { style: project.style.concept, editStyle: project.style.edit };
  const text = rulesText(confirmed.rules);
  return { style: text, editStyle: `${REDRAW} ${text}`, direction: confirmed.version };
}

export function styleAroundASubject(project: ProjectConfig, confirmed: DirectionVersion | undefined): StyleInForce {
  if (!confirmed) return styleInForce(project, confirmed);
  const text = rulesText({ ...confirmed.rules, palette: [] });
  return { style: text, editStyle: `${REDRAW_IN_ITS_COLOURS} ${text}`, direction: confirmed.version };
}
