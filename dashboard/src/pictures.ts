import { resolve } from "node:path";
import { fileIn, placeOf } from "../../core/src/bulk.ts";
import type { AssetSteps, StepFile } from "../../core/src/steps.ts";
import type { ROUTES } from "./api.ts";
import type { Config } from "./config.ts";
import { reportOf, type steps, type workflow } from "./steps.ts";

export const absolute = (config: Config, path: string) => resolve(fileIn(config.store, path));

type LocatedFile = StepFile & { file?: string };

const located =
  (config: Config) =>
  (output: StepFile): LocatedFile =>
    output.path && placeOf(config.store, output.path) !== "missing"
      ? { ...output, file: absolute(config, output.path) }
      : output;

type Assets = ReturnType<typeof steps>["assets"];

function locatedAssets(config: Config, assets: Assets) {
  const locate = located(config);
  return assets.map((asset) => ({
    ...asset,
    previews: asset.previews?.map((round) => ({ ...round, designs: round.designs.map(locate) })),
    runs: asset.runs.map((run) => ({
      ...run,
      steps: run.steps.map((step) => ({
        ...step,
        inputs: step.inputs.map(locate),
        outputs: step.outputs.map(locate),
        ...(step.progress ? { progress: { ...step.progress, samples: step.progress.samples.map(locate) } } : {}),
      })),
    })),
  }));
}

export const locatedSteps = (config: Config, report: ReturnType<typeof steps>) => ({
  ...report,
  assets: locatedAssets(config, report.assets),
});

export type LocatedSteps = ReturnType<typeof locatedSteps>;

type LocatedRun = LocatedSteps["assets"][number]["runs"][number];

const firstLine = (text: string) => text.trim().split("\n")[0];

const standingOf = (run: LocatedRun) =>
  run.refusal ??
  run.steps
    .map(({ label, chip, error }) => `${label} ${chip.replaceAll("-", " ")}${error ? ` (${firstLine(error)})` : ""}`)
    .join(", ") + (run.stop ? `; stopped: ${run.stop}` : "");

export function stepLines({ assets }: Pick<LocatedSteps, "assets">): string {
  return assets
    .flatMap((asset) => {
      const outputs = asset.runs.flatMap((run) => run.steps.flatMap((step) => step.outputs));
      const files = [...(asset.previews ?? []).flatMap((round) => round.designs), ...outputs]
        .filter((output) => output.media === "image")
        .flatMap(({ file }) => file ?? []);
      return [
        `${asset.id}  ${asset.kind}`,
        ...asset.runs.map((run) => `  ${run.batch}  ${run.round}  ${standingOf(run)}`),
        ...[...new Set(files)].map((file) => `  ${file}`),
      ];
    })
    .join("\n");
}

type Timeline = ReturnType<(typeof ROUTES)["GET /api/asset"]>;

export function locatedTimeline(config: Config, timeline: Timeline, { assets }: ReturnType<typeof steps>) {
  const [drawn] = locatedAssets(
    config,
    assets.filter(({ id }) => id === timeline.asset),
  );
  return {
    ...timeline,
    runs: drawn?.runs ?? [],
    previews: drawn?.previews ?? [],
    rounds: timeline.rounds.map((round) => ({
      ...round,
      images: round.images.map((image) => ({ ...image, file: absolute(config, image.path) })),
    })),
  };
}

export function timelineLines({ asset, kind, runs, previews, rounds }: ReturnType<typeof locatedTimeline>): string {
  const drawn = stepLines({ assets: [{ id: asset, kind, runs, previews }] }).split("\n");
  const views = rounds.flatMap((round) => round.images.map(({ file }) => `  ${file}`));
  return [...new Set([...drawn, ...views])].join("\n");
}

type Gates = ReturnType<typeof workflow>["gates"];
type Position = Gates[number]["waiting"][number];

function picturesWaiting(config: Config, assets: AssetSteps[], { asset, batch, stage }: Position) {
  const run = assets.find(({ id }) => id === asset)?.runs.find((candidate) => candidate.batch === batch);
  const step = run?.steps.find((candidate) => candidate.kind === "stage" && candidate.stage === stage);
  return (step?.outputs ?? []).filter(({ media }) => media === "image").map(located(config));
}

export function picturedGates(config: Config, gates: Gates) {
  const { assets } = gates.some(({ waiting }) => waiting.length) ? reportOf(config) : { assets: [] };
  return gates.map((gate) => ({
    ...gate,
    waiting: gate.waiting.map((position) => ({ ...position, pictures: picturesWaiting(config, assets, position) })),
  }));
}

export const gateLines = (gates: ReturnType<typeof picturedGates>): string =>
  gates
    .flatMap(({ id, waiting }) => [
      `${id}: ${waiting.map(({ asset }) => asset).join(", ") || "none waiting"}`,
      ...waiting.flatMap(({ asset, pictures }) =>
        pictures.map(({ path, file }) => `  ${asset}  ${file ?? `${path} is missing`}`),
      ),
    ])
    .join("\n");
