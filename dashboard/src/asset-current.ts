import { ContractError } from "../../core/src/contract.ts";
import {
  changingCurrent,
  followNewest,
  keepVersion,
  keptBy,
  keptVersion,
  sessionNamed,
} from "../../core/src/current-version.ts";
import { decidedBy, OWNER } from "../../core/src/decided-by.ts";
import { loadManifest } from "../../core/src/runner/plan.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import { versionLine, type VersionState } from "../../core/src/version-line.ts";
import type { Input, Scope } from "./api.ts";
import { assetLine } from "./asset-line.ts";
import { versionNumber } from "./asset-versions.ts";
import type { Command } from "./cli.ts";
import { wrongUsage } from "./input.ts";
import { decidedByThePersonIn } from "./chat-decisions.ts";
import { recordWords, wordsLost, type WordsNotRecorded } from "./stated.ts";
import type { Said } from "../../core/src/said.ts";
import { refuseUnlessTyped } from "./person-commands.ts";
import { byAPerson } from "./regenerate.ts";
import { Refused } from "./review.ts";
import { commandIn, storeOf } from "./scope.ts";

type Asked = { asset: string; version: number | "newest"; session?: string; said?: Said };

export type CurrentChange = {
  asset: string;
  current: number | null;
  was: number | null;
  was_kept: boolean;
  follows_newest: boolean;
  changed: boolean;
  kept_at: string | null;
  newer: number[];
  state: VersionState | null;
  by: string;
  back: string | null;
} & WordsNotRecorded;

const listed = (versions: number[]) => new Intl.ListFormat("en-GB").format(versions.map(String));
const named = (versions: number[]) => `${versions.length === 1 ? "Version" : "Versions"} ${listed(versions)}`;

function refuseWithoutAResult(asset: string, version: number, isMade: boolean, withResult: number[]): never {
  const one = withResult.length === 1;
  if (withResult.length === 0) throw new Refusal(`no version of ${asset} has a result yet; nothing changed`);
  throw new Refusal(
    isMade
      ? `Version ${version} of ${asset} has no result: ${named(withResult)} ${one ? "has" : "have"} one; nothing changed`
      : `${asset} has no Version ${version}: ${named(withResult)} ${one ? "has" : "have"} a result; nothing changed`,
  );
}

function change(scope: Scope, { asset, version: wanted, session, said }: Asked): CurrentChange {
  const store = storeOf(scope);
  const { versions, current: was } = assetLine(scope, asset);
  const kept = keptVersion(store, asset);
  const by = said?.by ?? decidedBy(sessionNamed(session));
  const withResult = versions.filter(({ results }) => results.length > 0).map(({ version }) => version);
  const isTheSame = wanted === "newest" ? kept === undefined : kept?.version === wanted;
  if (wanted === "newest") {
    if (!isTheSame) followNewest(store, asset, { was, by });
  } else {
    if (was === null || !withResult.includes(wanted))
      refuseWithoutAResult(
        asset,
        wanted,
        versions.some(({ version }) => version === wanted),
        withResult,
      );
    if (!isTheSame)
      keepVersion(store, asset, {
        version: wanted,
        ...(session === undefined ? { kept_by: said?.by ?? OWNER } : { kept_by: OWNER, session }),
        was,
      });
  }
  const { current, versions: after } = isTheSame ? { current: was, versions } : assetLine(scope, asset);
  const written = said && !isTheSame ? recordWords(store, said, "asset current", [asset]) : {};
  const before = kept ? String(kept.version) : "--newest";
  return {
    asset,
    current,
    was,
    was_kept: kept !== undefined,
    follows_newest: wanted === "newest",
    changed: !isTheSame,
    kept_at: keptVersion(store, asset)?.kept_at ?? null,
    newer: versions.map(({ version }) => version).filter((version) => current !== null && version > current),
    state: after.find(({ version }) => version === current)?.state ?? null,
    by: isTheSame && kept ? keptBy(kept) : by,
    ...written,
    back: isTheSame ? null : commandIn(scope, `asset current ${asset} ${before}`),
  };
}

async function changeCurrent(scope: Scope, asked: Asked): Promise<CurrentChange> {
  try {
    return await changingCurrent(storeOf(scope), () => change(scope, asked));
  } catch (error) {
    if (error instanceof Refusal || error instanceof ContractError) throw new Refused(409, error.message);
    throw error;
  }
}

function wantedIn(version: unknown, newest: boolean): Asked["version"] {
  const number = versionNumber(version);
  if ((number === undefined) !== newest) return wrongUsage("give the number of a version, or newest, and not both");
  return number ?? "newest";
}

export const currentOnThePage = byAPerson("asset-current", async (scope, _who, body) => {
  const { asset, version, newest } = (body ?? {}) as Input;
  if (typeof asset !== "string" || !asset) return wrongUsage("asset must be the name of an asset");
  return changeCurrent(scope, { asset, version: wantedIn(version, newest === true) });
});

export function currentBeside({ config }: Scope, asset: string): { current_version: number | null } {
  const manifest = loadManifest(config.store, asset);
  return {
    current_version: manifest ? versionLine(manifest, [], undefined, keptVersion(config.store, asset)).current : null,
  };
}

function headLine({ current, was, was_kept, follows_newest, changed }: CurrentChange): string {
  if (current === null) return "no version has a result yet";
  if (!changed) return `Version ${current} is current already${follows_newest ? ", as the newest" : ""}.`;
  if (current === was)
    return follows_newest
      ? `Version ${current} is current, and a newer one will take its place.`
      : `Version ${current} stays current, also when a newer one is made.`;
  if (follows_newest) return `Version ${current}, the newest, is current (was Version ${was}).`;
  return `Version ${current} is current (was Version ${was}${was_kept ? "" : ", the newest"}).`;
}

function changeLines(change: CurrentChange): string {
  const { asset, current, newer, state, back } = change;
  const stays = newer.length ? `${named(newer)} ${newer.length === 1 ? "stays" : "stay"}. ` : "";
  return [
    `${asset}: ${headLine(change)}`,
    `${stays}Nothing was approved, deleted or run.`,
    ...(state === null ? [] : [`Version ${current} is ${state}${state === "approved" ? "" : ", not approved"}.`]),
    ...wordsLost(change),
    ...(back === null ? [] : [`Back: ${back}`]),
  ].join("\n");
}

export const CURRENT_COMMAND: Record<string, Command> = {
  "asset current": {
    usage: "asset current ASSET [N]",
    help: "keep Version N of ASSET as the current one, which the lists, the review page, the sheets and the next steps use, or with --newest follow the newest version that has a result again. The later versions stay with their files, a queued batch keeps its inputs, and nothing is approved, deleted or run. It is the person's decision: typed by a person in a terminal, or with --session NAME once the person said so in the chat, and recorded as theirs through that session; a Fleet Task needs --session NAME and --words TEXT, the words of the person",
    run: (call) => {
      const {
        args: [asset = "", version],
        values,
        scope,
      } = call;
      const wanted = wantedIn(version, values.newest ?? false);
      const session = values.session?.trim();
      const isInATask = Boolean(scope().env.FLEET_TASK);
      const isTypedAlone = !isInATask && !session;
      if (isTypedAlone) refuseUnlessTyped(scope(), undefined, "; an agent adds --session NAME once the person said so");
      const decided = decidedByThePersonIn(call, "asset current");
      const said = isTypedAlone ? { ...decided, by: OWNER } : decided;
      const named = isInATask || !session ? {} : { session };
      return changeCurrent(scope(), { asset, version: wanted, said, ...named });
    },
    line: changeLines,
  },
};
