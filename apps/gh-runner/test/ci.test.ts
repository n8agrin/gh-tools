import { expect, test } from 'bun:test';
import { settle } from '../src/config';
import { ciPrompt, ciState, type Check } from '../src/ci';

const c = (name: string, status: string, conclusion: string | null, url = '') => ({ name, status, conclusion, url }) as Check;

test('CI is pending until every check is done, and only the newest run of a check counts', () => {
  expect(ciState([]).state).toBe('none');
  expect(ciState([c('lint', 'completed', 'success'), c('test', 'in_progress', null)]).state).toBe('pending');
  expect(ciState([c('test', 'completed', 'success'), c('test', 'completed', 'failure')]).state).toBe('pass');
  const red = ciState([c('test', 'completed', 'failure'), c('lint', 'completed', 'skipped'), c('test', 'completed', 'success')]);
  expect(red.state).toBe('fail');
  expect(red.failed.map((x) => x.name)).toEqual(['test']);
  expect(ciState([c('e2e', 'completed', 'cancelled')]).state).toBe('fail');
});

test('the CI prompt points the agent at each failed job log', () => {
  const p = ciPrompt([c('test', 'completed', 'failure', 'https://github.com/a/b/actions/runs/1/job/99'), c('ext', 'completed', 'failure', 'https://ci.example/x')], 'a/b', 1);
  expect(p).toContain('`gh run view --job 99 --log-failed --repo a/b`');
  expect(p).toContain('- ext (failure): https://ci.example/x\n');
  expect(p).toContain('Never skip');
});

test('CI runs after review by default, three tries, ninety minutes a commit', () => {
  const s = settle({ repos: { 'a/b': { checkout: '/x' } } });
  expect([s.ci, s.ciRounds, s.ciMinutes]).toEqual([true, 3, 90]);
});
