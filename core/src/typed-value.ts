const isWrittenAs = (parsed: unknown, text: string) => typeof parsed !== "string" && JSON.stringify(parsed) === text;

export function typedValue(text: string, { asTyped = false }: { asTyped?: boolean } = {}): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return asTyped && !isWrittenAs(parsed, text) ? text : parsed;
  } catch {
    return text;
  }
}
