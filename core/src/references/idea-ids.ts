import { Refusal } from "../runner/queue.ts";
import type { Reference } from "../schema/references.ts";

type Named = Pick<Reference, "id" | "title">;

const SHORTEST = 4;

function shortIdOf(ideas: Named[], id: string): string {
  const others = ideas.filter((idea) => idea.id !== id);
  let length = SHORTEST;
  while (length < id.length && others.some((other) => other.id.startsWith(id.slice(0, length)))) length += 1;
  return id.slice(0, length);
}

export const shortIdeaIds = (ideas: Named[]): Map<string, string> =>
  new Map(ideas.map(({ id }) => [id, shortIdOf(ideas, id)]));

export function fullIdeaId(ideas: Named[], given: string): string {
  if (given.length < SHORTEST || ideas.some(({ id }) => id === given)) return given;
  const matches = ideas.filter(({ id }) => id.startsWith(given));
  if (matches.length > 1) {
    const listed = matches.map(({ id, title }) => `${shortIdOf(ideas, id)}  ${title}`);
    throw new Refusal(`${given} names ${matches.length} ideas, give more of its characters: ${listed.join("; ")}`, {
      code: "ambiguous",
    });
  }
  return matches[0]?.id ?? given;
}
