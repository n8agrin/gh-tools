import { expect, test } from 'bun:test';
import { settle } from '../src/config';
import { parseResult } from '../src/result';
import { addWorktree, branchFor, claudeArgs, requestReview, fill, resultComment, sessionStarted } from '../src/worker';

test('branchFor makes a short readable branch from the issue', () => {
  expect(branchFor('agent/', { number: 12, title: 'Export button does nothing on Safari!' })).toBe('agent/12-export-button-does-nothing-on-safari');
  expect(branchFor('nate-claude/', { number: 3, title: '???' })).toBe('nate-claude/3');
  expect(branchFor('agent/', { number: 4, title: 'a'.repeat(39) + ' b' })).toBe(`agent/4-${'a'.repeat(39)}`);
});

test('fill leaves unknown placeholders alone', () => {
  expect(fill('{path} {branch} {nope}', { path: '/x', branch: 'b' })).toBe('/x b {nope}');
});

test('the agent can never push or open a PR itself, and gets the session id and model', () => {
  const s = settle({ repos: { 'a/b': { checkout: '/x' } }, model: 'opus' });
  const args = claudeArgs(s, 'p', 'sid');
  expect(args).toContain('Bash(git push:*)');
  expect(args).toContain('Bash(gh pr create:*)');
  expect(args.slice(args.indexOf('--session-id'), args.indexOf('--session-id') + 2)).toEqual(['--session-id', 'sid']);
  expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'opus']);
  expect(claudeArgs(settle({ repos: { 'a/b': { checkout: '/x' } } }), 'p', 's')).not.toContain('--model');
});

test('parseResult refuses results the runner cannot act on', () => {
  expect(() => parseResult(null)).toThrow();
  expect(() => parseResult({ status: 'maybe', summary: 'x' })).toThrow();
  expect(() => parseResult({ status: 'done', summary: ' ' })).toThrow();
  expect(() => parseResult({ status: 'blocked', summary: 'x' })).toThrow('question');
  expect(parseResult({ status: 'done', summary: 'Fixed.' }).status).toBe('done');
});

test("a blocked comment leads with the question, since that's the line Today shows", () => {
  const c = resultComment({ status: 'blocked', summary: 'Two ways to do it.', question: 'Keep the old flag?' }, 'agent/1', null);
  expect(c.split('\n')[0]).toBe('**Question:** Keep the old flag?');
  const d = resultComment({ status: 'done', summary: 'Fixed it.', skipped: [{ finding: 'f', reason: 'r' }] }, 'agent/1', null);
  expect(d).toContain('- f: r');
});

test('a done PR description carries the result for gh-review to read back, even with dashes in it', async () => {
  const { prBody } = await import('../src/worker');
  const { decodeResult } = await import('../src/result');
  const r = { status: 'done' as const, summary: 'Fixed --flag --> parsing.', tests: [{ command: 'bun test', passed: true }], skipped: [{ finding: 'x', reason: 'y' }] };
  const body = prBody({ repo: 'a/b', number: 4 }, r);
  expect(body.startsWith('Fixes a/b#4.')).toBe(true);
  expect(body).toContain('- passed: `bun test`');
  expect(body.split('\n').pop()!.match(/--/g)?.length).toBe(2);
  expect(decodeResult(body)).toEqual(r);
  expect(decodeResult(prBody({ repo: 'a/b', number: 4 }, null))).toBeNull();
});

test('a session counts as started only once claude logged its init line for it', () => {
  const init = (id: string) => JSON.stringify({ type: 'system', subtype: 'init', session_id: id });
  const hook = JSON.stringify({ type: 'system', subtype: 'hook_started', session_id: 's1' });
  const failed = JSON.stringify({ type: 'result', subtype: 'error_during_execution', session_id: 's1' });
  expect(sessionStarted('', 's1')).toBe(false);
  expect(sessionStarted([hook, failed].join('\n'), 's1')).toBe(false);
  expect(sessionStarted([init('s0'), hook].join('\n'), 's1')).toBe(false);
  expect(sessionStarted([hook, init('s1')].join('\n'), 's1')).toBe(true);
});

test('a worktree setup that fails partway leaves no folder or branch, so the retry runs setup again', async () => {
  const { mkdtempSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'gh-runner-wt-'));
  const sh = (cmd: string, cwd = root) => Bun.spawnSync(['sh', '-c', cmd], { cwd }).exitCode;
  sh('git init -q -b main origin && git -C origin -c user.email=t@t -c user.name=t commit -q --allow-empty -m init && git clone -q origin clone');
  const checkout = join(root, 'clone');
  const path = join(root, 'wt');
  const s = settle({ repos: { 'a/b': { checkout, worktree: ['sh', '-c', 'git worktree add -q -b {branch} {path} origin/{base} && echo "yarn: command not found" >&2 && exit 1'] } } });
  await expect(addWorktree(s, { repo: 'a/b' }, 'agent/1', path)).rejects.toThrow('yarn: command not found');
  expect(existsSync(path)).toBe(false);
  expect(sh('git rev-parse --verify --quiet refs/heads/agent/1', checkout)).not.toBe(0);
});

test("a done run's PR goes to gh-review's Run review endpoint as JSON, and its refusal comes back as the error", async () => {
  const seen: { body: unknown; type: string | null; origin: string | null }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      seen.push({ body: await req.json(), type: req.headers.get('content-type'), origin: req.headers.get('origin') });
      return seen.length === 1 ? Response.json({ id: 7 }) : Response.json({ error: 'not a PR URL' }, { status: 400 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    expect(await requestReview(base, 'https://github.com/a/b/pull/1')).toBe(7);
    expect(seen[0]).toEqual({ body: { url: 'https://github.com/a/b/pull/1' }, type: 'application/json', origin: null });
    await expect(requestReview(base, 'x')).rejects.toThrow('not a PR URL');
  } finally {
    server.stop(true);
  }
  await expect(requestReview(base, 'https://github.com/a/b/pull/1')).rejects.toThrow();
});

test('reviews go to gh-review on its usual port unless turned off', () => {
  const repos = { 'a/b': { checkout: '/x' } };
  expect(settle({ repos }).review).toBe('http://127.0.0.1:4790');
  expect(settle({ repos, review: 'http://box:4790/' }).review).toBe('http://box:4790');
  expect(settle({ repos, review: false }).review).toBeNull();
});
