import { expect, test } from 'bun:test';
import { relayPick, type RelayAutoState } from '../src/relay';

const pr = (n: number, o: { repo?: string; at?: string; labels?: string[] } = {}) =>
  ({ url: `https://github.com/${o.repo ?? 'a/b'}/pull/${n}`, repo: o.repo ?? 'a/b', number: n, requestedAt: o.at ?? '2026-12-03T10:00:00Z', labels: o.labels ?? [] }) as any;
const state = (o: Partial<RelayAutoState> = {}): RelayAutoState => ({ since: '2026-12-03T00:00:00Z', tried: new Set(), running: 0, startedToday: 0, ...o });

test('auto relay takes new PRs relay has not run on, oldest first, drafts included', () => {
  const prs = [pr(2, { at: '2026-12-03T12:00:00Z' }), pr(1, { at: '2026-12-03T11:00:00Z' })];
  expect(relayPick(prs, {}, state()).map((p) => p.number)).toEqual([1, 2]);
  // PRs opened before auto was turned on keep the button instead.
  expect(relayPick([pr(3, { at: '2026-12-02T23:00:00Z' })], {}, state())).toEqual([]);
});

test('auto relay never runs twice on a PR, or on one relay already labelled', () => {
  expect(relayPick([pr(1)], {}, state({ tried: new Set(['https://github.com/a/b/pull/1']) }))).toEqual([]);
  expect(relayPick([pr(1, { labels: ['relay:risk-low'] })], {}, state())).toEqual([]);
  // generate's label means relay opened it, not that its pipeline ran.
  expect(relayPick([pr(1, { labels: ['relay:generated'] })], {}, state()).map((p) => p.number)).toEqual([1]);
});

test('auto relay keeps to atOnce runs, stops at the day cap, and keeps to its repos', () => {
  expect(relayPick([pr(1)], {}, state({ running: 5 }))).toEqual([]);
  expect(relayPick([pr(1), pr(2), pr(3)], {}, state({ running: 3 })).map((p) => p.number)).toEqual([1, 2]);
  expect(relayPick([pr(1), pr(2)], { atOnce: 1 }, state()).map((p) => p.number)).toEqual([1]);
  expect(relayPick([pr(1), pr(2)], {}, state({ startedToday: 9 })).map((p) => p.number)).toEqual([1]);
  expect(relayPick([pr(1)], {}, state({ startedToday: 10 }))).toEqual([]);
  expect(relayPick([pr(1)], { perDay: 11 }, state({ startedToday: 10 })).map((p) => p.number)).toEqual([1]);
  expect(relayPick([pr(1, { repo: 'c/d' }), pr(2)], { repos: ['a/b'] }, state()).map((p) => p.number)).toEqual([2]);
});

test("relay's progress lines say which stage it's on and how it ended", async () => {
  const { summarizeProgress } = await import('../src/relay');
  const line = (o: object) => JSON.stringify({ v: 1, at: '2026-12-03T10:00:00Z', pr: 7, ...o });
  const plan = line({ kind: 'plan', stages: ['loop', 'security', 'e2e', 'describe', 'status'] });
  expect(summarizeProgress('')).toBeNull();
  const going = [plan, line({ kind: 'start', stage: 'loop' }), line({ kind: 'end', stage: 'loop' }), line({ kind: 'start', stage: 'security' })].join('\n');
  expect(summarizeProgress(going)).toEqual({ stages: ['loop', 'security', 'e2e', 'describe', 'status'], finished: ['loop'], outcomes: {}, heads: {}, current: 'security' });
  // A half-written last line, a kind it doesn't know and a newer version are skipped.
  expect(summarizeProgress(`${going}\n${line({ kind: 'later' })}\n${JSON.stringify({ v: 2, kind: 'done' })}\n{"v":1,"ki`)?.current).toBe('security');
  const failed = [going, line({ kind: 'end', stage: 'security', error: 'boom' }), line({ kind: 'fail', error: 'security: boom' })].join('\n');
  expect(summarizeProgress(failed)).toMatchObject({ finished: ['loop'], failedStage: 'security', end: 'fail', error: 'security: boom' });
  // A stage that fails and runs again is no longer failed.
  expect(summarizeProgress(`${going}\n${line({ kind: 'end', stage: 'security', error: 'x' })}\n${line({ kind: 'start', stage: 'security' })}`)).not.toHaveProperty('failedStage');
  expect(summarizeProgress(`${going}\n${line({ kind: 'end', stage: 'security' })}\n${line({ kind: 'stop', why: 'e2e found a problem' })}`)).toMatchObject({ finished: ['loop', 'security'], end: 'stop', why: 'e2e found a problem' });
});

