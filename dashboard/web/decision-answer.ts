const ANSWER_LIMIT_MS = 30_000;
const ANOTHER_IS_RECORDED = 503;

export class AnotherIsRecorded extends Error {}

export async function unlessAnotherIsRecorded<Answer>(send: () => Promise<Answer>): Promise<Answer> {
  const answer = await send();
  if (answer instanceof Response && answer.status === ANOTHER_IS_RECORDED) throw new AnotherIsRecorded();
  return answer;
}

export function untilAnswered<Answer>(
  send: () => Promise<Answer>,
  unanswered: (sendAgain: () => void, broken?: unknown) => void,
) {
  return new Promise<Answer>((resolve) => {
    let latest = 0;
    let answered = false;
    const attempt = () => {
      const mine = ++latest;
      const missed = (broken?: unknown) => {
        clearTimeout(limit);
        if (!answered && mine === latest) unanswered(attempt, broken);
      };
      const limit = setTimeout(missed, ANSWER_LIMIT_MS);
      send().then((answer) => {
        clearTimeout(limit);
        answered = true;
        resolve(answer);
      }, missed);
    };
    attempt();
  });
}
