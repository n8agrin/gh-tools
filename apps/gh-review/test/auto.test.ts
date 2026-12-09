import { expect, test } from 'bun:test';
import { autoLimits, autoPick, headKey, noteHeads, startedOn, type AutoState } from '../src/auto';
import type { ReviewPR } from '../src/github';

const pr = (number: number, requestedAt: string, over: Partial<ReviewPR> = {}) => ({ repo: 'o/app', number, url: `https://github.com/o/app/pull/${number}`, headSha: `sha${number}`, isDraft: false, requestedAt, ...over }) as ReviewPR;
const state = (over: Partial<AutoState> = {}): AutoState => ({ repos: new Set(['o/app']), seen: new Set(), hidden: new Set(), running: 0, startedToday: 0, reviewed: new Set(), since: {}, ...over });
const numbers = (prs: ReviewPR[]) => prs.map((p) => p.number);

test('picks the longest-waiting requests first, up to what may run at once', () => {
  const prs = [pr(3, '2026-11-03'), pr(1, '2026-11-01'), pr(2, '2026-11-02')];
  expect(numbers(autoPick(prs, state(), autoLimits({ atOnce: 2 })))).toEqual([1, 2]);
  expect(numbers(autoPick(prs, state({ running: 1 }), autoLimits({ atOnce: 2 })))).toEqual([1]);
});

test('leaves out drafts, repos with no checkout, set-aside PRs and heads that already have a run', () => {
  const prs = [pr(1, '2026-11-01', { isDraft: true }), pr(2, '2026-11-02', { repo: 'o/other' }), pr(3, '2026-11-03'), pr(4, '2026-11-04'), pr(5, '2026-11-05')];
  const s = state({ hidden: new Set([prs[2].url]), seen: new Set([headKey(prs[3].url, 'sha4')]) });
  expect(numbers(autoPick(prs, s, autoLimits({ atOnce: 9 })))).toEqual([5]);
});

test('a new commit makes a reviewed PR eligible again once that head has been quiet long enough', () => {
  const url = 'https://github.com/o/app/pull/1';
  const now = new Date('2026-11-01T12:00:00Z');
  const s = (seenAt?: string) => state({ seen: new Set([headKey(url, 'old')]), reviewed: new Set([url]), since: seenAt ? { [headKey(url, 'sha1')]: seenAt } : {} });
  expect(numbers(autoPick([pr(1, '2026-11-01')], s('2026-11-01T11:00:00Z'), autoLimits({}), now))).toEqual([1]);
  // Pushed 10 minutes ago: wait for the default 30.
  expect(autoPick([pr(1, '2026-11-01')], s('2026-11-01T11:50:00Z'), autoLimits({}), now)).toEqual([]);
  expect(numbers(autoPick([pr(1, '2026-11-01')], s('2026-11-01T11:50:00Z'), autoLimits({ quietMinutes: 5 }), now))).toEqual([1]);
  // Never seen before this look, so not yet quiet.
  expect(autoPick([pr(1, '2026-11-01')], s(), autoLimits({}), now)).toEqual([]);
  // rerun: [] means a reviewed PR never runs again by itself.
  expect(autoPick([pr(1, '2026-11-01')], s('2026-11-01T00:00:00Z'), autoLimits({ rerun: [] }), now)).toEqual([]);
  // A PR never reviewed runs on arrival, with no quiet wait.
  expect(numbers(autoPick([pr(2, '2026-11-01')], s('2026-11-01T11:59:00Z'), autoLimits({}), now))).toEqual([2]);
});

test('noteHeads keeps when a head was first seen and forgets heads no longer in the queue', () => {
  const a = pr(1, '2026-11-01');
  const b = pr(2, '2026-11-01');
  const first = noteHeads(null, [a], 't1');
  expect(first).toEqual({ [headKey(a.url, 'sha1')]: 't1' });
  expect(noteHeads(JSON.stringify(first), [a, b], 't2')).toEqual({ [headKey(a.url, 'sha1')]: 't1', [headKey(b.url, 'sha2')]: 't2' });
  expect(noteHeads(JSON.stringify(first), [b], 't3')).toEqual({ [headKey(b.url, 'sha2')]: 't3' });
  expect(noteHeads('not json', [a], 't4')).toEqual({ [headKey(a.url, 'sha1')]: 't4' });
});

test('stops at the day\'s cap', () => {
  const prs = [pr(1, '2026-11-01'), pr(2, '2026-11-02'), pr(3, '2026-11-03')];
  expect(numbers(autoPick(prs, state({ startedToday: 19 }), autoLimits({ atOnce: 5 })))).toEqual([1]);
  expect(autoPick(prs, state({ startedToday: 20 }), autoLimits({ atOnce: 5 }))).toEqual([]);
});

test('yesterday\'s count does not carry over, and a broken count reads as zero', () => {
  expect(startedOn('2026-11-27', JSON.stringify({ day: '2026-11-27', n: 7 }))).toBe(7);
  expect(startedOn('2026-11-27', JSON.stringify({ day: '2026-11-26', n: 7 }))).toBe(0);
  expect(startedOn('2026-11-27', 'not json')).toBe(0);
  expect(startedOn('2026-11-27', null)).toBe(0);
});
