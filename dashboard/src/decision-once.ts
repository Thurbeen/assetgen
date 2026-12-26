const answers = new Map<string, Promise<unknown>>();

export function decideOnce(store: string, click: string | string[] | undefined, decide: () => Promise<unknown>) {
  if (typeof click !== "string") return decide();
  const key = JSON.stringify([store, click]);
  const known = answers.get(key);
  if (known) return known;
  const answer = decide();
  answers.set(key, answer);
  answer.catch(() => answers.delete(key));
  return answer;
}
