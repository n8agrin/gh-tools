import { expect, test } from 'bun:test';
import { relayPick, type RelayAutoState } from '../src/relay';

const pr = (n: number, o: { repo?: string; at?: string; labels?: string[] } = {}) =>
  ({ url: `https://github.com/${o.repo ?? 'a/b'}/pull/${n}`, repo: o.repo ?? 'a/b', number: n, requestedAt: o.at ?? '2026-12-03T10:00:00Z', labels: o.labels ?? [] }) as any;
const state = (o: Partial<RelayAutoState> = {}): RelayAutoState => ({ since: '2026-12-03T00:00:00Z', tried: new Set(), running: false, startedToday: 0, ...o });

test('auto relay takes the oldest new PR relay has not run on, drafts included', () => {
  const prs = [pr(2, { at: '2026-12-03T12:00:00Z' }), pr(1, { at: '2026-12-03T11:00:00Z' })];
  expect(relayPick(prs, {}, state())?.number).toBe(1);
  // PRs opened before auto was turned on keep the button instead.
  expect(relayPick([pr(3, { at: '2026-12-02T23:00:00Z' })], {}, state())).toBeNull();
});

test('auto relay never runs twice on a PR, or on one relay already labelled', () => {
  expect(relayPick([pr(1)], {}, state({ tried: new Set(['https://github.com/a/b/pull/1']) }))).toBeNull();
  expect(relayPick([pr(1, { labels: ['relay:risk-low'] })], {}, state())).toBeNull();
  // generate's label means relay opened it, not that its pipeline ran.
  expect(relayPick([pr(1, { labels: ['relay:generated'] })], {}, state())?.number).toBe(1);
});

test('auto relay waits for a run in flight, stops at the day cap, and keeps to its repos', () => {
  expect(relayPick([pr(1)], {}, state({ running: true }))).toBeNull();
  expect(relayPick([pr(1)], {}, state({ startedToday: 10 }))).toBeNull();
  expect(relayPick([pr(1)], { perDay: 11 }, state({ startedToday: 10 }))?.number).toBe(1);
  expect(relayPick([pr(1, { repo: 'c/d' }), pr(2)], { repos: ['a/b'] }, state())?.number).toBe(2);
});
