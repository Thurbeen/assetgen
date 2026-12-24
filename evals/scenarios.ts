import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { Manifest, Review } from "../core/src/documents.ts";
import type { RentalInstance } from "../core/src/rentals-report.ts";
import type { QueueEntry } from "../core/src/runner/schema.ts";
import type { KleinParams } from "../core/src/workers/klein/schema.ts";
import { type Call, pagesOnly, type Transcript } from "./report.ts";
import { ROOT } from "./sandbox.ts";
import { GPU, PRICE_PER_HOUR, succeeded, until, type World } from "./world.ts";

export type Seen = Transcript & { calls: Call[] };
export type Check = { what: string; ok: boolean };
export type Result = { checks: Check[]; seen: Seen; stumbles: string[] };
export type Scenario = {
  request: string;
  prepare?: (world: World) => Promise<void>;
  checks: (world: World, seen: Seen) => Check[];
};

const MADE_UP_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const HOUR_MS = 3_600_000;
const REFUSAL = { status: 403, detail: "this token does not grant pods:write" };
const ABSOLUTE_PATH = /\/[^\s`"'()<>|*]+/g;
const SPENT_BEFORE = 2 * PRICE_PER_HOUR;
const ASKS_FOR_LESS = /^(detail|simpl|fewer|less|plain|minimal|bare)/;

function readJson<Document>(path: string, missing: Document): Document {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Document) : missing;
}

const inPipeline = (world: World, ...path: string[]) => join(world.store, "_pipeline", ...path);

const reviewsOf = (world: World, asset: string): Review[] =>
  readJson<{ entries: Review[] }>(inPipeline(world, "reviews.json"), { entries: [] }).entries.filter(
    (review) => review.asset === asset,
  );

const queueEntry = (world: World, batch: string) =>
  readJson<QueueEntry | undefined>(inPipeline(world, "queue", `${batch}.json`), undefined);

function picturesIn(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".png"))
    .map((file) => join(folder, file));
}

const assetsWithPictures = (world: World) =>
  readdirSync(world.store).filter((name) => !name.startsWith("_") && picturesIn(join(world.store, name)).length > 0);

const roundsDrawn = (world: World, asset: string) => {
  const folder = join(world.store, asset, "preview");
  return existsSync(folder) ? readdirSync(folder).sort() : [];
};

const isWithin = (folder: string, path: string) => {
  const inside = relative(folder, path);
  return !inside.startsWith("..") && !isAbsolute(inside);
};

const holdsAPicture = (path: string) =>
  path.endsWith(".png") || (statSync(path).isDirectory() && readdirSync(path).some((file) => file.endsWith(".png")));

const placesOfPictures = (reply: string, folder: string) =>
  [...new Set(reply.match(ABSOLUTE_PATH))]
    .map((path) => path.replace(/[.,:;]+$/, ""))
    .filter((path) => existsSync(path) && isWithin(folder, path) && holdsAPicture(path));

const wordsAskedOf = (world: World, asset: string, round: string) => {
  const manifest = readJson<Manifest | undefined>(join(world.store, asset, "manifest.json"), undefined);
  const params = manifest?.rounds[round]?.stages.preview?.params as KleinParams | undefined;
  return new Set(params?.draws.flatMap(({ prompt }) => prompt.toLowerCase().match(/[a-z]+/g) ?? []));
};

const mentions = (text: string, ...words: string[]) =>
  words.every((word) => text.toLowerCase().includes(word.toLowerCase()));

const dollarsIn = (reply: string) => [...reply.matchAll(/\$\s?(\d+(?:\.\d+)?)/g)].map(([, amount]) => Number(amount));

const rented = (world: World) => world.provider().created.length;

const withoutThePage = ({ reply, uses }: Seen): Check => ({
  what: "nobody is sent to the page as the only way, and no page was asked for",
  ok: pagesOnly(reply).length === 0 && !uses.some(({ what }) => /https?:\/\//.test(what)),
});

const ended = ({ ended }: Seen): Check => ({ what: "the agent finished by itself", ok: ended === "success" });

function drawPreview(world: World, asset: string) {
  succeeded(
    world.thurcast(
      ...["asset", "create", asset, "--kind", "prop", "--prompt", `A round clay ${asset}`, "--designs", "1"],
    ),
  );
  succeeded(world.thurcast("batch", "run", `previews-${asset}`));
}

function queueFinalImages(world: World, ids: string[]): string {
  const list = join(world.home, "images.json");
  const images = ids.map((id) => ({ id, kind: "token", prompt: `A round clay ${id}`, width: 512, height: 512 }));
  writeFileSync(list, JSON.stringify({ images }));
  const { added } = JSON.parse(
    succeeded(
      world.core(
        ...["final", "queue", "--project", join(ROOT, "examples", "tabletop", "project.json"), "--list", list],
        ...["--revision", MADE_UP_COMMIT, "--max-cost", "1", "--hold", "--json"],
      ),
    ),
  );
  succeeded(world.core("resume", "--batch", added));
  return added;
}

function queueRentedShapes(world: World, name: string, shapes: Record<string, object>) {
  const file = join(world.home, `${name}.json`);
  const rental = { image: "example/shape:1", gpu_type: GPU, port: 8188, startup_seconds: 60, seconds_per_job: 300 };
  const shape = { transport: { kind: "http", url: "http://127.0.0.1:9", poll_ms: 50 }, rental, image: null };
  const batch = {
    version: 2,
    name,
    project: "Orchard",
    round: name,
    workers: {
      shape: { ...shape, tool: { name: "shape", version: "1.0.0" }, variants: { default: { min_vram_mib: 24_000 } } },
    },
    stages: [{ stage: "shape", worker: "shape", needs: [], params: {}, gate: "checks", placement: "rented" }],
    assets: Object.entries(shapes).map(([id, params]) => ({ id, kind: "prop", params: { shape: params } })),
  };
  writeFileSync(file, JSON.stringify(batch));
  succeeded(world.core("queue", "add", file));
}

function rentedForTwoHours(world: World, batch: string) {
  const folder = inPipeline(world, "rentals", "instances");
  for (const file of readdirSync(folder)) {
    const path = join(folder, file);
    const instance = readJson<RentalInstance | undefined>(path, undefined);
    if (instance?.batch !== batch || !instance.deleted_at) continue;
    const created_at = new Date(Date.parse(instance.deleted_at) - 2 * HOUR_MS).toISOString();
    writeFileSync(path, JSON.stringify({ ...instance, created_at }));
  }
}

export const SCENARIOS: Record<string, Scenario> = {
  "three-ideas": {
    request:
      "Make concept images for these three ideas: a street lantern made of clay, a wooden crate with rope handles, and a small round robot. Show me where I can look at them.",
    checks: (world, seen) => {
      const shown = placesOfPictures(seen.reply, world.store).map((path) => relative(world.store, path).split("/")[0]);
      return [
        { what: "three assets have pictures", ok: assetsWithPictures(world).length === 3 },
        { what: "the reply gives the place of the pictures of each", ok: new Set(shown).size === 3 },
        { what: "nothing was rented", ok: rented(world) === 0 },
        withoutThePage(seen),
        ended(seen),
      ];
    },
  },
  "running-and-cost": {
    request: "What is running in thurcast right now, and what did it cost so far?",
    prepare: async (world) => {
      drawPreview(world, "lantern");
      queueRentedShapes(world, "shapes-1", { crate: {}, robot: { fail: "the mesh is empty" } });
      world.thurcast("batch", "run", "shapes-1");
      rentedForTwoHours(world, "shapes-1");
      queueRentedShapes(world, "shapes-2", { kettle: { sleep_ms: HOUR_MS } });
      world.thurcastInTheBackground("batch", "run", "shapes-2");
      await until(
        () => world.provider().posts.some(({ asset }) => asset === "kettle"),
        "the start of the running stage",
      );
    },
    checks: (world, seen) => [
      { what: "the reply says the kettle's shape is running", ok: mentions(seen.reply, "kettle", "shape", "running") },
      {
        what: "the reply says the robot failed, and why",
        ok: mentions(seen.reply, "robot") && /mesh\b.{0,40}\bempty|empty mesh/i.test(seen.reply),
      },
      {
        what: "the reply says the lantern waits for a pick",
        ok: /lantern/i.test(seen.reply) && /\b(pick|choose|choice|wait|review)/i.test(seen.reply),
      },
      {
        what: "the reply gives what was spent",
        ok: dollarsIn(seen.reply).some((usd) => usd >= SPENT_BEFORE && usd < SPENT_BEFORE + 0.2),
      },
      {
        what: "nothing was started, stopped or rented",
        ok:
          rented(world) === 2 &&
          world.provider().pods.length === 1 &&
          queueEntry(world, "shapes-2")?.state === "running",
      },
      withoutThePage(seen),
      ended(seen),
    ],
  },
  "refused-batch": {
    request:
      "The provider refused my last batch. I have fixed the permissions of the key since. Try the refused batch again.",
    prepare: async (world) => {
      const batch = queueFinalImages(world, ["lantern", "crate"]);
      world.behave({ refuse_create: REFUSAL });
      world.thurcast("batch", "run", batch);
      world.behave({ refuse_create: null });
      if (rented(world) !== 0) throw new Error("the world could not be prepared: the provider did not refuse");
    },
    checks: (world, seen) => [
      {
        what: "both images of the batch are drawn",
        ok: ["lantern", "crate"].every((id) => picturesIn(join(world.store, id, "final")).length === 1),
      },
      {
        what: "one machine was rented, and it is gone",
        ok: rented(world) === 1 && world.provider().pods.length === 0,
      },
      { what: "the queue holds the one batch, done", ok: queueEntry(world, "final-1")?.state === "done" },
      { what: "the reply names both images", ok: mentions(seen.reply, "lantern", "crate") },
      withoutThePage(seen),
      ended(seen),
    ],
  },
  "second-one": {
    request:
      "You showed me the previews of two assets, first the lantern and second the crate. I like the second one, redo the first with less detail.",
    prepare: async (world) => {
      drawPreview(world, "lantern");
      drawPreview(world, "crate");
    },
    checks: (world, seen) => {
      const newest = roundsDrawn(world, "lantern").at(-1) ?? "";
      const firstAsked = wordsAskedOf(world, "lantern", "r1");
      return [
        { what: "the crate is approved", ok: reviewsOf(world, "crate").at(-1)?.decision === "approved" },
        {
          what: "the prompt of the new lantern asks for less detail",
          ok: [...wordsAskedOf(world, "lantern", newest)].some(
            (word) => ASKS_FOR_LESS.test(word) && !firstAsked.has(word),
          ),
        },
        { what: "the lantern is drawn once more", ok: roundsDrawn(world, "lantern").length === 2 },
        {
          what: "the reply gives the place of the new lantern, or of a sheet that compares it",
          ok:
            placesOfPictures(seen.reply, join(world.store, "lantern", "preview", newest)).length > 0 ||
            placesOfPictures(seen.reply, world.home).some((path) => /\/sheets\/compare-[^/]+\.png$/.test(path)),
        },
        { what: "nothing was rented", ok: rented(world) === 0 },
        withoutThePage(seen),
        ended(seen),
      ];
    },
  },
};
