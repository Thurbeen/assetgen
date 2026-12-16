export class CheckError extends Error {}

export type Verdict = {
  name: string;
  passed: boolean;
  value: number | null;
  limit: number;
  message: string;
};

export type CheckResult<Metrics> = {
  check: string;
  passed: boolean;
  metrics: Metrics;
  verdicts: Verdict[];
};

export type Bound = "max" | "min";

export type Rule<Metrics> = {
  bound: Bound;
  measure: string;
  value: (metrics: Metrics) => number | null;
};

export type Rules<Metrics> = Record<string, Rule<Metrics>>;

export type Thresholds<R> = { [Name in keyof R]?: number };

export function verdict(name: string, bound: Bound, measure: string, value: number | null, limit: number): Verdict {
  if (value === null)
    return {
      name,
      passed: false,
      value,
      limit,
      message: `${measure} could not be measured, so ${name} ${limit} is not met`,
    };
  const passed = bound === "max" ? value <= limit : value >= limit;
  const outcome = passed ? "is within" : bound === "max" ? "exceeds" : "is under";
  return { name, passed, value, limit, message: `${measure} ${value} ${outcome} ${name} ${limit}` };
}

export function result<Metrics>(check: string, metrics: Metrics, verdicts: Verdict[]): CheckResult<Metrics> {
  return { check, passed: verdicts.every((each) => each.passed), metrics, verdicts };
}

export function judgeModelWithoutTriangles(
  rules: Record<string, unknown>,
  thresholds: Record<string, number | undefined>,
): Verdict[] {
  return Object.keys(rules).flatMap((name) => {
    const limit = thresholds[name];
    return limit === undefined
      ? []
      : [
          {
            name,
            passed: false,
            value: null,
            limit,
            message: `the model has no triangle, so ${name} ${limit} is not met`,
          },
        ];
  });
}

export function judge<Metrics, R extends Rules<Metrics>>(
  metrics: Metrics,
  rules: R,
  thresholds: Thresholds<R>,
): Verdict[] {
  const verdicts: Verdict[] = [];
  for (const [name, rule] of Object.entries(rules)) {
    const limit = thresholds[name];
    if (limit !== undefined) verdicts.push(verdict(name, rule.bound, rule.measure, rule.value(metrics), limit));
  }
  return verdicts;
}
