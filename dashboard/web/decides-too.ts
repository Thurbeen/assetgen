export type DecidedToo = { round: string; stage: string; approves: boolean; void?: string };

const counted = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;
const approvedAmong = (others: DecidedToo[]) => others.filter(({ approves }) => approves).length;

export const tooInFull = ({ round, stage, approves, void: why }: DecidedToo): string =>
  approves
    ? `This also approves the picture${why ? ` (${why})` : ""}.`
    : `This also settles ${stage} of ${round} without approving it${why ? ` (${why})` : ""}.`;

function verbs(others: DecidedToo[], picture: string, pictures: string): string[] {
  const approved = approvedAmong(others);
  const settled = others.length - approved;
  return [
    ...(approved ? [`approves ${counted(approved, picture, pictures)}`] : []),
    ...(settled ? [`settles ${counted(settled, "other result", "other results")}`] : []),
  ];
}

export const tooInTotal = (others: DecidedToo[]): string =>
  `This also ${verbs(others, "picture", "pictures").join(" and ")}.`;

export const tooOnATile = (others: DecidedToo[]): string =>
  approvedAmong(others) ? "+ its picture" : `+ ${others.map(({ stage }) => stage).join(", ")}`;

export function tooInShort(others: DecidedToo[], isOne: boolean): string {
  if (!others.length) return "";
  if (isOne && approvedAmong(others) === 1 && others.length === 1) return " and its picture";
  return `, which also ${verbs(others, "picture", "pictures").join(" and ")}`;
}
