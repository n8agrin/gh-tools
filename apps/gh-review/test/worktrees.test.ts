import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewIdOf, serial, staleReviewDirs, sweepWorktrees } from '../src/worktrees';
import { run } from '../src/review';

test('serial runs one clone\'s steps one at a time, and a failed step does not stop the next', async () => {
  const log: string[] = [];
  const step = (name: string, ms: number, fail = false) => async () => {
    log.push(`${name} start`);
    await Bun.sleep(ms);
    log.push(`${name} end`);
    if (fail) throw new Error(name);
  };
  const a = serial('clone', step('a', 30, true));
  const b = serial('clone', step('b', 5));
  const other = serial('other', step('o', 1));
  await expect(a).rejects.toThrow('a');
  await b;
  await other;
  const mine = log.filter((l) => !l.startsWith('o'));
  expect(mine).toEqual(['a start', 'a end', 'b start', 'b end']);
  // Another clone doesn't wait for this one.
  expect(log.indexOf('o end')).toBeLessThan(log.indexOf('a end'));
});

test('a review worktree is stale unless its review is running; chat worktrees are never swept', () => {
  expect(reviewIdOf('/w/exploreomni-omni-77117-238')).toBe(238);
  expect(reviewIdOf('/w/chat-exploreomni-omni-77117')).toBeNull();
  const root = '/w';
  const listed = ['/src/omni', '/w/a-b-1-10', '/w/a-b-2-11', '/w/chat-a-b-3', '/elsewhere/a-b-4-12'];
  const present = ['/w/a-b-1-10', '/w/a-b-2-11', '/w/chat-a-b-3', '/w/a-b-5-13', '/w/notes'];
  const r = staleReviewDirs(listed, present, root, (id) => id === 11);
  expect(r.registered).toEqual(['/w/a-b-1-10']);
  expect(r.loose).toEqual(['/w/a-b-5-13']);
});

test('sweepWorktrees removes what unfinished reviews left and keeps running ones and chats', async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gh-review-sweep-')));
  try {
    const clone = join(tmp, 'clone');
    const root = join(tmp, 'worktrees');
    mkdirSync(clone);
    mkdirSync(root);
    const git = async (...args: string[]) => {
      const r = await run(['git', ...args], clone);
      if (r.code !== 0) throw new Error(r.err);
    };
    await git('init', '--quiet');
    await git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'x');
    for (const name of ['o-r-1-10', 'o-r-2-11', 'chat-o-r-3']) await git('worktree', 'add', '--detach', '--quiet', join(root, name));
    mkdirSync(join(root, 'o-r-4-12'));
    const said: string[] = [];
    const n = await sweepWorktrees([clone], root, (id) => id === 11, (args, cwd) => run(args, cwd), (l) => said.push(l));
    expect(n).toBe(2);
    expect(existsSync(join(root, 'o-r-1-10'))).toBe(false);
    expect(existsSync(join(root, 'o-r-4-12'))).toBe(false);
    expect(existsSync(join(root, 'o-r-2-11'))).toBe(true);
    expect(existsSync(join(root, 'chat-o-r-3'))).toBe(true);
    const list = await run(['git', 'worktree', 'list', '--porcelain'], clone);
    expect(list.out).not.toContain('o-r-1-10');
    expect(said).toEqual(['removed 2 worktrees left by reviews that never finished']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
