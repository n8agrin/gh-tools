import { expect, test } from 'bun:test';
// @ts-ignore plain JS module shared with the page
import { columnOrder, keepSelection, LOOSE, nearestTo, swimlanes } from '../public/boardnav.js';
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

test('grouped by stack, each stack is a lane, newest first, its layers bottom first in their stages, loose PRs last', () => {
  // Newest first: lone 9, layer 2 of stack a, lone 8, layer 1, then stack x's two layers.
  const cards = [pr(9, 'z', 'main'), pr(2, 'b', 'a'), pr(8, 'y', 'main'), pr(1, 'a', 'main'), pr(5, 'x2', 'x'), pr(4, 'x', 'main')];
  const stage: Record<number, string> = { 9: 'hunt', 2: 'out', 8: 'ship', 1: 'out', 5: 'hunt', 4: 'blocked' };
  const lanes = swimlanes(cards, findStacks(cards), (p: any) => stage[p.number]);
  const nums = (ps: any[] | undefined) => (ps ?? []).map((p) => p.number);
  expect(lanes.map((l: any) => l.id)).toEqual(['o/app/1', 'o/app/4', LOOSE]);
  expect(nums(lanes[0].cells.out)).toEqual([1, 2]);
  expect(nums(lanes[1].cells.hunt)).toEqual([5]);
  expect(nums(lanes[1].cells.blocked)).toEqual([4]);
  expect(lanes[2].stack).toBe(null);
  expect(nums(lanes[2].cells.hunt)).toEqual([9]);
  expect(nums(lanes[2].cells.ship)).toEqual([8]);
});
