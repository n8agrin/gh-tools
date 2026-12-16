import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.GH_REVIEW_HOME!;
// test/setup.ts writes the old state.json, since any test file may load src/db first.
const db = await import('../src/db');

test('imports set-aside PRs from the old state.json once', () => {
  expect(db.getSkipped()).toEqual({ 'https://github.com/a/b/pull/9': '2026-09-01T00:00:00Z' });
  expect(existsSync(join(home, 'state.json'))).toBe(false);
});

test('set aside and bring back', () => {
  db.setSkipped('https://github.com/a/b/pull/1', '2026-09-02T00:00:00Z');
  expect(db.getSkipped()['https://github.com/a/b/pull/1']).toBe('2026-09-02T00:00:00Z');
  db.setSkipped('https://github.com/a/b/pull/1', null);
  expect(db.getSkipped()['https://github.com/a/b/pull/1']).toBeUndefined();
});

test('a new fetch replaces the cached queue', () => {
  const pr = (n: number) => ({ url: `https://github.com/a/b/pull/${n}`, number: n }) as any;
  db.saveQueue({ viewer: 'me', fetchedAt: '2026-09-29T00:00:00Z', prs: [pr(1), pr(2)] });
  db.saveQueue({ viewer: 'me', fetchedAt: '2026-09-29T01:00:00Z', prs: [pr(2)] });
  const q = db.cachedQueue()!;
  expect(q.fetchedAt).toBe('2026-09-29T01:00:00Z');
  expect(q.prs.map((p) => p.number)).toEqual([2]);
});

test('a patch changes one cached queue row and leaves the rest', () => {
  const pr = (n: number) => ({ url: `https://github.com/a/b/pull/${n}`, number: n }) as any;
  db.saveQueue({ viewer: 'me', fetchedAt: '2026-09-29T02:00:00Z', prs: [pr(3), pr(4)] });
  db.patchQueuedPR(pr(3).url, { myReview: 'COMMENTED', left: 'commented' });
  db.patchQueuedPR('https://github.com/a/b/pull/99', { left: 'commented' });
  const q = db.cachedQueue()!;
  expect(q.prs.map((p) => [p.number, p.left ?? null])).toEqual([[3, 'commented'], [4, null]]);
});

test('Done keeps approved PRs and ones marked by hand, newest first', () => {
  const pr = (n: number) => ({ url: `https://github.com/a/b/pull/${n}`, number: n, state: 'OPEN' }) as any;
  db.saveReviewed([{ pr: pr(10), review: 'APPROVED', at: '2026-09-20T00:00:00Z' }]);
  db.markDone(pr(11), '2026-09-21T00:00:00Z');
  expect(db.listDone().map((d) => [d.pr.number, d.reason])).toEqual([[11, 'marked'], [10, 'approved']]);

  // A merge refreshes the PR info but keeps when it went to Done.
  db.saveReviewed([{ pr: { ...pr(10), state: 'MERGED' }, review: 'APPROVED', at: '2026-09-20T00:00:00Z' }]);
  const merged = db.listDone().find((d) => d.pr.number === 10)!;
  expect(merged.pr.state).toBe('MERGED');
  expect(merged.doneAt).toBe('2026-09-20T00:00:00Z');

  // Approving a PR you had marked done replaces the reason with the newer review.
  db.saveReviewed([{ pr: pr(11), review: 'APPROVED', at: '2026-09-22T00:00:00Z' }]);
  expect(db.listDone().find((d) => d.pr.number === 11)!.reason).toBe('approved');

  db.unmarkDone(pr(11).url);
  expect(db.listDone().map((d) => d.pr.number)).toEqual([10]);
});

