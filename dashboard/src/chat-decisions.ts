import {
  type Approved,
  type ApproveList,
  approveListed,
  type LeftOut,
  listToApprove,
  type Selection,
  type ToApprove,
  type Undone,
  undoApprovals,
  type Progress,
} from "../../core/src/approve-list.ts";
import { NAME } from "../../core/src/compat.ts";
import { outputsAsShown } from "../../core/src/as-shown.ts";
import { OWNER } from "../../core/src/decided-by.ts";
import { designFile } from "../../core/src/designs.ts";
import { shortHashes } from "../../core/src/seen.ts";
import { type Caller, decidedByThePerson, decidedInTheChat, type Said, saidByThePerson } from "../../core/src/said.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import { type GoesOn, goOn } from "../../core/src/waiting-pictures.ts";
import type { Command } from "./cli.ts";
import { refuseUnlessTyped } from "./person-commands.ts";
import { Refused } from "./review.ts";
import { storeOf } from "./scope.ts";
import { recordWords, wordsLost, type WordsNotRecorded } from "./stated.ts";
import { status } from "./status.ts";

type Call = Parameters<Command["run"]>[0];

const isNamedBy = ({ values, scope }: Call) => Boolean(scope().env.FLEET_TASK || values.session?.trim());
const isTypedByAPerson = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

type Decided = { asset: string; round: string; stage: string; design?: number; isOwnChoice?: boolean };

export function asShown(call: Call, { design, isOwnChoice = false, ...step }: Decided): { seen?: string[] } {
  const isRequired = !isOwnChoice && (isNamedBy(call) || !isTypedByAPerson());
  const shown = outputsAsShown(storeOf(call.scope()), { ...step, seen: call.values.seen, isRequired });
  if (!shown) return {};
  const decided = Object.entries(shown).filter(([path]) => !design || path.endsWith(`/${designFile(design)}`));
  return { seen: shortHashes(decided.map(([, sha256]) => sha256)) };
}

const callerOf = ({ values: { session, words }, scope }: Call): Caller => {
  const { agentTask, env } = scope();
  return { agentTask, fleetTask: env.FLEET_TASK, session, words, isTyped: isTypedByAPerson() };
};

const heardBy =
  <Heard>(hear: (caller: Caller, command: string) => Heard) =>
  (call: Call, command: string): Heard => {
    const caller = callerOf(call);
    try {
      return hear(caller, command);
    } catch (error) {
      throw error instanceof Refusal ? new Refused(400, error.message) : error;
    }
  };

const saidIn = heardBy(saidByThePerson);
const decidedIn = heardBy(decidedInTheChat);
export const decidedByThePersonIn = heardBy(decidedByThePerson);

export function personsDecisionIn(call: Call, command: string): Said {
  if (isNamedBy(call)) return decidedByThePersonIn(call, command);
  refuseUnlessTyped(call.scope(), undefined, "; an agent adds --session NAME once the person said so");
  return { ...decidedByThePersonIn(call, command), by: OWNER };
}

const refusedAs409 = (error: unknown) => {
  throw error instanceof Refusal ? new Refused(409, error.message) : error;
};

type StillWaiting = { still_wait: number | null; still_wait_unknown?: string };
function stillWaiting({ scope }: Call): StillWaiting {
  try {
    return { still_wait: status(scope().config).waiting.length };
  } catch (error) {
    return { still_wait: null, still_wait_unknown: (error as Error).message };
  }
}
const waitNow = ({ still_wait: count, still_wait_unknown: why }: StillWaiting) =>
  why === undefined ? `${count} still wait` : `how many still wait is not known: ${why}`;

const WHAT = ["picture", "model"] as const;

function selectionOf({ args: assets, values: { kind, all } }: Call): Selection {
  const what = WHAT.find((each) => each === kind);
  const ways = [assets.length > 0, kind !== undefined, all === true].filter(Boolean).length;
  if (ways !== 1 || (kind !== undefined && !what))
    throw new Refused(400, "approve names assets, --kind picture, --kind model or --all, one of them; nothing changed");
  return { assets, ...(what ? { what } : {}) };
}

