// Phase one scores the slowest observation, including host scheduling and
// capture. Keep the tighter long-term percentiles visible in every report.
export const inputSampleCount = 1000;
export const inputLimitMs = 500;

export function inputBudget(stats, expected = inputSampleCount) {
  const count = stats?.count ?? stats?.n;
  const values = [stats?.p50, stats?.p95, stats?.p99, stats?.max];
  const complete = Number.isSafeInteger(expected) && expected >= inputSampleCount && count === expected
    && values.every((v, i) => Number.isFinite(v) && v >= 0 && (!i || v >= values[i - 1]));
  return {
    expected, complete, maxMs: inputLimitMs, passed: complete && stats.max <= inputLimitMs,
    longTerm: { p95MaxMs:33, p99MaxMs:50, met:complete && stats.p95 <= 33 && stats.p99 <= 50 && stats.max < 1000 },
  };
}
