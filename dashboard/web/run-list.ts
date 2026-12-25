import { CHIP_LABEL, CHIP_ORDER, type ChipState, runChip } from "./states.ts";

type ListedStep = { chip: ChipState; stage: string };
type ListedRun = { state: string; steps: ListedStep[] };

const chipsOf = (runs: ListedRun[]) => runs.map((run) => runChip(run).chip);

const leadChipOf = (runs: ListedRun[]): ChipState => CHIP_ORDER.find((chip) => chipsOf(runs).includes(chip)) ?? "done";

export const needsSomeoneFirst = <Group extends { runs: ListedRun[] }>(groups: Group[]): Group[] =>
  groups
    .map((group, listed) => ({ group, listed, rank: CHIP_ORDER.indexOf(leadChipOf(group.runs)) }))
    .sort((a, b) => a.rank - b.rank || a.listed - b.listed)
    .map(({ group }) => group);

export function inTheOrderHeld<Group>(groups: Group[], held: string[], idOf: (group: Group) => string): Group[] {
  const place = (group: Group) => {
    const at = held.indexOf(idOf(group));
    return at < 0 ? held.length : at;
  };
  return groups
    .map((group, listed) => ({ group, listed, at: place(group) }))
    .sort((a, b) => a.at - b.at || a.listed - b.listed)
    .map(({ group }) => group);
}

const HEAD_COUNTED: ChipState[] = ["failed", "waiting-for-you", "running", "queued"];

export const headCounts = (runs: ListedRun[]): string =>
  HEAD_COUNTED.map((chip) => [chip, chipsOf(runs).filter((each) => each === chip).length] as const)
    .filter(([, count]) => count)
    .map(([chip, count]) => `${count} ${CHIP_LABEL[chip]}`)
    .join(" · ");
