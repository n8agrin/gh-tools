import { expect, test } from 'bun:test';
import type { Pulse, PulsePR } from '../src/github';
import { changedPRs, EVERY_MS, mergedFrom, nextWait, unionMerged, Watcher, type WatchEvent } from '../src/watch';

const pr = (n: number, o: Partial<PulsePR> = {}): PulsePR => ({ url: `https://github.com/a/b/pull/${n}`, repo: 'a/b', number: n, title: `t${n}`, state: 'OPEN', isDraft: false, updatedAt: '2026-12-03T10:00:00Z', mergedAt: null, ci: 'PENDING', conflicting: false, ...o });

test.each([
  ['nothing moved', [pr(1)], [pr(1)], []],
  ['CI finished without touching updatedAt', [pr(1)], [pr(1, { ci: 'SUCCESS' })], [1]],
  ['a review or label moved updatedAt', [pr(1), pr(2)], [pr(1), pr(2, { updatedAt: '2026-12-03T10:01:00Z' })], [2]],
  ['main moved under it and it conflicts now', [pr(1)], [pr(1, { conflicting: true })], [1]],
  ['merged while the search still lists it open', [pr(1)], [pr(1, { state: 'MERGED' })], [1]],
  ['a new PR and one gone', [pr(1)], [pr(2)], [1, 2]],
])('%s', (_, prev, next, want) => {
  expect(changedPRs(prev, next)).toEqual(want.map((n) => `https://github.com/a/b/pull/${n}`));
});

test('a merge the search has not caught up with fills Done, and ages out after two days', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  const seen = mergedFrom([pr(1, { state: 'MERGED', mergedAt: '2026-12-03T11:59:00Z' }), pr(2), pr(3, { state: 'MERGED', mergedAt: '2026-11-30T00:00:00Z' })]);
  const searched = [{ url: 'https://github.com/a/b/pull/9', repo: 'a/b', number: 9, title: 't9', mergedAt: '2026-12-03T08:00:00Z' }];
  expect(unionMerged(searched, seen, now).map((m) => m.number)).toEqual([9, 1]);
  expect(unionMerged(seen, seen, now).map((m) => m.number)).toEqual([1]);
});

test('waits back off on failures and when points run low', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  expect(nextWait({ failures: 0, remaining: 4000, resetAt: '2026-12-03T12:30:00Z', now })).toBe(EVERY_MS);
  expect(nextWait({ failures: 2 })).toBe(EVERY_MS * 4);
  expect(nextWait({ failures: 9 })).toBe(5 * 60_000);
  expect(nextWait({ failures: 0, remaining: 100, resetAt: '2026-12-03T12:10:00Z', now })).toBe(10 * 60_000);
});

test('the watcher looks only while someone listens, and tells them what changed', async () => {
  const looks: PulsePR[][] = [[pr(1)], [pr(1)], [pr(1, { ci: 'SUCCESS' })], [pr(1, { ci: 'SUCCESS' })]];
  let n = 0;
  const heard: WatchEvent[] = [];
  const refreshed: string[][] = [];
  let off = () => {};
  const done = Promise.withResolvers<void>();
  const w = new Watcher(
    async (): Promise<Pulse> => ({ prs: looks[n++], remaining: 4000, resetAt: '' }),
    async (changed) => void refreshed.push(changed),
    async () => {
      // Hang up after the last look; the loop must stop instead of looking again.
      if (n === looks.length) off(), done.resolve();
    },
  );
  off = w.subscribe((c) => heard.push(c));
  await done.promise;
  await Bun.sleep(0);
  expect(n).toBe(looks.length);
  expect(refreshed).toEqual([[pr(1).url]]);
  expect(heard).toEqual([{ type: 'live' }, { type: 'mine', changed: [pr(1).url] }]);
});

test('a page that joins during a backoff is told looks are paused, and hears when they resume', async () => {
  const results = [new Error('502'), new Error('502'), null];
  let n = 0;
  const heard: WatchEvent['type'][] = [];
  let off = () => {};
  let late = () => {};
  const done = Promise.withResolvers<void>();
  const w = new Watcher(
    async (): Promise<Pulse> => {
      const r = results[n++];
      if (r) throw r;
      return { prs: [], remaining: 4000, resetAt: '' };
    },
    async () => {},
    async () => {
      if (n === 1) late = w.subscribe((e) => heard.push(e.type));
      if (n === results.length) off(), late(), done.resolve();
    },
  );
  const errors = console.error;
  console.error = () => {};
  off = w.subscribe(() => {});
  await done.promise;
  console.error = errors;
  // Joined in the first backoff, so paused from the start; live again once a look worked.
  expect(heard).toEqual(['paused', 'live']);
});
