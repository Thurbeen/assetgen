export const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  Boolean(target.closest("textarea, select, input:not([type=checkbox], [type=range])"));
