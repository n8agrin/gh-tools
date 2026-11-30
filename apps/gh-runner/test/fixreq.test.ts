import { expect, test } from 'bun:test';
import { fixItems, latestFixRequest } from '../src/fixreq';
import { fixTargets } from '../src/pick';
import { fixPrompt } from '../src/review';

const req = (json: object) => `**Fix request**\n\n<!-- gh-runner:fix ${JSON.stringify(json).replace(/-/g, '\\u002d')} -->`;
const item = { id: 7, kind: 'line', author: 'sam', body: 'Use the helper\nthat exists.', path: 'a.ts', line: 3, note: 'Import it from util' };

test("the newest fix request is yours alone, and a broken one is passed over", () => {
  const comments = [
    { author: 'nate', body: req({ items: [{ ...item, id: 1 }] }), at: '1' },
    { author: 'nate', body: req({ items: [item] }), at: '2' },
    { author: 'nate', body: '<!-- gh-runner:fix {nope -->', at: '3' },
    { author: 'mallory', body: req({ items: [{ ...item, id: 99 }] }), at: '4' },
  ];
  expect(latestFixRequest(comments, 'nate')?.items.map((i) => i.id)).toEqual([7]);
  expect(latestFixRequest(comments, 'someone')).toBeNull();
  expect(latestFixRequest([{ author: 'nate', body: req({ items: [], note: ' also bump the version ' }), at: '1' }], 'nate')).toEqual({ items: [], note: 'also bump the version' });
});

test('a line comment keeps its thread for the answer; a review or your own note gets none', () => {
  const items = fixItems({ items: [item as any, { id: 8, kind: 'review', author: 'kim', body: 'Split this PR.' }], note: 'Rename the flag too' });
  expect(items.map((i) => i.commentId)).toEqual([7, null, null]);
  expect(items[0]).toMatchObject({ path: 'a.ts', line: 3, title: '@sam: Use the helper', fix: 'Import it from util' });
  const prompt = fixPrompt(items, 'You asked for 3 changes on this PR.', 'How to do it');
  expect(prompt).toContain('1. `a.ts:3` @sam: Use the helper');
  expect(prompt).toContain('   How to do it: Import it from util');
  expect(prompt).toContain('2. @kim: Split this PR.');
  expect(prompt.startsWith('You asked for 3 changes on this PR. Work through each one:')).toBe(true);
});

test("a fix request runs on the issue run that opened the PR, or on the PR itself, never on a fork or a busy run", () => {
  const pr = (n: number, fork = false) => ({ url: `https://github.com/a/b/pull/${n}`, repo: 'a/b', number: n, title: `PR ${n}`, branch: `b${n}`, draft: false, fork });
  const run = { url: 'https://github.com/a/b/issues/5', repo: 'a/b', number: 5, title: 'Issue 5', pr: 'https://github.com/a/b/pull/10', startedAt: 't' } as any;
  const out = fixTargets([pr(10), pr(11), pr(12, true)], [run], new Set());
  expect(out.map((t) => t.issue.url)).toEqual(['https://github.com/a/b/issues/5', 'https://github.com/a/b/pull/11']);
  expect(fixTargets([pr(10)], [run], new Set(['https://github.com/a/b/issues/5']))).toEqual([]);
});
