export interface UsageSample {
  at: string;
  used: number;
}

export interface Forecast {
  /** Usage now as a share of the limit, 0..1+. */
  ratio: number;
  /** Least-squares growth per day. */
  perDay: number;
  /** When usage reaches the limit at the current trend, or null if it won't before reset. */
  exhaustsAt: string | null;
  /** True when the limit is hit before the period resets. */
  exhaustsBeforeReset: boolean;
}

/**
 * Linear trend over recent samples → will this quota run out before it resets?
 * Needs at least two samples at different times to estimate a trend.
 */
export function forecastExhaustion(samples: readonly UsageSample[], limit: number, resetsAt?: string): Forecast {
  const sorted = [...samples].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const last = sorted.at(-1);
  const ratio = last && limit > 0 ? last.used / limit : 0;
  if (!last || sorted.length < 2 || limit <= 0) {
    return { ratio, perDay: 0, exhaustsAt: null, exhaustsBeforeReset: ratio >= 1 };
  }

  const t0 = Date.parse(sorted[0]!.at);
  const xs = sorted.map((s) => (Date.parse(s.at) - t0) / 86_400_000);
  const ys = sorted.map((s) => s.used);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i]! - mx) * (ys[i]! - my);
    den += (xs[i]! - mx) ** 2;
  }
  const perDay = den === 0 ? 0 : num / den;

  if (last.used >= limit) {
    return { ratio, perDay, exhaustsAt: last.at, exhaustsBeforeReset: true };
  }
  if (perDay <= 0) {
    return { ratio, perDay, exhaustsAt: null, exhaustsBeforeReset: false };
  }

  const daysLeft = (limit - last.used) / perDay;
  const exhaustsMs = Date.parse(last.at) + daysLeft * 86_400_000;
  const exhaustsAt = new Date(exhaustsMs).toISOString();
  const exhaustsBeforeReset = resetsAt ? exhaustsMs < Date.parse(resetsAt) : true;
  return { ratio, perDay, exhaustsAt, exhaustsBeforeReset };
}
