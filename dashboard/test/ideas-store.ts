import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addReference } from "../../core/src/references/library.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { answer, emptyProject, fileOf, type Side } from "./command-support.ts";

export const BIG = { ideas: 120, groups: 86, assets: 500, wanted: 270, families: 42, wantedFromIdeas: 60 };

const range = (count: number) => Array.from({ length: count }, (_, n) => n);

export function drawnByHand(at: Side, asset: string) {
  mkdirSync(join(at.world.store, asset), { recursive: true });
  writeFileSync(join(at.world.store, asset, "manifest.json"), JSON.stringify({ id: asset, kind: "prop", rounds: {} }));
}

export async function bigIdeasStore(): Promise<Side> {
  const at = emptyProject();
  const ideas: string[] = [];
  for (const n of range(BIG.ideas)) {
    const { id } = await addReference(at.world.store, {
      title: `Harbour idea ${n}`,
      group: `Pier ${n % BIG.groups}`,
      state: "ready",
      by: "owner",
      ...(n % 3 ? { bytes: await flatPng(`#${(0x204060 + n * 1311).toString(16)}`) } : { note: `Written idea ${n}` }),
    });
    ideas.push(id);
  }
  const ideaAt = (n: number) => ideas[n % ideas.length] as string;
  const assets = range(BIG.assets).map((n) => `harbour-crate-${n}`);
  const listed = assets.map((id) => ({ id, kind: "prop", params: {} }));
  answer(at, "batch", "add", fileOf("batch.json", batch(at.world, "harbour", listed, [stage("concept")])));
  const crowded = (n: number) => (n % 5 === 0 ? 0 : n);
  const links = assets.map((asset, n) => ({ asset, entries: [ideaAt(crowded(n))] }));
  answer(at, "asset", "link", fileOf("links.json", links), "--session", "evening chat");
  const wanted = range(BIG.wanted).map((n) => ({
    name: `wanted-buoy-${n}`,
    kind: "prop",
    prompt: `Buoy ${n}`,
    entries: n < BIG.wantedFromIdeas ? [ideaAt(n)] : [],
    ends_as: n % 2 ? "3d" : "2d",
    family: `Family ${n % BIG.families}`,
  }));
  answer(at, "asset", "propose", fileOf("wanted.json", wanted), "--session", "evening chat");
  return at;
}
