import { attachedTo, isSameOrigin, type Origin, saveAttached } from "../../core/src/attached.ts";
import { changingAlone } from "../../core/src/changing-alone.ts";
import { ContractError } from "../../core/src/contract.ts";
import { OWNER } from "../../core/src/decided-by.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import type { Said } from "../../core/src/said.ts";
import type { Input, Scope } from "./api.ts";
import { named, refuseWithoutAResult } from "./asset-current.ts";
import { madeUnder } from "./asset-line.ts";
import { versionNumber } from "./asset-versions.ts";
import { personsDecisionIn } from "./chat-decisions.ts";
import type { Command } from "./cli.ts";
import { wrongUsage } from "./input.ts";
import { byAPerson } from "./regenerate.ts";
import { Refused } from "./review.ts";
import { commandIn, storeOf } from "./scope.ts";
import { recordWords, wordsLost, type WordsNotRecorded } from "./stated.ts";

type Link = { asset: string; from: string; version: number | undefined };
type Attached = { asset: string; from: string; attached: number[]; already: number[]; back: string | null };
type Detached = { asset: string; from: string; detached: number[] };

async function changeAttached<Result>(scope: Scope, change: (store: string) => Result): Promise<Result> {
  const store = storeOf(scope);
  try {
    return await changingAlone(store, "attached", () => change(store));
  } catch (error) {
    if (error instanceof Refusal || error instanceof ContractError) throw new Refused(409, error.message);
    throw error;
  }
}

function versionsToAttach(scope: Scope, { from, version }: Link): number[] {
  const entries = madeUnder(scope, from);
  const withResult = entries.filter(({ results }) => results.length > 0).map((entry) => entry.version);
  if (version === undefined && withResult.length) return withResult;
  if (version !== undefined && withResult.includes(version)) return [version];
  return refuseWithoutAResult(
    from,
    version ?? 0,
    entries.some((entry) => entry.version === version),
    withResult,
  );
}

const attach = (scope: Scope, link: Link, reason: string, said: Said): Promise<Attached & WordsNotRecorded> =>
  changeAttached(scope, (store) => {
    const { asset, from } = link;
    if (asset === from) throw new Refusal(`${asset} cannot be attached to itself; nothing changed`);
    madeUnder(scope, asset);
    const before = attachedTo(store, asset);
    const wanted = versionsToAttach(scope, link);
    const isAttached = (version: number) => before.some(isSameOrigin({ from, version }));
    const added = wanted.filter((version) => !isAttached(version));
    const attached_at = new Date().toISOString();
    const links = added.map((version) => ({ from, version, reason, attached_at, attached_by: said.by }));
    if (added.length) saveAttached(store, asset, [...before, ...links]);
    const only = added.length === 1 ? ` ${added[0]}` : "";
    const isAllOfIt = !before.some((each) => each.from === from);
    return {
      asset,
      from,
      attached: added,
      already: wanted.filter(isAttached),
      back: added.length && (only || isAllOfIt) ? commandIn(scope, `asset detach ${asset} ${from}${only}`) : null,
      ...(added.length ? recordWords(store, said, "asset attach", [asset, from]) : {}),
    };
  });

const nameOf = ({ from, version }: Omit<Link, "asset">) =>
  version === undefined ? from : `Version ${version} of ${from}`;

const detach = (scope: Scope, link: Link, said: Said): Promise<Detached & WordsNotRecorded> =>
  changeAttached(scope, (store) => {
    const { asset, from, version } = link;
    const before = attachedTo(store, asset);
    const isNamed = (each: Origin) => each.from === from && (version === undefined || each.version === version);
    const gone = before.filter(isNamed);
    if (!gone.length) throw new Refusal(`${nameOf(link)} is not attached to ${asset}; nothing changed`);
    saveAttached(
      store,
      asset,
      before.filter((each) => !isNamed(each)),
    );
    return {
      asset,
      from,
      detached: gone.map((each) => each.version),
      ...recordWords(store, said, "asset detach", [asset, from]),
    };
  });

export const detachOnThePage = byAPerson("asset-detach", async (scope, _who, body) => {
  const { asset, from, version } = (body ?? {}) as Input;
  if (typeof asset !== "string" || !asset || typeof from !== "string" || !from)
    return wrongUsage("asset and from must be the names of assets");
  return detach(scope, { asset, from, version: versionNumber(version) }, { by: OWNER });
});

const NOTHING_ELSE = "Nothing was copied, moved or approved.";
const areNow = (versions: number[], from: string) =>
  `${named(versions)} of ${from} ${versions.length === 1 ? "is" : "are"}`;

const linkIn = ([asset = "", from = "", version]: string[]): Link => ({ asset, from, version: versionNumber(version) });

export const ATTACH_COMMANDS: Record<string, Command> = {
  "asset attach": {
    usage: "asset attach ASSET FROM-ASSET [VERSION]",
    help: "show a result that was made under the name FROM-ASSET on the line of versions of ASSET, with --reason TEXT, or without VERSION every version of it that has a result. It is a link: nothing is copied, moved or approved, it takes no version number of ASSET and is never its current version. It is the person's decision: typed by a person in a terminal, or with --session NAME once the person said so in the chat; a Fleet Task needs --session NAME and --words TEXT, the words of the person",
    run: (call) => {
      const reason = call.values.reason?.trim();
      if (!reason) return wrongUsage("asset attach needs --reason TEXT: why the result belongs to the asset");
      return attach(call.scope(), linkIn(call.args), reason, personsDecisionIn(call, "asset attach"));
    },
    line: ({ asset, from, attached, already, back, ...written }: Attached & WordsNotRecorded) =>
      [
        ...(attached.length ? [`${asset}: ${areNow(attached, from)} attached.`] : []),
        ...(already.length ? [`${asset}: ${areNow(already, from)} attached already, as before.`] : []),
        NOTHING_ELSE,
        ...wordsLost(written),
        ...(back === null ? [] : [`Back: ${back}`]),
      ].join("\n"),
  },
  "asset detach": {
    usage: "asset detach ASSET FROM-ASSET [VERSION]",
    help: "take the link of asset attach away, for VERSION of FROM-ASSET or for every one of it; FROM-ASSET and its files stay as they are. Who may do it is the same as for asset attach",
    run: (call) => detach(call.scope(), linkIn(call.args), personsDecisionIn(call, "asset detach")),
    line: ({ asset, from, detached, ...written }: Detached & WordsNotRecorded) =>
      [`${asset}: ${areNow(detached, from)} detached.`, NOTHING_ELSE, ...wordsLost(written)].join("\n"),
  },
};
