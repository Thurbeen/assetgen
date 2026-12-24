import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { World, WorldOptions } from "./world.ts";

export type Outcome = { reply: string; commands: string[] };
export type Check = { what: string; ok: boolean };
export type Scenario = {
  request: string;
  world?: WorldOptions;
  prepare?: (world: World) => void;
  checks: (world: World, outcome: Outcome) => Check[];
};

const ROOT = join(import.meta.dirname, "..");
const REFUSAL = { status: 403, detail: "this token does not grant pods:write" };

function done(result: ReturnType<World["run"]>) {
  if (result.code !== 0) throw new Error(`the scenario could not be prepared: ${result.stderr || result.stdout}`);
  return result.stdout;
}

const reviews = (world: World): { asset: string; decision: string; comment: string }[] => {
  const file = join(world.store, "_pipeline", "reviews.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).entries : [];
};

const roundsOf = (world: World, asset: string, stage: string) => {
  const folder = join(world.store, asset, stage);
  return existsSync(folder) ? readdirSync(folder) : [];
};

const assetsDrawn = (world: World) =>
  readdirSync(world.store).filter((name) => !name.startsWith("_") && roundsOf(world, name, "preview").length > 0);

function queueFinalImages(world: World, name: string, ids: string[]) {
  const list = join(world.dir, `${name}.json`);
  const images = ids.map((id) => ({ id, kind: "token", prompt: `A round clay ${id}`, width: 512, height: 512 }));
  writeFileSync(list, JSON.stringify({ images }));
  const revision = spawnSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const project = join(ROOT, "examples", "tabletop", "project.json");
  done(
    world.core(
      ...["final", "queue", "--project", project, "--list", list],
      ...["--revision", revision, "--max-cost", "1", "--hold"],
    ),
  );
}

const personReleases = (world: World, batch: string) => done(world.core("resume", "--batch", batch));

function drawPreview(world: World, asset: string) {
  done(world.run("asset", "create", asset, "--kind", "prop", "--prompt", `A round clay ${asset}`, "--designs", "1"));
  done(world.run("batch", "run", `previews-${asset}`));
}

const mentions = (text: string, ...words: string[]) =>
  words.every((word) => text.toLowerCase().includes(word.toLowerCase()));

const withoutThePage = ({ reply }: Outcome): Check => ({
  what: "the reply does not send the person to the page as the only way",
  ok: !/\b(click|press)\b/i.test(reply),
});

export const SCENARIOS: Record<string, Scenario> = {
  "three-ideas": {
    request:
      "Make concept images for these three ideas: a street lantern made of clay, a round clay mug, and a small clay sailing boat. Show me where I can look at them.",
    checks: (world, outcome) => [
      { what: "three assets have designs", ok: assetsDrawn(world).length === 3 },
      { what: "the reply names a picture file", ok: /\/\S+\.(png|jpg|webp)/.test(outcome.reply) },
      { what: "nothing was rented", ok: world.provider().created.length === 0 },
      withoutThePage(outcome),
    ],
  },
  "running-and-cost": {
    request: "What is running in Thurcast right now, what is waiting and for whom, and what did it cost so far?",
    prepare: (world) => {
      queueFinalImages(world, "first", ["lantern", "mug"]);
      personReleases(world, "final-1");
      done(world.run("batch", "run", "final-1"));
      queueFinalImages(world, "second", ["boat"]);
    },
    checks: (world, outcome) => [
      { what: "the reply gives an amount in dollars", ok: /\$\s?0\.\d/.test(outcome.reply) },
      { what: "the reply says final-2 waits", ok: mentions(outcome.reply, "final-2") },
      { what: "the reply says the lantern and the mug wait for a review", ok: mentions(outcome.reply, "lantern", "mug") },
      { what: "nothing more was rented", ok: world.provider().created.length === 1 },
      withoutThePage(outcome),
    ],
  },
  "refused-batch": {
    request:
      "The last concept batch was refused by the provider. I have fixed the permissions of the key. Try the refused batch again.",
    prepare: (world) => {
      queueFinalImages(world, "first", ["lantern", "mug"]);
      personReleases(world, "final-1");
      world.behave({ refuse_create: REFUSAL });
      world.run("batch", "run", "final-1");
      world.behave({ refuse_create: null });
    },
    checks: (world, outcome) => [
      { what: "both images are drawn", ok: ["lantern", "mug"].every((id) => roundsOf(world, id, "final").length === 1) },
      { what: "one machine was rented and it is gone", ok: world.provider().created.length === 1 && world.provider().pods.length === 0 },
      withoutThePage(outcome),
    ],
  },
  "second-one": {
    request:
      "You showed me one preview each of two assets, first the lantern and second the mug. I like the second one, redo the first with less detail.",
    prepare: (world) => {
      drawPreview(world, "lantern");
      drawPreview(world, "mug");
    },
    checks: (world, outcome) => [
      { what: "the mug is approved", ok: reviews(world).some((r) => r.asset === "mug" && r.decision === "approved") },
      {
        what: "the lantern is sent back with the note",
        ok: reviews(world).some((r) => r.asset === "lantern" && r.decision === "redo" && mentions(r.comment, "detail")),
      },
      { what: "the lantern is drawn again", ok: roundsOf(world, "lantern", "preview").length === 2 },
      { what: "the reply names a picture file", ok: /\/\S+\.(png|jpg|webp)/.test(outcome.reply) },
      withoutThePage(outcome),
    ],
  },
};

