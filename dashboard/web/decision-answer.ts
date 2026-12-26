const ANSWER_LIMIT_MS = 30_000;

export function untilAnswered<Answer>(send: () => Promise<Answer>, unanswered: (sendAgain: () => void) => void) {
  return new Promise<Answer>((resolve) => {
    let latest = 0;
    let answered = false;
    const attempt = () => {
      const mine = ++latest;
      const missed = () => {
        clearTimeout(limit);
        if (!answered && mine === latest) unanswered(attempt);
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