test('review summaries take minutes and signal from the newest review that has them', () => {
  const url = 'https://github.com/a/b/pull/7';
  const old = db.createReview(url, 'sha1', [
    { key: 'guide', label: 'Reading guide', status: 'done', output: JSON.stringify({ minutes: 45 }) },
    { key: 'signal', label: 'Signal', status: 'done', output: JSON.stringify({ color: 'red', reason: 'Red: changes SQL' }) },
  ]);
  const newer = db.createReview(url, 'sha2', [
    { key: 'guide', label: 'Reading guide', status: 'done', output: JSON.stringify({ minutes: 10 }) },
    { key: 'signal', label: 'Signal', status: 'failed', output: 'timed out' },
  ]);
  expect(newer).toBeGreaterThan(old);
  expect(db.reviewSummaries()[url]).toMatchObject({ minutes: 10, color: 'red', reason: 'Red: changes SQL', headSha: 'sha1', override: null });

  db.setOverride(url, 'yellow');
  expect(db.reviewSummaries()[url].override).toBe('yellow');
  db.setOverride(url, null);
  expect(db.reviewSummaries()[url].override).toBeNull();
});

const mpr = (n: number, extra = {}) => ({ url: `https://github.com/a/b/pull/${n}`, number: n, ...extra }) as any;

test('your own PRs never touch the review queue', () => {
  db.saveQueue({ viewer: 'me', fetchedAt: '2026-10-22T00:00:00Z', prs: [mpr(1)], reviewed: [] });
  db.saveMine({ viewer: 'me', fetchedAt: '2026-10-22T01:00:00Z', prs: [mpr(2, { waitingOn: [] })] });
  db.setMineAside(mpr(2).url, '2026-10-22T01:00:00Z');
  expect(db.cachedQueue()!.prs.map((p) => p.number)).toEqual([1]);
  expect(db.getSkipped()[mpr(2).url]).toBeUndefined();
  expect(db.cachedMine()!.prs.map((p) => p.number)).toEqual([2]);
  expect(db.getMineAside()[mpr(2).url]).toBe('2026-10-22T01:00:00Z');
  db.setMineDone(mpr(2).url, 'sha2', '2026-10-22T02:00:00Z');
  expect(db.getMineDone()[mpr(2).url]).toEqual({ headSha: 'sha2', doneAt: '2026-10-22T02:00:00Z' });
  expect(db.listDone().some((d) => d.pr.url === mpr(2).url)).toBe(false);
  // Review runs and actions find a PR in either list.
  expect(db.cachedPR(mpr(1).url)?.number).toBe(1);
  expect(db.cachedPR(mpr(2).url)?.number).toBe(2);
  expect(db.viewer()).toBe('me');
});

test('calibration pairs each brief lane with what you did, and agrees by lane', async () => {
  const { createReview, saveReviewed, recordOutcome, calibration, agrees, reviewSummaries } = await import('../src/db');
  const pr = (n: number) => ({ id: `cal${n}`, repo: 'o/r', number: n, title: `PR ${n}`, url: `https://github.com/o/r/pull/${n}`, headSha: 'a'.repeat(40) }) as any;
  const brief = (lane: string, movedFrom?: string) => ({ key: 'brief', label: 'Brief', status: 'done' as const, output: JSON.stringify({ lane, intent: 'does a thing', decisions: lane === 'answer' ? [{ question: 'OK?' }] : [], movedFrom }) });
  createReview(pr(901).url, 'a'.repeat(40), [brief('approve')]);
  createReview(pr(902).url, 'a'.repeat(40), [brief('answer', 'read')]);
  createReview(pr(903).url, 'a'.repeat(40), [brief('read')]);
  saveReviewed([{ pr: pr(901), review: 'APPROVED', at: '2026-11-10T00:00:00Z' }, { pr: pr(902), review: 'CHANGES_REQUESTED', at: '2026-11-11T00:00:00Z' }]);
  recordOutcome(pr(903).url, 'a'.repeat(40), 'COMMENT', 2, '2026-11-12T00:00:00Z');
  const rows = calibration().filter((r) => r.url.includes('/pull/90'));
  expect(rows.map((r) => [r.lane, r.outcome, r.aiLane])).toEqual([['read', 'commented', null], ['answer', 'changes', 'read'], ['approve', 'clean', null]]);
  expect(rows.map((r) => agrees(r.lane, r.outcome))).toEqual([true, false, true]);
  expect(reviewSummaries()[pr(902).url]).toMatchObject({ lane: 'answer', color: 'yellow', decisions: ['OK?'] });
});

