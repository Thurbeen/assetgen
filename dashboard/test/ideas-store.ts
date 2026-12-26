import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addReference } from "../../core/src/references/library.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { answer, emptyProject, fileOf, type Side } from "./command-support.ts";

type Shape = {
  ideas: number;
  groups: number;
  groupsWithSeveralIdeas: number;
  groupsWithAssets: number;
  assets: number;
  wanted: number;
  families: number;
  wantedFromIdeas: number;
};
export const BIG: Shape = {
  ideas: 120,
  groups: 86,
  groupsWithSeveralIdeas: 34,
  groupsWithAssets: 86,
  assets: 500,
  wanted: 270,
  families: 42,
  wantedFromIdeas: 60,
};
export const MOSTLY_WITHOUT_ASSETS: Shape = {
  ...BIG,
  ideas: 121,
  groups: 87,
  groupsWithSeveralIdeas: 20,
  groupsWithAssets: 17,
};

const range = (count: number) => Array.from({ length: count }, (_, n) => n);

export function drawnByHand(at: Side, asset: string) {
  mkdirSync(join(at.world.store, asset), { recursive: true });
  writeFileSync(join(at.world.store, asset, "manifest.json"), JSON.stringify({ id: asset, kind: "prop", rounds: {} }));
}

export async function bigIdeasStore(shape: Shape = BIG): Promise<Side> {
  const at = emptyProject();
  const groupOf = (n: number) => (n < shape.groups ? n : (n - shape.groups) % shape.groupsWithSeveralIdeas);
  const spread = Math.floor(shape.groups / shape.groupsWithAssets);
  const hasAssets = (group: number) => group % spread === 0 && group / spread < shape.groupsWithAssets;
  const ideasWithAssets: string[] = [];
  for (const n of range(shape.ideas)) {
    const { id } = await addReference(at.world.store, {
      title: `Harbour idea ${n}`,
      group: `Pier ${groupOf(n)}`,
      state: n % 7 ? "ready" : "draft",
      by: "owner",
      ...(n % 3 ? { bytes: await flatPng(`#${(0x204060 + n * 1311).toString(16)}`) } : { note: `Written idea ${n}` }),
    });
    if (hasAssets(groupOf(n))) ideasWithAssets.push(id);
  }
  const ideaAt = (n: number) => ideasWithAssets[n % ideasWithAssets.length] as string;
  const assets = range(shape.assets).map((n) => `harbour-crate-${n}`);
  const listed = assets.map((id) => ({ id, kind: "prop", params: {} }));
  answer(at, "batch", "add", fileOf("batch.json", batch(at.world, "harbour", listed, [stage("concept")])));
  const crowded = (n: number) => (n % 5 === 0 ? 0 : n);
  const links = assets.map((asset, n) => ({ asset, entries: [ideaAt(crowded(n))] }));
  answer(at, "asset", "link", fileOf("links.json", links), "--session", "evening chat");
  const wanted = range(shape.wanted).map((n) => ({
    name: `wanted-buoy-${n}`,
    kind: "prop",
    prompt: `Buoy ${n}`,
    entries: n < shape.wantedFromIdeas ? [ideaAt(n)] : [],
    ends_as: n % 2 ? "3d" : "2d",
    family: `Family ${n % shape.families}`,
  }));
  answer(at, "asset", "propose", fileOf("wanted.json", wanted), "--session", "evening chat");
  return at;
}
