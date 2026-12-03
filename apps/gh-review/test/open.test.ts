import { expect, test } from 'bun:test';
// @ts-ignore plain JS module shared with the pages
import { GITHUB_TAB, githubTarget, openLink } from '../public/open.js';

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

test('plain clicks on GitHub links go to the shared tab; modifier clicks and other links are left alone', () => {
  const click = (href: string, extra = {}) => ({ defaultPrevented: false, button: 0, target: { closest: (sel: string) => (href.startsWith('https://github.com/') && sel.includes('github.com') ? { href } : null) }, ...extra });
  expect(githubTarget(click('https://github.com/o/r/blob/s/a.ts#L3'))).toBe('https://github.com/o/r/blob/s/a.ts#L3');
  expect(githubTarget(click('https://github.com/o/r/pull/1', { metaKey: true }))).toBeNull();
  expect(githubTarget(click('https://github.com/o/r/pull/1', { button: 1 }))).toBeNull();
  expect(githubTarget(click('https://example.com/x'))).toBeNull();
});
