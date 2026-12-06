import { describe, expect, it } from 'vitest';
import { compareCodePoints, incomingWins, isValidDateKey, isValidEntry, isValidTimestamp, MAX_ITEMS } from '../../src/lib/kv';

describe('isValidDateKey', () => {
  it.each([
    ['2026-12-06', true],
    ['2024-02-29', true],
    ['2023-02-29', false],
    ['2026-13-01', false],
    ['2026-00-10', false],
    ['1999-12-31', false],
    ['2200-01-01', false],
    ['2026-1-1', false],
  ])('%s → %s', (s, ok) => expect(isValidDateKey(s)).toBe(ok));
});

describe('isValidEntry', () => {
  it('accepts the schema', () => {
    expect(isValidEntry('o', ['d01', 'ab12'])).toBe(true);
    expect(isValidEntry('o', [])).toBe(true);
    expect(isValidEntry('i:ab12', { t: '早起きする' })).toBe(true);
    expect(isValidEntry('i:d01', { k: 'd01' })).toBe(true);
    expect(isValidEntry('i:ab12', null)).toBe(true);
    expect(isValidEntry('c:2026-12-06:d01', 1)).toBe(true);
    expect(isValidEntry('c:2026-12-06:d01', 0)).toBe(true);
    expect(isValidEntry('n:2026-12-06', 22)).toBe(true);
  });

  it('rejects everything else', () => {
    expect(isValidEntry('o', ['a', 'a'])).toBe(false);
    expect(isValidEntry('o', ['A'])).toBe(false);
    expect(isValidEntry('o', 'd01')).toBe(false);
    expect(isValidEntry('o', Array.from({ length: MAX_ITEMS * 4 + 1 }, (_, i) => `x${i}`))).toBe(false);
    expect(isValidEntry('i:ab12', { t: '' })).toBe(false);
    expect(isValidEntry('i:ab12', { t: ' \n ' })).toBe(false);
    expect(isValidEntry('i:ab12', { t: 'x'.repeat(501) })).toBe(false);
    expect(isValidEntry('i:ab12', { t: 'ok', k: 'd01' })).toBe(false);
    expect(isValidEntry('i:ab12', { k: 'x01' })).toBe(false);
    expect(isValidEntry('i:ab12', ['t'])).toBe(false);
    expect(isValidEntry('i:AB', { t: 'x' })).toBe(false);
    expect(isValidEntry('i:', { t: 'x' })).toBe(false);
    expect(isValidEntry('i:' + 'a'.repeat(25), { t: 'x' })).toBe(false);
    expect(isValidEntry('c:2026-12-06:d01', true)).toBe(false);
    expect(isValidEntry('c:2026-12-06:d01', 2)).toBe(false);
    expect(isValidEntry('c:2026-02-30:d01', 1)).toBe(false);
    expect(isValidEntry('n:2026-12-06', -1)).toBe(false);
    expect(isValidEntry('n:2026-12-06', 1.5)).toBe(false);
    expect(isValidEntry('n:2026-12-06', MAX_ITEMS + 1)).toBe(false);
    expect(isValidEntry('x', 1)).toBe(false);
    expect(isValidEntry('__proto__', {})).toBe(false);
  });
});

describe('isValidTimestamp', () => {
  const now = Date.UTC(2026, 11, 6);
  it('accepts sane values and rejects the rest', () => {
    expect(isValidTimestamp(1, now)).toBe(true);
    expect(isValidTimestamp(now + 3_600_000, now)).toBe(true);
    expect(isValidTimestamp(now + 2 * 86_400_000, now)).toBe(false);
    expect(isValidTimestamp(0, now)).toBe(false);
    expect(isValidTimestamp(1.5, now)).toBe(false);
    expect(isValidTimestamp('1', now)).toBe(false);
    expect(isValidTimestamp(Number.MAX_SAFE_INTEGER + 2, now)).toBe(false);
  });
});

describe('compareCodePoints / incomingWins', () => {
  it('orders by code point, not UTF-16 code unit', () => {
    // U+FF01 is above the surrogate range in UTF-16 but below U+1F600 as a code point
    expect('！' > '😀').toBe(true); // UTF-16 order (wrong for SQLite)
    expect(compareCodePoints('！', '😀')).toBe(-1);
    expect(compareCodePoints('a', 'ab')).toBe(-1);
    expect(compareCodePoints('b', 'ab')).toBe(1);
    expect(compareCodePoints('same', 'same')).toBe(0);
  });

  it('prefers the newer timestamp, then the larger value', () => {
    expect(incomingWins(2, 'a', 1, 'z')).toBe(true);
    expect(incomingWins(1, 'z', 2, 'a')).toBe(false);
    expect(incomingWins(1, 'b', 1, 'a')).toBe(true);
    expect(incomingWins(1, 'a', 1, 'b')).toBe(false);
    expect(incomingWins(1, 'a', 1, 'a')).toBe(false);
  });
});
