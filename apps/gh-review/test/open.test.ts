import { expect, test } from 'bun:test';
// @ts-ignore plain JS module shared with the pages
import { GITHUB_TAB, openLink } from '../public/open.js';

test('every GitHub link opens in the one named tab, keeping the opener so the name finds it again', () => {
  const opened: unknown[] = [];
  (globalThis as any).window = { open: (...a: unknown[]) => opened.push(a) };
  try {
    openLink('https://github.com/o/r/pull/1');
    openLink('https://github.com/o/r/pull/2');
  } finally {
    delete (globalThis as any).window;
  }
  expect(opened).toEqual([
    ['https://github.com/o/r/pull/1', GITHUB_TAB],
    ['https://github.com/o/r/pull/2', GITHUB_TAB],
  ]);
});
