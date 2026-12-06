import { describe, expect, it } from 'vitest';
import { DICTS, fmtCount } from '../../src/i18n';

describe('fmtCount', () => {
  it('uses the English singular for one only', () => {
    expect([0, 1, 2, 5].map((n) => fmtCount('en-US', DICTS.en.daysUnit, n))).toEqual(['0 days', '1 day', '2 days', '5 days']);
    expect(fmtCount('en-US', DICTS.en.itemStatsBasis, 12)).toBe('Based on the 12 recorded days in the last 30 days');
    expect(fmtCount('en-US', DICTS.en.importDone, 1)).toBe('Imported 1 entry');
    expect(fmtCount('en-US', DICTS.en.importDone, 40)).toBe('Imported 40 entries');
  });

  it('fills a message without plural forms the same way for every count', () => {
    expect([0, 1, 2].map((n) => fmtCount('ja-JP', DICTS.ja.daysUnit, n))).toEqual(['0日', '1日', '2日']);
  });

  it('falls back to "other" for a form the message does not have', () => {
    // Arabic has a "two" form; this message gives only one and other
    expect(fmtCount('ar', { one: '{n} one', other: '{n} other' }, 2)).toBe('2 other');
    expect(fmtCount('ar', { one: '{n} one', two: '{n} two', other: '{n} other' }, 2)).toBe('2 two');
  });
});