test('relay runs get their progress file through $RELAY_PROGRESS', async () => {
  const { rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { startRelay, relayProgress } = await import('../src/relay');
  const { listRuns } = await import('../src/actions');
  const file = join(process.env.GH_REVIEW_HOME!, 'config.json');
  writeFileSync(file, JSON.stringify({ checkouts: {}, checks: [], relay: { command: ['sh', '-c', 'echo \'{"v":1,"kind":"plan","stages":["loop"]}\' >> "$RELAY_PROGRESS"'] } }));
  const pr = { url: 'https://github.com/a/progress/pull/1', repo: 'a/progress', number: 1, title: 't', author: 'me' } as any;
  const run = () => listRuns().find((r) => r.prUrl === pr.url)!;
  try {
    await startRelay(pr);
    for (let i = 0; i < 50 && run().status === 'running'; i++) await Bun.sleep(20);
  } finally {
    rmSync(file);
  }
  expect(await relayProgress(run())).toEqual({ stages: ['loop'], finished: [], outcomes: {}, heads: {} });
});

test('each stage keeps how it came out, so an e2e that never booted shows as an error', async () => {
  const { summarizeProgress } = await import('../src/relay');
  const line = (o: object) => JSON.stringify({ v: 1, ...o });
  const text = [line({ kind: 'plan', stages: ['loop', 'e2e'] }), line({ kind: 'end', stage: 'loop', status: 'clean', head: 'h2' }), line({ kind: 'end', stage: 'e2e', status: 'error' }), line({ kind: 'done' })].join('\n');
  expect(summarizeProgress(text)).toMatchObject({ finished: ['loop', 'e2e'], outcomes: { loop: 'clean', e2e: 'error' }, heads: { loop: 'h2' }, end: 'done' });
});

test('the PR page shows a stage done at an older commit as out of date, and says the head moved', async () => {
  const { relayBar } = await import('../public/relay.js');
  const progress = { stages: ['loop', 'status'], finished: ['loop', 'status'], outcomes: { loop: 'clean', status: 'findings' }, heads: { loop: 'e9c10d2aaaa', status: '52b8541bbbb' }, end: 'done' };
  const run = { label: 'relay status', status: 'done', startedAt: '2026-12-04T01:29:00Z', progress };
  const moved = relayBar({ ...run, prHead: '52b8541bbbb' });
  expect(moved).toContain('rl-pill done old');
  expect(moved).toContain('clean at e9c10d2, not the head 52b8541');
  expect(moved).toContain('Head moved to 52b8541');
  expect(moved).not.toContain('warn old');
  // At the head, nothing is out of date.
  const current = relayBar({ ...run, prHead: 'e9c10d2aaaa', progress: { ...progress, heads: { loop: 'e9c10d2aaaa', status: 'e9c10d2aaaa' } } });
  expect(current).not.toContain(' old');
  expect(current).toContain('Done');
});

test('one stage reruns through $RELAY_ONLY, and a whole run clears it', async () => {
  const { rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { startRelay } = await import('../src/relay');
  const { listRuns } = await import('../src/actions');
  const file = join(process.env.GH_REVIEW_HOME!, 'config.json');
  writeFileSync(file, JSON.stringify({ checkouts: {}, checks: [], relay: { command: ['sh', '-c', 'case "$1" in -h) echo "  -only string";; *) echo "only=[$RELAY_ONLY]";; esac', 'run'] } }));
  const pr = { url: 'https://github.com/a/only/pull/1', repo: 'a/only', number: 1, title: 't', author: 'me' } as any;
  const run = () => listRuns().find((r) => r.prUrl === pr.url)!;
  const settle = async () => {
    for (let i = 0; i < 250 && run().status === 'running'; i++) await Bun.sleep(20);
  };
  const was = process.env.RELAY_ONLY;
  process.env.RELAY_ONLY = 'loop';
  try {
    await expect(startRelay(pr, false, 'nope')).rejects.toThrow("isn't a relay stage");
    expect((await startRelay(pr, false, 'e2e')).label).toBe('relay e2e');
    await settle();
    expect(run().tail).toBe('only=[e2e]');
    await startRelay(pr);
    await settle();
    expect(run().tail).toBe('only=[]');
    // The check runs a ~ path the way the run itself does.
    const { mkdtempSync, chmodSync } = await import('node:fs');
    const { homedir } = await import('node:os');
    const { basename } = await import('node:path');
    const dir = mkdtempSync(join(homedir(), '.gh-review-test-'));
    try {
      writeFileSync(join(dir, 'relay'), '#!/bin/sh\ncase "$2" in -h) echo "  -only string";; *) echo "only=[$RELAY_ONLY]";; esac\n');
      chmodSync(join(dir, 'relay'), 0o755);
      writeFileSync(file, JSON.stringify({ checkouts: {}, checks: [], relay: { command: [`~/${basename(dir)}/relay`, 'run'] } }));
      await startRelay(pr, false, 'e2e');
      await settle();
      expect(run().tail).toBe('only=[e2e]');
    } finally {
      rmSync(dir, { recursive: true });
    }
    // A relay built before --only would run everything, so one stage is refused instead.
    writeFileSync(file, JSON.stringify({ checkouts: {}, checks: [], relay: { command: ['sh', '-c', 'echo usage', 'run'] } }));
    await expect(startRelay(pr, false, 'e2e')).rejects.toThrow('predates --only');
  } finally {
    rmSync(file);
    if (was === undefined) delete process.env.RELAY_ONLY;
    else process.env.RELAY_ONLY = was;
  }
});

test('one stage run again keeps the rest of the run it follows', async () => {
  const { summarizeProgress } = await import('../src/relay');
  const line = (o: object) => JSON.stringify({ v: 1, ...o });
  const full = [line({ kind: 'plan', stages: ['loop', 'e2e', 'status'] }), line({ kind: 'end', stage: 'loop', status: 'findings' }), line({ kind: 'end', stage: 'e2e', status: 'error' }), line({ kind: 'done' })];
  const again = [line({ kind: 'plan', stages: ['e2e'] }), line({ kind: 'start', stage: 'e2e' })];
  expect(summarizeProgress([...full, ...again].join('\n'))).toEqual({ stages: ['loop', 'e2e', 'status'], finished: ['loop'], outcomes: { loop: 'findings' }, heads: {}, current: 'e2e', only: 'e2e' });
  const done = [...full, ...again, line({ kind: 'end', stage: 'e2e', status: 'clean' }), line({ kind: 'stop', why: 'ran e2e only' })];
  expect(summarizeProgress(done.join('\n'))).toMatchObject({ outcomes: { loop: 'findings', e2e: 'clean' }, end: 'stop', why: 'ran e2e only' });
});

test('relay runs from your checkout of the repo, so it reads the .relay.yaml there', async () => {
  const { mkdtempSync, realpathSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { startRelay } = await import('../src/relay');
  const { listRuns } = await import('../src/actions');
  const file = join(process.env.GH_REVIEW_HOME!, 'config.json');
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), 'checkout-')));
  const pr = { url: 'https://github.com/a/cwd/pull/1', repo: 'a/cwd', number: 1, title: 't', author: 'me' } as any;
  const run = () => listRuns().find((r) => r.prUrl === pr.url)!;
  try {
    writeFileSync(file, JSON.stringify({ checkouts: { 'a/cwd': checkout }, checks: [], relay: { command: ['sh', '-c', 'pwd'] } }));
    await startRelay(pr);
    for (let i = 0; i < 250 && run().status === 'running'; i++) await Bun.sleep(20);
    expect(run().tail).toBe(checkout);
  } finally {
    rmSync(file);
    rmSync(checkout, { recursive: true });
  }
});

