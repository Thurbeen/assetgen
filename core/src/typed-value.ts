const isWrittenAs = (parsed: unknown, text: string) => typeof parsed !== "string" && JSON.stringify(parsed) === text;

export function typedValue(text: string, asTyped: () => boolean = () => false): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return isWrittenAs(parsed, text) || !asTyped() ? parsed : text;
  } catch {
    return text;
  }
}
