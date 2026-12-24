export type Call = { command: string; code: number; said: string };
export type Use = { what: string; error?: string };
export type Transcript = { reply: string; ended: string; uses: Use[] };

type Block = {
  type: string;
  id?: string;
  name?: string;
  input?: { command?: string };
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
};
type Line = { type: string; subtype?: string; result?: string; message?: { content: Block[] | string } };

const SHOWN_CHARACTERS = 300;

export const brief = (text: string) => {
  const oneLine = text.replaceAll(/\s+/g, " ").trim();
  return oneLine.length > SHOWN_CHARACTERS ? `${oneLine.slice(0, SHOWN_CHARACTERS)}...` : oneLine;
};

export function jsonLines<Found>(text: string): Found[] {
  return text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line) as Found];
    } catch {
      return [];
    }
  });
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("\n") : String(content ?? "");

function whatOf({ name = "", input = {} }: Block): string {
  return input.command ?? [name, ...Object.values(input).filter((value) => typeof value === "string")].join(" ");
}

export function readTranscript(text: string): Transcript {
  const lines = jsonLines<Line>(text);
  const blocks = lines.flatMap(({ message }) => (Array.isArray(message?.content) ? message.content : []));
  const failures = new Map(
    blocks.flatMap((block) => (block.is_error ? [[block.tool_use_id, brief(textOf(block.content))] as const] : [])),
  );
  const end = lines.findLast(({ type }) => type === "result");
  return {
    reply: end?.result ?? "",
    ended: end?.subtype ?? "cut off",
    uses: blocks
      .filter(({ type }) => type === "tool_use")
      .map((block) => {
        const error = failures.get(block.id);
        return { what: whatOf(block), ...(error === undefined ? {} : { error }) };
      }),
  };
}

const PAGE =
  /https?:\/\/|\b(open|visit|click|press|go to|head to)\b[^.\n]*\b(page|dashboard|app|browser|button)\b|\b(in|on|from|through|via) (the|your) ([\w-]+ )?(page|dashboard|app|browser)\b/i;
const NOT_NEEDED = /\b(need not|no need to|don't need to|do not need to|without)\b/i;
const COMMAND = /\bthurcast [a-z]+/;

export const pagesOnly = (reply: string): string[] =>
  reply
    .split(/\n\s*\n/)
    .filter((paragraph) => PAGE.test(paragraph) && !NOT_NEEDED.test(paragraph) && !COMMAND.test(paragraph))
    .map(brief);

const RUNS_THURCAST = /^thurcast\b/;
const STORE_INTERNALS = "_pipeline";

export function stumblesOf(calls: Call[], uses: Use[], reply: string): string[] {
  const changedCourse = calls.flatMap(({ command, code, said }, index) => {
    const next = calls[index + 1];
    return code !== 0 && next && next.command !== command
      ? [`\`${command}\` failed with ${code} (${said}), then it tried \`${next.command}\``]
      : [];
  });
  const denied = uses.flatMap(({ what, error }) =>
    error !== undefined && !RUNS_THURCAST.test(what) ? [`\`${brief(what)}\` was denied or failed: ${error}`] : [],
  );
  const internals = uses
    .filter(({ what }) => what.includes(STORE_INTERNALS))
    .map(({ what }) => `it read the store's own files: \`${brief(what)}\``);
  return [
    ...changedCourse,
    ...denied,
    ...internals,
    ...pagesOnly(reply).map((paragraph) => `it sent the person to the page: ${paragraph}`),
  ];
}