test('a failed or stopped run says how it ended, in full, with the stage', async () => {
  const { relayBar, relayEnd } = await import('../public/relay.js');
  const long = 'relay loop already stopped at head 425c198 with 1 Important finding open: Blanket 402 exclusion hides a block (a.ts:111). Resolve its thread on GitHub';
  const base = { label: 'relay loop', startedAt: '2026-12-08T23:50:00Z', prHead: 'h' };
  const failed = { ...base, status: 'failed', progress: { stages: ['loop'], finished: [], outcomes: {}, heads: {}, failedStage: 'loop', end: 'fail', error: `loop: ${long}` } };
  expect(relayEnd(failed)).toEqual({ text: `Failed in Review loop: ${long}`, tone: 'fail' });
  const bar = relayBar(failed);
  expect(bar).toContain(`<div class="rl-msg fail">Failed in Review loop: ${long}</div>`);
  expect(bar).toContain('data-log');
  // A stop is a person's turn, not a failure, and keeps relay's reason.
  const stopped = { ...base, status: 'done', progress: { stages: ['loop'], finished: ['loop'], outcomes: { loop: 'stuck' }, heads: {}, only: 'loop', end: 'stop', why: long } };
  expect(relayEnd(stopped)).toEqual({ text: `Stopped after Review loop: ${long}`, tone: 'stop' });
  expect(relayBar(stopped)).not.toContain('Done');
  // An older relay with no progress shows its output's tail.
  expect(relayEnd({ ...base, status: 'failed', tail: 'a\nboom' }).text).toBe('Failed: a\nboom');
  // Nothing while it runs or after it ends well.
  expect(relayEnd({ ...base, status: 'running', progress: failed.progress }).text).toBe('');
  expect(relayEnd({ ...base, status: 'done', progress: { stages: ['status'], finished: ['status'], outcomes: {}, heads: {}, end: 'done' } }).text).toBe('');
  expect(relayBar({ ...base, status: 'running', progress: failed.progress })).not.toContain('data-log');
});

