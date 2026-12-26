import { decidedBy } from "./decided-by.ts";
import { Refusal } from "./runner/queue.ts";

export const SESSION_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u;
export const SESSION_NAME_RULE =
  "--session takes a name of up to 60 letters, digits, spaces, dots, dashes or underscores";

export type Said = { by: string; words?: string };

export type Caller = {
  agentTask: string | undefined;
  fleetTask: string | undefined;
  session: string | undefined;
  words: string | undefined;
  isTyped: boolean;
};

const trimmed = (text: string | undefined) => text?.trim() || undefined;

function namedBy({ agentTask, fleetTask, session: given }: Caller): string {
  const session = trimmed(given);
  if (!session) return decidedBy(agentTask);
  return decidedBy(fleetTask ? `Fleet Task ${fleetTask}, session ${session}` : `session ${session}`);
}

export function decidedInTheChat(caller: Caller, command: string): Said {
  if (caller.fleetTask) return saidByThePerson(caller, command);
  if (!trimmed(caller.session) && !caller.isTyped) throw withoutTheChat(command);
  return asGiven(caller);
}

const withoutTheChat = (command: string) =>
  new Refusal(`${command} needs --session NAME: the chat in which the person decided; nothing changed`);

function asGiven(caller: Caller): Said {
  const words = trimmed(caller.words);
  return { by: namedBy(caller), ...(words ? { words } : {}) };
}

export function saidByThePerson(caller: Caller, command: string): Required<Said> {
  if (!trimmed(caller.session) && (caller.fleetTask || !caller.isTyped)) throw withoutTheChat(command);
  const words = trimmed(caller.words);
  if (!words) throw new Refusal(`${command} needs --words "what the person said"; nothing changed`);
  return { by: namedBy(caller), words };
}

const A_FLEET_TASK = /^Fleet Task /;

export const isAFleetTask = (agentTask: string | undefined): boolean => A_FLEET_TASK.test(agentTask ?? "");

export function inThePersonsName(said: Said | undefined, agentTask: string | undefined): string {
  if (said) return said.by;
  if (isAFleetTask(agentTask))
    throw new Refusal(
      'a Fleet Task records a decision of the person only with the thurcast command, --session NAME and --words "what the person said"; nothing changed',
    );
  return decidedBy(agentTask);
}

export const decidedByThePerson = (caller: Caller, command: string): Said =>
  caller.fleetTask ? saidByThePerson(caller, command) : asGiven(caller);
