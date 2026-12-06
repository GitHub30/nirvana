import { describe, expect, it } from 'vitest';
import { addDays, addMonths, diffDays, fromKey, monthGrid, msUntilMidnight, toKey } from '../../src/lib/date';

describe('date helpers', () => {
  it('adds days across month, year and leap-day boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-12-06', -365)).toBe('2025-12-06');
  });

  it('survives DST transitions', () => {
    // every day of a year round-trips, whatever the time zone of the test machine
    let d = '2026-01-01';
    for (let i = 0; i < 366; i++) {
      const next = addDays(d, 1);
      expect(diffDays(d, next)).toBe(1);
      expect(toKey(fromKey(next))).toBe(next);
      d = next;
    }
    expect(d).toBe('2027-01-02');
  });

  it('counts whole days', () => {
    expect(diffDays('2026-12-01', '2026-12-06')).toBe(5);
    expect(diffDays('2026-12-06', '2026-12-01')).toBe(-5);
  });

  it('adds months', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
  });

  it('builds month grids for Sunday and Monday starts', () => {
    const sun = monthGrid('2026-12', 0); // Dec 1, 2026 is a Tuesday
    expect(sun[0]).toEqual([null, null, '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']);
    const mon = monthGrid('2026-12', 1);
    expect(mon[0]).toEqual([null, '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']);
    for (const g of [sun, mon]) {
      expect(g.every((w) => w.length === 7)).toBe(true);
      expect(g.flat().filter(Boolean)).toHaveLength(31);
    }
  });

  it('computes the time to the next midnight', () => {
    const ms = msUntilMidnight(new Date(2026, 11, 6, 23, 59, 0));
    expect(ms).toBe(61_000);
  });
});
