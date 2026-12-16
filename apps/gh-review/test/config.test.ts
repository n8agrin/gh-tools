import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const file = join(process.env.GH_REVIEW_HOME!, 'config.json');
const { CONFIG, appPath, configFile, loadConfig, EXAMPLE, pageConfig } = await import('../src/config');
const { loadActions } = await import('../src/actions');

test('runs on the example until you have your own config', async () => {
  expect(CONFIG).toBe(file);
  expect(configFile()).toBe(EXAMPLE);
  const c = await loadConfig();
  expect(c.checks.some((x) => x.key === 'brief')).toBe(true);
  // Nothing is optional, and How this works and Narration are gone.
  expect(c.checks.filter((x) => x.optional)).toEqual([]);
  expect(c.checks.some((x) => x.key === 'explain' || x.key === 'narrate')).toBe(false);
});

test('reads your config from ~/.gh-review/config.json, actions included', async () => {
  writeFileSync(file, JSON.stringify({ checkouts: { 'a/b': '~/src/b' }, checks: [], actions: [{ key: 'x', label: 'X', command: ['echo', '{url}'] }] }));
  expect(configFile()).toBe(file);
  expect((await loadConfig()).checkouts['a/b']).toBe('~/src/b');
  expect((await loadActions()).map((a) => a.key)).toEqual(['x']);
});

test('prompt paths are relative to the app unless absolute or under ~', () => {
  expect(appPath('prompts/check.md')).toEndWith('/apps/gh-review/prompts/check.md');
  expect(appPath('/x/y.md')).toBe('/x/y.md');
  expect(appPath('~/p.md')).not.toStartWith('~');
});

test('the pages get the bug-pass label, the board review and the default repo from your config', async () => {
  writeFileSync(file, JSON.stringify({ checkouts: { 'a/b': '~/b', 'c/d': '~/d' }, checks: [] }));
  expect(await pageConfig()).toEqual({ reviewedLabel: null, boardReview: [], relay: false, relayWatch: false, defaultRepo: 'a/b' });
  writeFileSync(file, JSON.stringify({ checkouts: { 'a/b': '~/b' }, checks: [], reviewedLabel: 'bug-pass', boardReview: ['bughunt'], relay: {}, defaultRepo: 'c/d' }));
  expect(await pageConfig()).toEqual({ reviewedLabel: 'bug-pass', boardReview: ['bughunt'], relay: true, relayWatch: false, defaultRepo: 'c/d' });
  writeFileSync(file, JSON.stringify({ checkouts: {}, checks: [], relay: { watch: true } }));
  expect(await pageConfig()).toMatchObject({ relay: true, relayWatch: true });
});

test("relay runs only once your config turns it on, with the PR filled into its command", async () => {
  const { startRelay, RELAY_RUN } = await import('../src/relay');
  const { listRuns } = await import('../src/actions');
  const pr = { url: 'https://github.com/a/b/pull/7', repo: 'a/b', number: 7, title: 't', author: 'me' } as any;
  writeFileSync(file, JSON.stringify({ checkouts: {}, checks: [] }));
  await expect(startRelay(pr)).rejects.toThrow('relay is off');
  expect(RELAY_RUN).toEqual(['relay', 'run', '--repo', '{repo}', '{number}']);
  writeFileSync(file, JSON.stringify({ checkouts: {}, checks: [], relay: { command: ['echo', 'relay', '--repo', '{repo}', '{number}'] } }));
  const run = await startRelay(pr);
  expect(run).toMatchObject({ action: 'relay', prUrl: pr.url, status: 'running' });
  // A second click while it runs doesn't start another.
  expect((await startRelay(pr)).startedAt).toBe(run.startedAt);
  for (let i = 0; i < 50 && listRuns().find((r) => r.prUrl === pr.url)?.status === 'running'; i++) await Bun.sleep(20);
  expect(listRuns().find((r) => r.prUrl === pr.url && r.action === 'relay')).toMatchObject({ status: 'done', tail: 'relay --repo a/b 7' });
});

test('the example config names nobody\'s repos, labels or skills', async () => {
  const ex = await Bun.file(EXAMPLE).json();
  // The example's placeholder repo isn't a real default.
  writeFileSync(file, JSON.stringify(ex));
  expect((await pageConfig()).defaultRepo).toBeNull();
  expect(Object.keys(ex.checkouts)).toEqual(['owner/repo']);
  expect(ex.reviewedLabel).toBeUndefined();
  expect(ex.red).toEqual([]);
  expect(JSON.stringify(ex)).not.toMatch(/omni|bug-hunt|nate/i);
});

test('every prompt and schema the example config names exists', async () => {
  const ex = await Bun.file(EXAMPLE).json();
  for (const c of ex.checks) for (const p of [c.prompt, c.schema].filter(Boolean)) expect(await Bun.file(appPath(p)).exists()).toBe(true);
  for (const s of ex.checks.map((c: any) => c.schema).filter(Boolean)) JSON.parse(await Bun.file(appPath(s)).text());
});

test('an older config trades merge, signal, help and description for one brief', async () => {
  const { upgradeChecks } = await import('../src/config');
  const c = (key: string) => ({ key, label: key });
  expect(upgradeChecks([c('merge'), c('help'), c('explain'), c('signal'), c('check')]).map((x) => x.key)).toEqual(['brief', 'explain', 'check']);
  expect(upgradeChecks([c('explain'), c('brief'), c('signal')]).map((x) => x.key)).toEqual(['explain', 'brief']);
  expect(upgradeChecks([c('explain')]).map((x) => x.key)).toEqual(['explain']);
});