test('finding ratings: one per note, re-rating replaces, clearing removes, stats by kind', async () => {
  const { rateFinding, findingRatings, findingStats } = await import('../src/db');
  const u = 'https://github.com/o/r/pull/950';
  rateFinding(u, 'finding:null deref', 'check', 'bug', 'noise');
  rateFinding(u, 'finding:null deref', 'check', 'bug', 'useful');
  rateFinding(u, 'taste:reuse fmtDate?', 'taste', 'duplicate', 'useful');
  rateFinding(u, 'taste:inline this', 'taste', 'simpler', 'noise');
  rateFinding(u, 'taste:inline this', 'taste', 'simpler', null);
  expect(findingRatings(u)).toEqual({ 'finding:null deref': 'useful', 'taste:reuse fmtDate?': 'useful' });
  expect(findingStats()).toEqual([
    { source: 'check', category: 'bug', useful: 1, noise: 0 },
    { source: 'taste', category: 'duplicate', useful: 1, noise: 0 },
  ]);
});

test('a step keeps what it spent, and a step with no known cost has none', async () => {
  const { addCost, newSpent } = await import('../src/review');
  const spent = newSpent();
  addCost(spent, undefined);
  expect(spent.known).toBe(false);
  addCost(spent, 0.4);
  addCost(spent, '0.25');
  addCost(spent, 'n/a');
  expect(spent).toEqual({ usd: 0.65, known: true });
  const url = 'https://github.com/a/cost/pull/1';
  const id = db.createReview(url, 'sha', [{ key: 'brief', label: 'Brief', status: 'done', output: '{}', costUsd: spent.usd }, { key: 'hunt', label: 'Hunt', status: 'done', output: 'x' }]);
  const steps = db.listReviews(url).find((r) => r.id === id)!.steps;
  expect(steps[0].costUsd).toBe(0.65);
  expect('costUsd' in steps[1]).toBe(false);
});

test('a re-run on a newer commit carries the other steps, marked with the commit they read', async () => {
  const { carrySteps } = await import('../src/review');
  const base = {
    id: 1, prUrl: 'u', headSha: 'old', status: 'done' as const, startedAt: 't',
    steps: [
      { key: 'gate', label: 'Bug pass', status: 'done' as const },
      { key: 'worktree', label: 'Worktree', status: 'done' as const },
      { key: 'brief', label: 'Brief', status: 'done' as const, output: '{}', costUsd: 1.2 },
      { key: 'relay', label: 'relay review', status: 'done' as const, output: '{}', costUsd: 0.6 },
      { key: 'merge', label: 'Merge call', status: 'done' as const, output: '{}' },
    ],
  };
  const across = carrySteps(base, ['relay'], ['brief', 'relay'], 'new');
  expect(across).toEqual([
    { key: 'brief', label: 'Brief', status: 'done', output: '{}', costUsd: undefined, headSha: 'old' },
    { key: 'relay', label: 'relay review', status: 'queued', output: undefined, startedAt: undefined, endedAt: undefined, costUsd: undefined, headSha: undefined },
  ]);
  // On the same commit nothing is marked, and a step carried twice keeps the commit it first read.
  expect(carrySteps(base, ['relay'], ['brief', 'relay'], 'old')[0].headSha).toBeUndefined();
  const twice = { ...base, headSha: 'new', steps: across.map((x) => (x.key === 'relay' ? { ...x, status: 'done' as const } : x)) };
  expect(carrySteps(twice, ['relay'], ['brief', 'relay'], 'newer')[0].headSha).toBe('old');
});
