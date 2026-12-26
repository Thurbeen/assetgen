import type { Batch, QueueEntry } from "./schema.ts";

export const RERUN = ".rerun-";
const MODEL_ADDED = "Model added";
const MOST_NAMED = 3;

const DAY = { day: "numeric", month: "short" } as const;
const localDayFormat = new Intl.DateTimeFormat("en-GB", DAY);
const sameDayInEveryZone = new Intl.DateTimeFormat("en-GB", { ...DAY, timeZone: "UTC" });
export const dayOf = (at: string): string => localDayFormat.format(new Date(at));

type Origin = Batch["stages"][number]["origin"];

export function stepLabel(stage: string, origin?: Origin): string {
  if (origin?.made === "outside") return MODEL_ADDED;
  const words = stage.replaceAll(/[-_.]+/g, " ").trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

function stagesItIsFor({ name, stages, assets: [asset] }: Batch): Batch["stages"] {
  const last = stages.at(-1);
  const alone = `.${asset?.id}.${last?.stage}`;
  return last && (name.endsWith(alone) || name.includes(`${alone}${RERUN}`)) ? [last] : stages;
}

const and = (names: string[]) => [names.slice(0, -1).join(", "), ...names.slice(-1)].filter(Boolean).join(" and ");

export function madeTitle(batch: Batch): string {
  const steps = [...new Set(stagesItIsFor(batch).map(({ stage, origin }) => stepLabel(stage, origin)))];
  return `${steps.join(", ")} for ${named(batch.assets.map(({ id }) => id))}`;
}

const LONGEST_TITLE = 120;

const named = (assets: string[]) => (assets.length > MOST_NAMED ? `${assets.length} assets` : and(assets));

export function regenerateTitle(assets: string[], comment: string): string {
  const said = named(assets);
  const title = `${said.charAt(0).toUpperCase()}${said.slice(1)}: ${comment.trim().replaceAll(/\s+/g, " ")}`;
  return title.length > LONGEST_TITLE ? `${title.slice(0, LONGEST_TITLE - 1).trimEnd()}…` : title;
}

function* tellingApart(title: string, addedAt: string) {
  const dated = `${title}, ${sameDayInEveryZone.format(new Date(addedAt))}`;
  yield title;
  yield dated;
  for (let n = 2; ; n += 1) yield `${dated} (${n})`;
}

export type TitleOf = (batch: string) => string;

export function batchTitles(entries: QueueEntry[]): Map<string, string> {
  const names = new Set(entries.map(({ batch }) => batch.name));
  const taken = new Set<string>();
  return new Map(
    entries.map(({ batch, added_at }) => {
      for (const title of tellingApart(batch.title ?? madeTitle(batch), added_at))
        if (!taken.has(title) && (title === batch.name || !names.has(title))) {
          taken.add(title);
          return [batch.name, title];
        }
      return [batch.name, batch.name];
    }),
  );
}

export function batchNamed(entries: QueueEntry[], nameOrTitle: string): string {
  const titles = batchTitles(entries);
  if (titles.has(nameOrTitle)) return nameOrTitle;
  return [...titles].find(([, title]) => title === nameOrTitle)?.[0] ?? nameOrTitle;
}
