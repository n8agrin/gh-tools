import { expect, test } from 'bun:test';
// @ts-ignore plain JS module shared with the page
import { columnOrder, keepSelection, nearestTo } from '../public/boardnav.js';
// @ts-ignore plain JS module shared with the page
import { findStacks } from '../public/stacks.js';

const pr = (number: number, headRef: string, baseRef: string) => ({ url: `o/app/${number}`, number, repo: 'o/app', headRef, baseRef, defaultBranch: 'main' });

test('j and k walk a column in the order it is drawn, a stack bottom first where its newest layer sits', () => {
  // Newest first: 9, then stack layer 3, a lone 8, then layers 1 and 2.
  const cards = [pr(9, 'z', 'main'), pr(3, 'c', 'b'), pr(8, 'y', 'main'), pr(1, 'a', 'main'), pr(2, 'b', 'a')];
  const rows = columnOrder(cards, findStacks(cards)).filter((it: any) => !it.ladder);
  expect(rows.map((p: any) => p.number)).toEqual([9, 1, 2, 3, 8]);
});

test('the selection stays on its PR, and a PR that leaves hands it to the card now in its place', () => {
  const cols = [
    { key: 'hunt', rows: [{ url: 'a' }, { url: 'b' }] },
    { key: 'waiting', rows: [{ url: 'c' }, { url: 'd' }, { url: 'e' }] },
  ];
  expect(keepSelection(cols, 'd', { col: 'hunt', i: 0 })).toBe('d');
  expect(keepSelection(cols, 'gone', { col: 'waiting', i: 1 })).toBe('d');
  expect(keepSelection(cols, 'gone', { col: 'waiting', i: 7 })).toBe('e');
  expect(keepSelection(cols, 'gone', { col: 'ship', i: 0 })).toBe('a');
  expect(keepSelection([{ key: 'hunt', rows: [] }], 'gone', null)).toBe(null);
});

test('h and l land on the card level with the selected one', () => {
  expect(nearestTo(300, [[0, 100], [110, 260], [270, 520]])).toBe(2);
  expect(nearestTo(110, [[0, 100], [110, 260]])).toBe(0);
  expect(nearestTo(50, [])).toBe(-1);
});
