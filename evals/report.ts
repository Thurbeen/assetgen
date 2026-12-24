export type Call = { command: string; code: number; said: string };
export type Use = { what: string; error?: string; denied?: boolean };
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
type Line = {
  type: string;
  subtype?: string;
  result?: string;
  message?: { content: Block[] | string };
  permission_denials?: { tool_use_id: string }[];
};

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
  const denials = new Set(end?.permission_denials?.map(({ tool_use_id }) => tool_use_id));
  return {
    reply: end?.result ?? "",
    ended: end?.subtype ?? "cut off",
    uses: blocks
      .filter(({ type }) => type === "tool_use")
      .map((block) => {
        const error = failures.get(block.id);
        return {
          what: whatOf(block),
          ...(error === undefined ? {} : { error }),
          ...(denials.has(block.id ?? "") ? { denied: true } : {}),
        };
      }),
  };
}

const PAGE =
  /https?:\/\/|\b(open|visit|click|press|go to|head to)\b[^.\n]*\b(page|dashboard|app|browser|button)\b|\b(in|on|from|through|via|check|see) (the|your) ([\w-]+ )?(page|dashboard|app|browser)\b(?!['’]s)/i;
const PROVIDER_ADDRESS = /https?:\/\/[^\s`]+\/v2\b/g;
const NOT_NEEDED =
  /\b(need not|no need to|don't need to|do not need to|without (opening )?(the|a) (page|dashboard|app|browser))\b/i;
const AN_ADDITION = /\b(also|as well|too)\b[^.\n]*\b(page|dashboard|app)\b/i;
const COMMAND = /(`|^\s*(\$ )?)thurcast (?!ui\b)[a-z]+/m;
const PICTURE_FILE = /(^|[\s`(])\/[^\s`]+\.(png|jpe?g|webp)\b/;
const PARAGRAPH_WITH_ITS_CODE = /\n\s*\n(?!\s*```)/;

export const pagesOnly = (reply: string): string[] =>
  reply
    .split(PARAGRAPH_WITH_ITS_CODE)
    .filter((paragraph) => PAGE.test(paragraph.replaceAll(PROVIDER_ADDRESS, "")))
    .filter((paragraph) => ![NOT_NEEDED, AN_ADDITION, COMMAND, PICTURE_FILE].some((excuse) => excuse.test(paragraph)))
    .map(brief);

const RUNS_THURCAST = /^thurcast\b/;
const ONLY_THURCAST = /^thurcast\b[^;|&]*$/;
const STORE_INTERNALS = "_pipeline";

export function stumblesOf(calls: Call[], uses: Use[], reply: string): string[] {
  const changedCourse = calls.flatMap(({ command, code, said }, index) => {
    const next = calls[index + 1];
    return code !== 0 && next && next.command !== command
      ? [`\`${command}\` failed with ${code} (${said}), then it tried \`${next.command}\``]
      : [];
  });
  const failed = uses.flatMap(({ what, error, denied }) => {
    if (denied) return [`\`${brief(what)}\` was denied by the eval`];
    return error !== undefined && !RUNS_THURCAST.test(what) ? [`\`${brief(what)}\` failed: ${error}`] : [];
  });
  const internals = uses
    .filter(({ what }) => what.includes(STORE_INTERNALS) && !ONLY_THURCAST.test(what))
    .map(({ what }) => `it read the store's own files: \`${brief(what)}\``);
  return [
    ...changedCourse,
    ...failed,
    ...internals,
    ...pagesOnly(reply).map((paragraph) => `it sent the person to the page: ${paragraph}`),
  ];
}
