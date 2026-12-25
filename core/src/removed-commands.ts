import { NAME } from "./compat.ts";

const REMOVED_NOUNS: Record<string, string> = {
  pipeline: `the saved pipeline is gone: an asset's steps are what ran, see ${NAME} asset steps and ${NAME} board show`,
};

export const removedNoun = (noun = ""): string | undefined =>
  Object.hasOwn(REMOVED_NOUNS, noun) ? REMOVED_NOUNS[noun] : undefined;
