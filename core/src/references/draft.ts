import { GENERIC_PROJECT } from "../project/generic.ts";
import type { ProjectConfig } from "../project/schema.ts";
import { type DirectionRules, LIMITS, type Reference } from "../schema/references.ts";
import { mainColours } from "./colours.ts";
import { inForce, readDirections, tokensOver } from "./direction.ts";
import { readLibrary, referencePath } from "./library.ts";

const FEWEST_COLOURS = 3;

const lendsPalette = ({ pinned, takes }: Reference) => pinned && takes.includes("palette");

const wholeWords = (text: string, most: number) =>
  text.length <= most ? text : text.slice(0, text.lastIndexOf(" ", most)).slice(0, most);

function shortEnough(rules: DirectionRules, fewestColours: number): DirectionRules {
  if (tokensOver(rules) <= 0) return rules;
  const { style, palette } = rules;
  if (palette.length > fewestColours) return shortEnough({ ...rules, palette: palette.slice(0, -1) }, fewestColours);
  const shorter = wholeWords(style, style.length - 1);
  return shorter ? shortEnough({ ...rules, style: shorter }, fewestColours) : rules;
}

export async function draftDirection(store: string, project: ProjectConfig): Promise<DirectionRules> {
  const stills = readLibrary(store)
    .filter(lendsPalette)
    .flatMap(({ picture }) => picture?.stills.slice(0, 1) ?? []);
  const current = inForce(readDirections(store))?.rules;
  const sampled = await mainColours(stills.map(({ file }) => referencePath(store, file)));
  const draft = {
    style: wholeWords((current?.style ?? project.style.concept).trim() || GENERIC_PROJECT.style.concept, LIMITS.style),
    palette: sampled.length ? sampled : (current?.palette ?? []),
    do: current?.do ?? [],
    dont: current?.dont ?? [],
  };
  return shortEnough(draft, current ? 0 : FEWEST_COLOURS);
}
