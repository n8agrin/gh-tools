import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { listRuns, resumeRuns, startAction } = await import('../src/actions');
const { saveRun } = await import('../src/db');

const pr = (n: number) => ({ url: `https://github.com/a/resume/pull/${n}`, repo: 'a/resume', number: n, title: 't', author: 'me' }) as any;
const runOf = (n: number) => listRuns().find((r) => r.prUrl === pr(n).url)!;
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(20);
};

test('an action keeps its pid and leaves its exit code beside the log', async () => {
  const run = await startAction({ key: 'z', label: 'Z', command: ['sh', '-c', 'echo hi; exit 3'] }, pr(1));
  expect(run.pid).toBeGreaterThan(0);
  await until(() => runOf(1).status !== 'running');
  expect(runOf(1)).toMatchObject({ status: 'failed', tail: 'hi' });
  expect((await Bun.file(`${run.log}.exit`).text()).trim()).toBe('3');
});

test('a restarted server keeps a run that is still going, and finishes it from its exit code', async () => {
  const log = join(process.env.GH_REVIEW_HOME!, 'resume.log');
  writeFileSync(log, 'relay at e2e\n');
  // Stands in for a run an earlier server started: it writes its exit code when it ends.
  const proc = spawn('sh', ['-c', `sleep 0.3; echo 0 > "${log}.exit"`], { detached: true, stdio: 'ignore' });
  saveRun({ action: 'relay', label: 'relay', prUrl: pr(2).url, status: 'running', startedAt: new Date().toISOString(), log, pid: proc.pid });
  await resumeRuns(20);
  expect(runOf(2).status).toBe('running');
  await until(() => runOf(2).status !== 'running');
  expect(runOf(2)).toMatchObject({ status: 'done', tail: 'relay at e2e' });

  // Gone with no exit code: it failed, and says why there's no code.
  saveRun({ action: 'relay', label: 'relay', prUrl: pr(3).url, status: 'running', startedAt: new Date().toISOString(), log: join(process.env.GH_REVIEW_HOME!, 'gone.log'), pid: 2 ** 22 + 7 });
  await resumeRuns(20);
  expect(runOf(3).status).toBe('failed');
  expect(runOf(3).tail).toContain('without an exit code');

  // Killed before it could write its exit code, maybe left a zombie: it ends as failed, not running forever.
  const hung = spawn('sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' });
  saveRun({ action: 'relay', label: 'relay', prUrl: pr(4).url, status: 'running', startedAt: new Date().toISOString(), log: join(process.env.GH_REVIEW_HOME!, 'hung.log'), pid: hung.pid });
  await resumeRuns(20);
  expect(runOf(4).status).toBe('running');
  process.kill(-hung.pid!, 'SIGKILL');
  await until(() => runOf(4).status !== 'running');
  expect(runOf(4).status).toBe('failed');
});
