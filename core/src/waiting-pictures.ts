import { askedOfAPerson, type AskedOfAPerson } from "./asked-steps.ts";
import type { LeftOut } from "./approve-list.ts";
import { overwrittenIn } from "./runner/review-log.ts";
import { needsAPick } from "./needs-a-pick.ts";
import { whatChangedOnDisk } from "./files-as-made.ts";
import { goesOnWith, recordGoOns } from "./go-on.ts";
import { Refusal } from "./runner/queue.ts";
import type { GoOn } from "./schema/go-on.ts";

const waitingPictures = (store: string): AskedOfAPerson[] =>
  askedOfAPerson(store).filter(({ group }) => group === "2d");

export type GoOnAsked = { assets: string[]; kind?: string; words: string; by: string };

function whyNotToGoOn(
  store: string,
  { asset, stage, record, void: voided, ...at }: AskedOfAPerson,
): string | undefined {
  const changed = whatChangedOnDisk(store, asset, record.outputs);
  if (changed) return `${asset} cannot go on with its picture: ${changed}`;
  if (voided) return `${asset} cannot go on with its picture: ${voided}. Approve it or redo it`;
  if (needsAPick({ stage, outputs: record.outputs })) return `${asset} has several designs: the person picks one first`;
  if (goesOnWith(store, { asset, stage, round: at.round }, record)) return `${asset} goes on with its picture already`;
  return undefined;
}

export type GoesOn = { entries: GoOn[]; left_out: string[]; not_recorded: LeftOut[] };

export async function goOn(store: string, { assets, kind, words, by }: GoOnAsked): Promise<GoesOn> {
  const left_out: string[] = [];
  const { entries, lost } = await recordGoOns(store, () => {
    const waiting = waitingPictures(store);
    const without = assets.find((asset) => !waiting.some((each) => each.asset === asset));
    if (without) throw new Refusal(`no picture of ${without} waits for a decision; nothing changed`);
    const asked = waiting.filter((each) => (kind === undefined ? assets.includes(each.asset) : each.kind === kind));
    if (asked.length === 0) throw new Refusal(`no picture of a ${kind} waits for a decision; nothing changed`);
    const judged = asked.map((picture) => ({ picture, why: whyNotToGoOn(store, picture) }));
    const refused = judged.flatMap(({ why }) => why ?? []);
    if (refused.length && (kind === undefined || refused.length === judged.length))
      throw new Refusal(`${refused.join("; ")}; nothing changed`);
    left_out.push(...refused);
    return judged
      .filter(({ why }) => why === undefined)
      .map(({ picture: { asset, round, stage, record } }) => ({
        ...{ asset, round, stage, outputs: { ...record.outputs } },
        ...{ words, by },
      }));
  });
  const reason = overwrittenIn("go-on.json");
  return { entries, left_out, not_recorded: lost.map(({ asset }) => ({ asset, reason })) };
}
