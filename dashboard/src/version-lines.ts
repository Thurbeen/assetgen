import { PRODUCT } from "./step-facts.ts";
import type {
  AssetStepsReport,
  Comparison,
  ComparedStep,
  StepFacts,
  StepPair,
  VersionHeading,
} from "./asset-versions.ts";
import type { Sheet } from "./sheet.ts";

export const NOT_RECORDED = "not recorded";
const REVISION_LENGTH = 7;
const MIB_PER_GB = 1024;
const SECONDS_PER_MINUTE = 60;
export const LONGEST_VALUE = 80;

export const orMissing = (what: string, value: string | null) => value ?? `${what} ${NOT_RECORDED}`;
export const joined = (...parts: string[]) => parts.join(" · ");

function modelLine({ model: { name, repository, revision } }: ComparedStep): string {
  const known = name ?? repository?.split("/").at(-1) ?? null;
  return joined(orMissing("model", known), orMissing("revision", revision?.slice(0, REVISION_LENGTH) ?? null));
}

type GpuFacts = Pick<StepFacts["where"], "cpu" | "gpu" | "gpu_count" | "gpu_memory_mib">;

export function gpuText({ cpu, gpu, gpu_count, gpu_memory_mib }: GpuFacts): string {
  if (cpu) return "CPU";
  if (gpu === null && gpu_memory_mib === null) return `GPU ${NOT_RECORDED}`;
  const memory = gpu_memory_mib === null ? null : `${Math.round(gpu_memory_mib / MIB_PER_GB)} GB`;
  const count = gpu_count !== null && gpu_count > 1 ? `${gpu_count} × ` : "";
  return joined(`${count}${orMissing("GPU", gpu)}`, orMissing("GPU memory", memory));
}

function placeLine({ where }: ComparedStep): string {
  const places = { rented: "Rented", "this-computer": "This computer" };
  return joined(orMissing("place", where.place && places[where.place]), gpuText(where));
}

export function secondsText(seconds: number): string {
  if (seconds < SECONDS_PER_MINUTE) return `${Number(seconds.toFixed(1))} s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / SECONDS_PER_MINUTE)} min ${String(whole % SECONDS_PER_MINUTE).padStart(2, "0")} s`;
}

export function costText(cost: number): string {
  if (cost === 0) return "nothing billed";
  return `$${cost.toFixed(cost < 0.01 ? 4 : 2)}`;
}

const timeText = (seconds: number | null) => orMissing("time", seconds === null ? null : secondsText(seconds));
const billText = (cost: number | null) => orMissing("cost", cost === null ? null : costText(cost));

const factLines = (step: StepFacts): string[] =>
  step.made_outside
    ? [
        `made outside ${PRODUCT}: cannot be repeated`,
        joined(
          `made with${step.made_outside.with === null ? ":" : ""} ${step.made_outside.with ?? NOT_RECORDED}`,
          step.made_outside.licence === null ? `licence ${NOT_RECORDED}` : `licence ${step.made_outside.licence}`,
        ),
      ]
    : [modelLine(step), placeLine(step), joined(timeText(step.seconds), billText(step.cost))];

const keptText = (step: StepFacts) => (step.kept ? `, kept from Version ${step.kept.version}` : "");

const stepBlock = (step: StepFacts): string =>
  [
    `${step.label}  ${step.state}${keptText(step)}`,
    ...factLines(step),
    ...(step.error ? [`failed: ${step.error.trim().split("\n")[0]}`] : []),
  ].join("\n  ");

function totalOf(what: string, missing: number, steps: number, known: string): string {
  if (missing === 0) return known;
  const gap = `${what} ${NOT_RECORDED} for ${missing} of ${steps} steps`;
  return missing === steps ? gap : `${known}, ${gap}`;
}

function totalsLine({ version, totals }: VersionHeading): string {
  const { steps, seconds, cost, without_seconds, without_cost } = totals;
  return `Version ${version} ran ${steps} ${steps === 1 ? "step" : "steps"}: ${joined(
    totalOf("time", without_seconds, steps, secondsText(seconds)),
    totalOf("cost", without_cost, steps, costText(cost)),
  )}`;
}

export function assetStepsLines({ asset, versions, version, steps }: AssetStepsReport): string {
  const chosen = versions.find((each) => each.version === version);
  if (!chosen) return `${asset}: nothing has run for it yet`;
  const others = versions.filter((each) => each !== chosen).map(({ title }) => `also ${title}`);
  return [[`${asset} · ${chosen.title}`, ...others].join("\n"), ...steps.map(stepBlock), totalsLine(chosen)].join(
    "\n\n",
  );
}

export const arrow = (old: string, now: string) => `${old} → ${now}`;

export function valueText(value: unknown): string {
  if (value === undefined) return "not set";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > LONGEST_VALUE ? `${text.slice(0, LONGEST_VALUE)}…` : text;
}

function pairLines({ a, b, same_record, same_settings, changed }: StepPair, versions: [number, number]): string[] {
  if (!a || !b) return [`only in Version ${a ? versions[0] : versions[1]}`];
  if (same_record) return [`kept from Version ${(b.kept ?? a.kept)?.version ?? versions[0]}`];
  return [
    ...(b.kept ? [`kept from Version ${b.kept.version}`] : []),
    ...(same_settings ? ["same settings"] : []),
    ...(same_settings === null ? [`settings ${NOT_RECORDED}`] : []),
    ...changed.settings.map(({ text }) => text),
    ...(changed.model ? [`model: ${arrow(modelLine(a), modelLine(b))}`] : []),
    ...(changed.place ? [`place: ${arrow(placeLine(a), placeLine(b))}`] : []),
    joined(
      changed.seconds ? arrow(timeText(a.seconds), timeText(b.seconds)) : timeText(b.seconds),
      changed.cost ? arrow(billText(a.cost), billText(b.cost)) : billText(b.cost),
    ),
  ];
}

export type ComparisonWithSheet = Comparison & { sheet: Sheet | null; no_sheet?: string };

const comparedTitle = ({ from, title, preview }: Comparison["a"]) =>
  `  ${from === undefined ? "" : `${from} · `}${title}${preview ? `  preview ${preview}` : ""}`;

export const comparisonLines = ({ asset, a, b, steps, not_compared, sheet, no_sheet }: ComparisonWithSheet): string =>
  [
    [asset, ...[a, b].map(comparedTitle)].join("\n"),
    ...(not_compared ? [`not compared: ${not_compared}`] : []),
    ...(not_compared ? [] : steps).map((pair) => [pair.label, ...pairLines(pair, [a.version, b.version])].join("\n  ")),
    [totalsLine(a), totalsLine(b), sheet ? `sheet  ${sheet.sheet}` : `no sheet: ${no_sheet}`].join("\n"),
  ].join("\n\n");
