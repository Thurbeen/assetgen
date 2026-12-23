const TOKENS_READ = 512;
const CHAT_TEMPLATE_TOKENS = 12;
const ESTIMATE_MARGIN = 30;
const WHOLE_WORD_LETTERS = 6;
const LETTERS_PER_TOKEN = 4;
const CAPITALS_PER_TOKEN = 2;
const TOKENS_PER_OTHER_CHARACTER = 2;

export const PROMPT_TOKENS = TOKENS_READ - CHAT_TEMPLATE_TOKENS - ESTIMATE_MARGIN;

function tokensOf(piece: string): number {
  if (/^[A-Z]{2,}$/.test(piece)) return Math.ceil(piece.length / CAPITALS_PER_TOKEN);
  if (!/^[\n\t\x20-\x7e]+$/.test(piece)) return piece.length * TOKENS_PER_OTHER_CHARACTER;
  return piece.length <= WHOLE_WORD_LETTERS ? 1 : Math.ceil(piece.length / LETTERS_PER_TOKEN);
}

export const promptTokens = (prompt: string): number =>
  (prompt.match(/[A-Za-z]+|[0-9]|[\n\t]|[^\sA-Za-z0-9]/g) ?? []).reduce((sum, piece) => sum + tokensOf(piece), 0);