test("a run's log is the end of its output and its stderr", async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { runLog } = await import('../src/actions');
  const dir = mkdtempSync(join(tmpdir(), 'runlog-'));
  const log = join(dir, 'r.log');
  const run = { log } as any;
  expect(await runLog(run)).toBe('');
  writeFileSync(log, 'one\ntwo\n');
  writeFileSync(`${log}.err`, 'relay run: loop: boom\n');
  expect(await runLog(run)).toBe('one\ntwo\n\n--- stderr ---\nrelay run: loop: boom');
  expect(await runLog(run, 4)).toBe('…\ntwo\n\n--- stderr ---\n…\noom');
});

test('with relay watch, the button asks: go on from where relay stopped, or start over once handed off or never run', async () => {
  const { relayAsk, askPending, ASK_HOLD_MS } = await import('../src/relay');
  expect(relayAsk([])).toBe('relay rerun');
  expect(relayAsk(['relay:generated'])).toBe('relay rerun');
  expect(relayAsk(['relay:review-stuck'])).toBe('relay continue');
  expect(relayAsk(['relay:e2e-fail', 'relay:review-clean'])).toBe('relay continue');
  expect(relayAsk(['relay:handoff', 'relay:review-clean'])).toBe('relay rerun');
  // One stage is always a rerun of that stage.
  expect(relayAsk(['relay:review-stuck'], 'e2e')).toBe('relay rerun e2e');
  // A posted ask holds the button at its head for a while, then lets go; a new head lets go at once.
  const sent = { body: 'relay continue', at: '2026-12-16T10:00:00Z', head: 'abc', url: 'u' };
  const at = Date.parse(sent.at);
  expect(askPending(sent, 'abc', at + 60_000)).toBe(sent);
  expect(askPending(sent, 'def', at + 60_000)).toBeUndefined();
  expect(askPending(sent, 'abc', at + ASK_HOLD_MS)).toBeUndefined();
  expect(askPending(undefined, 'abc', at)).toBeUndefined();
});

test("relay watch's page: its runs by PR, with progress only from a log on this machine", async () => {
  const { watchRuns } = await import('../src/relay');
  const plan = JSON.stringify({ v: 1, kind: 'plan', stages: ['loop', 'e2e'] });
  const start = JSON.stringify({ v: 1, kind: 'start', stage: 'e2e' });
  const files: Record<string, string> = { '/w/logs/a_b_7_abc.log.progress.jsonl': `${plan}\n${start}` };
  const status = {
    paused: true,
    looked: '2026-12-16T10:00:00Z',
    running: [
      { repo: 'a/b', pr: 7, head: 'abc', started: '2026-12-16T09:58:00Z', log: '/w/logs/a_b_7_abc.log' },
      // From another box: the log isn't here, so no progress.
      { repo: 'a/b', pr: 8, head: 'def', started: '2026-12-16T09:59:00Z', log: '/elsewhere/a_b_8.log' },
      // Not a run's log, or not a repo: left alone.
      { repo: 'a/b', pr: 9, head: 'x', started: '', log: '/etc/passwd' },
      { repo: '../x', pr: 1, head: 'x', started: '', log: '' },
    ],
  };
  const w = watchRuns(status, (f) => files[f] ?? null);
  expect(w.paused).toBe(true);
  expect(Object.keys(w.runs)).toEqual(['https://github.com/a/b/pull/7', 'https://github.com/a/b/pull/8', 'https://github.com/a/b/pull/9']);
  expect(w.runs['https://github.com/a/b/pull/7']).toMatchObject({ head: 'abc', progress: { current: 'e2e', stages: ['loop', 'e2e'] } });
  expect(w.runs['https://github.com/a/b/pull/8'].progress).toBeNull();
  expect(w.runs['https://github.com/a/b/pull/9'].progress).toBeNull();
  expect(watchRuns(null, () => null)).toEqual({ paused: false, looked: '', runs: {} });
});

test("relay watch's page that doesn't answer is an error, not a throw", async () => {
  const { watchStatus } = await import('../src/relay');
  const s = await watchStatus('http://127.0.0.1:1');
  expect(s.runs).toEqual({});
  expect(s.error).toContain('127.0.0.1:1');
});
