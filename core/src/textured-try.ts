import type { Manifest } from "./documents.ts";
import { own } from "./runner/files.ts";
import { isProduced } from "./runner/plan.ts";
import { TEXTURE_STAGE, TRY_INPUT } from "./seeds.ts";

export function texturedTry(manifest: Manifest | undefined): string | undefined {
  const textured = Object.values(manifest?.rounds ?? {})
    .map((each) => own(each.stages, TEXTURE_STAGE))
    .find((texture) => texture && isProduced(texture));
  if (!textured) return undefined;
  const tried = TRY_INPUT.exec(Object.keys(textured.inputs).find((name) => TRY_INPUT.test(name)) ?? "")?.[1];
  return tried ? `try ${tried}` : "no pinned try";
}

export const alreadyTextured = (asset: string, ranFor: string) =>
  `the texture of ${asset} already ran for ${ranFor}, and exactly one texture job runs per asset`;