const sizeOf = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} kB` : `${(bytes / 1e6).toFixed(1)} MB`);

const TELL_EVERY = 25;
const tellOnStderr: Progress = (doing, done, total) => {
  if (total < TELL_EVERY) return;
  if (doing === "checked" && done === 1) console.error(`${total} results, this can take minutes`);
  if (done % TELL_EVERY === 0 || done === total) console.error(`${doing} ${done} of ${total}`);
};

const alsoSettled = (steps: ToApprove["settles"] = []) =>
  steps.length
    ? `, and settles ${steps.map(({ round, stage, void: why }) => `${stage} of ${round}${why ? ` (${why})` : ""}`).join(", ")} undecided`
    : "";

const named = ({ asset, version, what, picture, settles }: ToApprove) =>
  `${asset}  ${what}${version === null ? "" : ` of Version ${version}`}${picture ? " and its picture" : ""}${picture?.void ? ` (${picture.void})` : ""}${alsoSettled(settles)}`;
type NotRecorded = { not_recorded: LeftOut[] };
const notRecordedLines = (items: LeftOut[]) => items.map(({ asset, reason }) => `${asset}  ${reason}`);
const leftOutLines = (items: LeftOut[]) => items.map(({ asset, reason }) => `${asset}  left out: ${reason}`);

const listLines = ({ listed, count, approves, needs_a_choice, left_out, keeps }: ApproveList) => [
  ...approves.map((item) => `${named(item)}  --seen ${item.seen}`),
  ...needs_a_choice.map((item) => `${named(item)}  needs a choice of one design, left out`),
  ...leftOutLines(left_out),
  ...(keeps.files
    ? [
        `the approval copies ${keeps.files} ${keeps.files === 1 ? "picture" : "pictures"} (${sizeOf(keeps.bytes)}) into the project folder, and undo removes them again`,
      ]
    : []),
  `${count} to approve, nothing recorded yet. Once the person said yes to this list: the same call with --listed ${listed} instead of --dry-run`,
];

export const CHAT_DECISIONS: Record<string, Command> = {
  approve: {
    usage: "approve [ASSET...]",
    help: 'approve what waits for the person: named assets, --kind picture, --kind model or --all. --dry-run lists it with an id and records nothing; then the same call with --listed ID, --words "what the person said" and --session NAME approves that list and nothing else',
    run: (call) => {
      const { values, scope } = call;
      const selection = selectionOf(call);
      if (values["dry-run"]) return listToApprove(storeOf(scope()), selection, tellOnStderr);
      if (!values.listed)
        throw new Refused(400, "approve needs --listed ID: list first with --dry-run and show it; nothing changed");
      const said = saidIn(call, "approve");
      return {
        ...approveListed(storeOf(scope()), selection, values.listed, said, tellOnStderr),
        ...stillWaiting(call),
      };
    },
    line: (result: ApproveList | (Approved & StillWaiting)) =>
      ("approves" in result
        ? listLines(result)
        : [
            ...result.approved.map((item) => `${named(item)}  approved`),
            ...leftOutLines(result.left_out),
            ...notRecordedLines(result.not_recorded),
            ...(result.rounds_not_queued ? [`no adapter round was queued: ${result.rounds_not_queued}`] : []),
            ...result.not_copied.map(
              ({ asset, reason }) => `approved, but not copied into the project folder: ${asset}: ${reason}`,
            ),
            `${result.approved.length} approved, ${result.left_out.length} left out, ${waitNow(result)}.${result.approved.length ? ` To take it back: ${NAME} approve undo ${result.call}` : ""}`,
          ]
      ).join("\n"),
    failed: (result: ApproveList | Approved) => "not_recorded" in result && result.not_recorded.length > 0,
  },
  "approve undo": {
    usage: "approve undo CALL",
    help: "withdraw every approval of one approve call, with --session NAME, and from a Fleet Task with --words TEXT too; an approval that something was made from stays, with the reason. The pictures that the call copied into the project folder are removed when the bulk folder has the same files; the same undo again removes one that had to stay",
    run: (call) => {
      const store = storeOf(call.scope());
      const said = decidedIn(call, "approve undo");
      const undone = undoApprovals(store, call.args[0] ?? "", said.by);
      const written = recordWords(
        store,
        said,
        "approve undo",
        undone.withdrawn.map(({ asset }) => asset),
      );
      return { ...undone, ...written, ...stillWaiting(call) };
    },
    line: ({
      withdrawn,
      kept,
      refused,
      not_recorded,
      copies_removed,
      copies_left,
      ...left
    }: Undone & StillWaiting & WordsNotRecorded) =>
      [
        ...withdrawn.map(({ asset }) => `${asset}  approval withdrawn`),
        ...kept.map(({ asset, reason }) => `${asset}  still approved: ${reason}`),
        ...(refused ? [`nothing withdrawn: ${refused}`] : []),
        ...notRecordedLines(not_recorded),
        ...(copies_removed.length
          ? [
              `${copies_removed.length} copied ${copies_removed.length === 1 ? "picture" : "pictures"} removed from the project folder; the bulk folder keeps them`,
            ]
          : []),
        ...copies_left.map(({ reason }) => `the copy stays in the project folder: ${reason}`),
        ...wordsLost(left),
        waitNow(left),
      ].join("\n"),
    failed: ({ withdrawn, refused, not_recorded, copies_removed }: Undone) =>
      refused !== undefined || (withdrawn.length === 0 && copies_removed.length === 0) || not_recorded.length > 0,
  },
  "asset go-on": {
    usage: "asset go-on [ASSET...]",
    help: 'make the 3D model of these assets, or of every asset of --kind KIND, from the picture that still waits for the person, with --words "what the person said" and --session NAME. It approves nothing, and holds and money limits stay as they are; a picture drawn again waits again',
    run: async (call) => {
      const { args: assets, values } = call;
      const kind = values.kind?.trim();
      if (assets.length > 0 === Boolean(kind))
        throw new Refused(400, "asset go-on names assets, or --kind KIND, and not both; nothing changed");
      const said = saidIn(call, "asset go-on");
      return await goOn(storeOf(call.scope()), { assets, ...(kind ? { kind } : {}), ...said }).catch(refusedAs409);
    },
    line: ({ entries, left_out, not_recorded }: GoesOn) =>
      [
        ...entries.map(({ asset, round, stage }) => `${asset}  goes on with ${stage} of ${round}`),
        ...left_out.map((why) => `left out: ${why}`),
        ...notRecordedLines(not_recorded),
        ...(entries.length
          ? [`the 3D steps can run: ${NAME} batch run. The pictures still wait, and nothing is approved`]
          : []),
      ].join("\n"),
    failed: ({ not_recorded }: NotRecorded) => not_recorded.length > 0,
  },
};
