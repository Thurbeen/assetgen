import { resolve } from "node:path";
import { fileIn, placeOf } from "../../core/src/bulk.ts";
import { recordedSteps } from "../../core/src/recorded-steps.ts";
import { type AssetSteps, inTheOrderTheyRan, type StepFile } from "../../core/src/steps.ts";
import type { ROUTES } from "./api.ts";
import type { Config } from "./config.ts";
import { IMAGE_REVIEW } from "./inbox.ts";
import type { Waiting } from "./standing.ts";
import type { Status } from "./status.ts";
import { factsLine } from "./step-facts.ts";
import { type steps, withGivenNames } from "./steps.ts";

export const absolute = (config: Config, path: string) => resolve(fileIn(config.store, path));

type LocatedFile = StepFile & { file?: string };

export const located =
  (config: Config) =>
  <File extends StepFile>(output: File): File & LocatedFile =>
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
    .map(
      ({ label, chip, error, notAsked }) =>
        `${label} ${notAsked ? [notAsked.why, notAsked.because, notAsked.next].filter(Boolean).join(": ") : chip.replaceAll("-", " ")}${error ? ` (${firstLine(error)})` : ""}`,
    )
    .join(", ") + (run.stop ? `; stopped: ${run.stop}` : "");

export function stepLines(
  { assets }: Pick<LocatedSteps, "assets">,
  factsOf: (run: LocatedRun) => string[] = () => [],
): string {
  return assets
    .flatMap((asset) => {
      const outputs = asset.runs.flatMap((run) => run.steps.flatMap((step) => step.outputs));
      const files = [...(asset.previews ?? []).flatMap((round) => round.designs), ...outputs]
        .filter((output) => output.media === "image")
        .flatMap(({ file }) => file ?? []);
      return [
        `${asset.id}  ${asset.kind}`,
        ...asset.runs.flatMap((run) => [`  ${run.title ?? run.batch}  ${standingOf(run)}`, ...factsOf(run)]),
        ...[...new Set(files)].map((file) => `  ${file}`),
      ];
    })
    .join("\n");
}

const factLines = ({ steps }: LocatedRun) =>
  steps.filter(({ kind, job_key }) => kind === "stage" && job_key !== undefined).map(factsLine);

type Timeline = ReturnType<(typeof ROUTES)["GET /api/asset"]>;

export function locatedTimeline(config: Config, timeline: Timeline, { assets }: ReturnType<typeof steps>) {
  const [drawn] = locatedAssets(
    config,
    assets.filter(({ id }) => id === timeline.asset),
  );
  return {
    ...timeline,
    runs: (drawn?.runs ?? []).map((run) => ({ ...run, steps: inTheOrderTheyRan(run.steps) })),
    previews: drawn?.previews ?? [],
    rounds: timeline.rounds.map((round) => ({
      ...round,
      images: round.images.map((image) => ({ ...image, file: absolute(config, image.path) })),
    })),
    models: timeline.models.map((model) => ({ ...model, file: absolute(config, model.path) })),
  };
}

export function timelineLines({
  asset,
  kind,
  runs,
  previews,
  rounds,
  models,
}: ReturnType<typeof locatedTimeline>): string {
  const drawn = stepLines({ assets: [{ id: asset, kind, runs, previews }] }, factLines).split("\n");
  const files = [
    ...rounds.flatMap(({ images }) => images.map(({ file }) => `  ${file}`)),
    ...models.map(
      ({ file, animations }) => `  ${file}${animations.length ? `  animations: ${animations.join(", ")}` : ""}`,
    ),
  ];
  return [...drawn, ...[...new Set(files)].filter((line) => !drawn.includes(line))].join("\n");
}

type WaitingAsset = Waiting & { asset: string };

const isAtAStep = (waiting: Waiting): waiting is WaitingAsset => waiting.asset !== undefined;

function decidedWithIt(assets: AssetSteps[], { asset, batch, stage }: WaitingAsset) {
  const run = assets.find(({ id }) => id === asset)?.runs.find((candidate) => candidate.batch === batch);
  return run?.steps.find((step) => step.kind === "gate" && step.stage === stage && step.decidesToo)?.decidesToo ?? [];
}

function picturesWaiting(config: Config, assets: AssetSteps[], { asset, batch, stage }: WaitingAsset) {
  const run = assets.find(({ id }) => id === asset)?.runs.find((candidate) => candidate.batch === batch);
  const step = run?.steps.find((candidate) => candidate.kind === "stage" && candidate.stage === stage);
  return (step?.outputs ?? []).filter(({ media }) => media === "image").map(located(config));
}

export function gatesWaiting(config: Config, { waiting }: Pick<Status, "waiting">) {
  const atSteps = Map.groupBy(waiting.filter(isAtAStep), ({ stage = IMAGE_REVIEW }) => stage);
  const { assets } = atSteps.size ? withGivenNames(config) : { assets: [] };
  const recorded = recordedSteps(assets);
  const labels = new Map(recorded.map(({ name, label }) => [name, label]));
  const inOrder = new Set([...recorded.map(({ name }) => name), ...atSteps.keys()]);
  const waitingAt = [...inOrder].flatMap((stage) => {
    const decisions = atSteps.get(stage);
    return decisions ? [{ stage, decisions }] : [];
  });
  return waitingAt.map(({ stage, decisions }) => ({
    id: stage,
    label: labels.get(stage) ?? stage,
    stages: [stage],
    waiting: decisions.map((each) => ({
      ...each,
      pictures: picturesWaiting(config, assets, each),
      decides_too: decidedWithIt(assets, each),
    })),
  }));
}

export const gateLines = (gates: ReturnType<typeof gatesWaiting>): string =>
  gates
    .flatMap(({ id, waiting }) => [
      `${id}: ${waiting.map(({ asset }) => asset).join(", ")}`,
      ...waiting.flatMap(({ asset, pictures, decides_too }) => [
        ...pictures.map(({ path, file }) => `  ${asset}  ${file ?? `${path} is missing`}`),
        ...decides_too.map(
          ({ approves, stage, round, void: why }) =>
            `  ${asset}  approving ${id} also ${approves ? "approves" : "settles"} ${stage} of ${round}${why ? ` (${why})` : ""}`,
        ),
      ]),
    ])
    .join("\n") || "no step waits for a decision";
