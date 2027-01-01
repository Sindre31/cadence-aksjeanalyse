/* Cadence — what the UI is allowed to claim.
   Two things the importer cannot settle, because it runs once a week and the
   page is read every day:

   1. Whether a "best window" is real. A day x hour heatmap is 40 cells, and the
      best of 40 coin flips always looks good. Measured over the published
      corpus the cell t-statistics are almost exactly N(0,1), and the cell the
      importer picks as "best" has a median t of ~2 — what the maximum of 40
      random draws gives. So a window is only named when it survives a
      correction for the number of windows that were looked at.

   2. How far away the next report is. `daysUntil` in the data is frozen at the
      weekly run; here it is counted from today. */

const MIN_N = 20;      // a bucket needs this many observations to be tested
const ALPHA = 0.05;    // family-wise, two-sided

/* Inverse standard normal CDF (Acklam's rational approximation, |err| < 1.2e-9). */
function invNorm(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
           ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -invNorm(1 - p);
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
         (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/* |t| a bucket must reach when `nTests` buckets were compared (Bonferroni).
   40 windows -> 3.23, 5 weekdays -> 2.58. Uses the normal rather than the t
   distribution, which at ~100 observations per cell is marginally lenient. */
export function critT(nTests) {
  if (!nTests || nTests < 1) return Infinity;
  return invNorm(1 - ALPHA / (2 * nTests));
}

/* The windows worth naming for one timeframe, or null for each that is not.
   Tests the mean return per bucket — the day x hour matrix when there are
   intraday bars, the five weekdays otherwise. */
export function pickWindows(t, daysAxis, hoursAxis) {
  const cells = [];
  if (t.matrix) {
    t.matrix.forEach((row, di) => row.forEach((c, hi) => {
      if (c.n >= MIN_N) cells.push({ day: daysAxis[di], hour: hoursAxis[hi], edge: c.e, ret: c.ret, t: c.t, n: c.n });
    }));
  } else {
    (t.weekday || []).forEach(r => {
      if (r.n >= MIN_N) cells.push({ day: r.key, hour: null, edge: r.edge, ret: r.ret, t: r.t, n: r.n });
    });
  }
  const crit = critT(cells.length);
  let hi = null, lo = null;
  for (const c of cells) {
    if (!hi || c.t > hi.t) hi = c;
    if (!lo || c.t < lo.t) lo = c;
  }
  return {
    tested: cells.length,
    crit,
    unit: t.matrix ? 'hour' : 'day',
    best: hi && hi.t >= crit ? hi : null,
    worst: lo && lo.t <= -crit ? lo : null,
  };
}

/* The bucket of one family (weekdays, hours or months) worth calling "best":
   the one with the highest mean-return t, if it clears the bar for the number
   of buckets in that family. Same rule as pickWindows, one family at a time. */
export function pickBucket(rows) {
  const tested = (rows || []).filter(r => r.n >= MIN_N);
  const crit = critT(tested.length);
  let hi = null;
  for (const r of tested) if (!hi || r.t > hi.t) hi = r;
  return { tested: tested.length, crit, best: hi && hi.t >= crit ? hi : null };
}

/* Today's date (yyyy-mm-dd) where the instrument trades. */
export function todayIn(tz, now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

const dayNo = (iso) => Math.round(Date.parse(iso + 'T00:00:00Z') / 86400000);

/* Earnings block with the countdown counted from `todayIso`. A "next" report
   whose date has passed is dropped: the following date is not known until the
   importer runs again, and a report "in -3 days" is worse than none. */
export function liveEarnings(earnings, todayIso) {
  if (!earnings || earnings.kind !== 'stock' || !earnings.next || !earnings.next.iso) return earnings;
  const daysUntil = dayNo(earnings.next.iso) - dayNo(todayIso);
  if (daysUntil < 0) return { ...earnings, next: null, nextPassed: earnings.next };
  return { ...earnings, next: { ...earnings.next, daysUntil } };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/* Verdict with the earnings override applied as of today rather than as of the
   weekly run. Mirrors the rules in scripts/fetch_data.py. */
export function liveVerdict(rec, momentum, earnings) {
  const next = earnings && earnings.kind === 'stock' ? earnings.next : null;
  const soon = !!next && next.daysUntil <= 5;
  const m3 = (momentum && momentum.m3) || 0;
  const m12 = (momentum && momentum.m12) || 0;

  if (soon) {
    return { verdict: 'WAIT', confidence: Math.trunc(clamp(70 + Math.abs(m3) / 2, 70, 88)), earningsSoon: true };
  }
  if (!rec.earningsSoon) {
    return { verdict: rec.verdict, confidence: rec.confidence, earningsSoon: false };
  }
  // The data says "report ahead" but the report is no longer within five days:
  // the WAIT it forced is stale. Newer data carries the verdict underneath.
  if (rec.base) return { ...rec.base, earningsSoon: false };
  // Older data does not, so rebuild it from momentum. The importer also adds
  // the all-session win rate to BUY/SELL confidence; without it this lands on
  // the momentum part alone, which is the conservative side.
  if (m3 > 5 && m12 > 0) return { verdict: 'BUY', confidence: Math.trunc(clamp(55 + m3 / 2, 55, 92)), earningsSoon: false };
  if (m3 < -5 && m12 < 0) return { verdict: 'SELL', confidence: Math.trunc(clamp(55 + Math.abs(m3) / 2, 55, 92)), earningsSoon: false };
  return { verdict: 'WAIT', confidence: Math.trunc(clamp(48 + Math.abs(m3), 48, 74)), earningsSoon: false };
}
