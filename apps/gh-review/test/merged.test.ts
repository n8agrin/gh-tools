import { expect, test } from 'bun:test';
import { mergedSearch, mergedToday } from '../public/merged.js';

test('merged today counts from local midnight, not UTC midnight', () => {
  // West of UTC, so local and UTC midnight differ by hours.
  const tz = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  const now = new Date(2026, 11, 3, 9, 30);
  const at = (h: number, d = 3) => new Date(2026, 11, d, h).toISOString();
  const list = [{ url: 'a', title: 'a', mergedAt: at(1) }, { url: 'b', title: 'b', mergedAt: at(23, 2) }, { url: 'c', title: 'c', mergedAt: at(8) }];
  expect(mergedToday(list, now).map((m) => m.url)).toEqual(['c', 'a']);
  expect(decodeURIComponent(mergedSearch(now))).toContain(`merged:>=${new Date(2026, 11, 3).toISOString().replace(/\.\d+Z$/, 'Z')}`);
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});
