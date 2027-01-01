import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { critT, pickWindows, pickBucket, liveEarnings, liveVerdict } from '../src/signal.js';
import { buildView } from '../src/datasource.js';

const cell = (t, n = 100) => ({ e: 50, ret: t / 10, n, t });
const matrix = (fill) => Array.from({ length: 5 }, (_, d) => Array.from({ length: 8 }, (_, h) => fill(d, h)));
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const HOURS = ['09', '10', '11', '12', '13', '14', '15', '16'];

test('critical value matches the Bonferroni normal quantiles', () => {
  assert.ok(Math.abs(critT(1) - 1.96) < 0.001);
  assert.ok(Math.abs(critT(5) - 2.576) < 0.001);
  assert.ok(Math.abs(critT(40) - 3.227) < 0.001);
});

test('a t of 2.5 in a 40-cell heatmap names no window', () => {
  const w = pickWindows({ matrix: matrix((d, h) => cell(d === 1 && h === 2 ? 2.5 : 0)) }, DAYS, HOURS);
  assert.equal(w.tested, 40);
  assert.equal(w.best, null);
  assert.equal(w.worst, null);
});

test('a cell that clears the bar is named, on the right side', () => {
  const w = pickWindows({ matrix: matrix((d, h) => cell(d === 1 && h === 2 ? 3.6 : d === 4 && h === 7 ? -3.4 : 0)) }, DAYS, HOURS);
  assert.deepEqual([w.best.day, w.best.hour], ['Tue', '11']);
  assert.deepEqual([w.worst.day, w.worst.hour], ['Fri', '16']);
});

test('thin cells are neither tested nor counted', () => {
  const w = pickWindows({ matrix: matrix((d, h) => (d === 0 ? cell(9, 6) : cell(0))) }, DAYS, HOURS);
  assert.equal(w.tested, 32);
  assert.equal(w.best, null);
});

test('without intraday bars the five weekdays are tested at the lower bar', () => {
  const weekday = DAYS.map((key, i) => ({ key, edge: 50, ret: 0.1, n: 150, t: i === 3 ? 2.7 : 0.2 }));
  const w = pickWindows({ weekday }, DAYS, []);
  assert.equal(w.best.day, 'Thu');
  assert.equal(w.best.hour, null);
});

test('a single-axis "best" bucket is named only above the bar for its own family', () => {
  const months = Array.from({ length: 12 }, (_, i) => ({ key: 'M' + i, edge: 50, n: 60, t: i === 4 ? 2.7 : 0.1 }));
  assert.equal(pickBucket(months).best, null);              // 12 months -> 2.87
  months[4].t = 3.0;
  assert.equal(pickBucket(months).best.key, 'M4');
  const days = DAYS.map((key, i) => ({ key, edge: 50, n: 150, t: i === 0 ? 2.7 : 0 }));
  assert.equal(pickBucket(days).best.key, 'Mon');           // 5 weekdays -> 2.58
});

const earn = (iso, daysUntil) => ({ kind: 'stock', next: { label: 'Q4 2026', date: 'x', iso, daysUntil } });

test('the report countdown is counted from today, not from the import', () => {
  assert.equal(liveEarnings(earn('2027-01-26', 31), '2027-01-01').next.daysUntil, 25);
  assert.equal(liveEarnings(earn('2027-01-26', 31), '2027-01-26').next.daysUntil, 0);
});

test('a report date that has passed is dropped rather than shown as negative', () => {
  const e = liveEarnings(earn('2026-12-29', 3), '2027-01-01');
  assert.equal(e.next, null);
  assert.equal(e.nextPassed.iso, '2026-12-29');
});

test('a report that has come within five days forces WAIT even if the data did not', () => {
  const v = liveVerdict({ verdict: 'BUY', confidence: 80, earningsSoon: false }, { m3: 20, m12: 30 }, liveEarnings(earn('2027-01-04', 9), '2027-01-01'));
  assert.deepEqual(v, { verdict: 'WAIT', confidence: 80, earningsSoon: true });
});

test('a forced WAIT is lifted once the report is no longer ahead', () => {
  const stale = { verdict: 'WAIT', confidence: 80, earningsSoon: true };
  const after = liveEarnings(earn('2026-12-29', 3), '2027-01-01');
  assert.deepEqual(liveVerdict({ ...stale, base: { verdict: 'BUY', confidence: 71 } }, { m3: 20, m12: 30 }, after),
    { verdict: 'BUY', confidence: 71, earningsSoon: false });
  // data from before `base` existed: rebuilt from momentum
  assert.equal(liveVerdict(stale, { m3: 20, m12: 30 }, after).verdict, 'BUY');
  assert.equal(liveVerdict(stale, { m3: -20, m12: -30 }, after).verdict, 'SELL');
  assert.equal(liveVerdict(stale, { m3: 2, m12: 30 }, after).verdict, 'WAIT');
});

test('every published analytics file builds a view under the new rules', () => {
  const dir = new URL('../public/data/a/', import.meta.url);
  let views = 0, named = 0, heat = 0, heatNamed = 0;
  const chips = { bestDay: 0, bestHour: 0, bestMonth: 0 };
  for (const f of readdirSync(dir)) {
    const a = JSON.parse(readFileSync(new URL(f, dir)));
    if (!a.tf) continue; // fund seasonality files
    for (const tf of Object.keys(a.tf)) {
      const v = buildView(a, tf, '2027-01-01');
      const r = v.recommendation;
      views += 1;
      if (r.bestWindow || r.worstWindow) named += 1;
      for (const k of ['bestDay', 'bestHour', 'bestMonth']) if (v[k]) chips[k] += 1;
      if (v.matrix) { heat += 1; if (r.bestWindow || r.worstWindow) heatNamed += 1; }
      for (const w of [r.bestWindow, r.worstWindow]) if (w) assert.ok(Math.abs(w.t) >= r.windowTest.crit);
      assert.ok(r.rationale.length > 0);
      if (v.earnings?.next) assert.ok(v.earnings.next.daysUntil >= 0);
      assert.ok(['BUY', 'SELL', 'WAIT'].includes(r.verdict));
    }
  }
  console.log(`views ${views}, naming a window ${named} (${(100 * named / views).toFixed(1)}%); heatmap views ${heat}, naming ${heatNamed} (${(100 * heatNamed / heat).toFixed(1)}%)`);
  console.log(`naming a best weekday ${(100 * chips.bestDay / views).toFixed(1)}%, month ${(100 * chips.bestMonth / views).toFixed(1)}%, hour ${(100 * chips.bestHour / heat).toFixed(1)}% of heatmap views`);
  assert.ok(views > 1000);
});
