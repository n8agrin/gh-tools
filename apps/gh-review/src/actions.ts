// Per-PR actions come from "actions" in your config so you can plug in any Claude skill or shell command
// without touching the app. {url}, {repo}, {number}, {title}, {author} are filled in per PR.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { HOME, listRuns, saveRun } from './db';
import type { ReviewPR } from './github';
import { expand, loadConfig, ROOT } from './config';

export interface Action {
  key: string;
  label: string;
  command: string[];
  /** Where the command runs; gh-review's own folder when unset. */
  cwd?: string;
}

export interface Run {
  action: string;
  label: string;
  prUrl: string;
  status: 'running' | 'done' | 'failed';
  startedAt: string;
  endedAt?: string;
  log: string;
  /** The last lines of output, so the page can show a result without opening the log. */
  tail?: string;
  /** The shell that runs the command, so a restarted server can tell whether it's still going. */
  pid?: number;
}

export async function loadActions(): Promise<Action[]> {
  return (await loadConfig()).actions ?? [];
}

export function fill(template: string, pr: Pick<ReviewPR, 'url' | 'repo' | 'number' | 'title' | 'author'>): string {
  return template.replace(/\{(url|repo|number|title|author)\}/g, (_, k) => String(pr[k as keyof typeof pr]));
}

export { listRuns };

/** Starts an action on a PR. `extraEnv` adds variables, given the log's path, like relay's progress file. */
export async function startAction(action: Action, pr: ReviewPR, extraEnv: (log: string) => Record<string, string> = () => ({})): Promise<Run> {
  const existing = listRuns().find((r) => r.prUrl === pr.url && r.action === action.key);
  if (existing?.status === 'running') return existing;
  const dir = join(HOME, 'runs');
  mkdirSync(dir, { recursive: true });
  const log = join(dir, `${pr.repo.replace('/', '-')}-${pr.number}-${action.key}-${Date.now()}.log`);
  const run: Run = { action: action.key, label: action.label, prUrl: pr.url, status: 'running', startedAt: new Date().toISOString(), log };

  // CLAUDECODE is left out so a command that runs claude doesn't think it's nested in a session.
  const env = { ...process.env, CLAUDECODE: undefined, ...extraEnv(log) };
  // A shell runs the command and writes its exit code to a file, in its own process group, so the run
  // outlives the server (bun --watch restarts it on any checkout; Ctrl-C or a service stop ends it) and a
  // later server can still tell whether it's going and how it ended. The group id is the shell's pid.
  const cmd = ['-c', '"$@"; code=$?; echo $code > "$0"; exit $code', `${log}.exit`, ...action.command.map((part) => expand(fill(part, pr)))];
  const out = openSync(log, 'a');
  const err = openSync(`${log}.err`, 'a');
  const child = spawn('sh', cmd, { cwd: action.cwd ?? ROOT, env, detached: true, stdio: ['ignore', out, err] });
  closeSync(out);
  closeSync(err);
  run.pid = child.pid;
  saveRun(run);
  child.on('exit', (code) => finish(run, code, code === null ? 'it was stopped by a signal' : ''));
  child.on('error', (e) => finish(run, null, e.message));
  return run;
}

async function finish(run: Run, code: number | null, why: string) {
  if (listRuns().find((r) => r.prUrl === run.prUrl && r.action === run.action)?.startedAt !== run.startedAt) return;
  const read = async (f: string) => ((await Bun.file(f).exists()) ? Bun.file(f).text() : '');
  const out = (await read(run.log)) + (await read(`${run.log}.err`));
  run.status = code === 0 ? 'done' : 'failed';
  run.endedAt = new Date().toISOString();
  run.tail = (out.trim().split('\n').slice(-6).join('\n') + (why ? `\n(${why})` : '')).trim();
  saveRun(run);
}

/** The end of a run's output, stdout then stderr, for the page to show when a run goes wrong. Each file is cut to its last `max` bytes. */
export async function runLog(run: Run, max = 64_000): Promise<string> {
  const read = async (f: string) => {
    const file = Bun.file(f);
    if (!(await file.exists())) return '';
    const cut = Math.max(0, file.size - max);
    return (cut ? '…\n' : '') + (await file.slice(cut).text());
  };
  const [out, err] = await Promise.all([read(run.log), read(`${run.log}.err`)]);
  return [out.trim(), err.trim() && `--- stderr ---\n${err.trim()}`].filter(Boolean).join('\n\n');
}

/** Whether any process in the run's group is still going. A zombie doesn't count: it has ended, and nobody may reap it. */
export function groupAlive(pgid: number): boolean {
  const ps = Bun.spawnSync(['ps', '-A', '-o', 'pgid=,stat=']);
  return ps.stdout
    .toString()
    .split('\n')
    .some((line) => {
      const [g, stat] = line.trim().split(/\s+/);
      return Number(g) === pgid && !!stat && !stat.startsWith('Z');
    });
}

async function exitCode(run: Run): Promise<number | null> {
  const f = Bun.file(`${run.log}.exit`);
  if (!(await f.exists())) return null;
  const n = Number.parseInt((await f.text()).trim(), 10);
  return Number.isNaN(n) ? null : n;
}

/** Longer than any run takes. A run still "going" after this is a pid some other process now has. */
const LONGEST_MS = 12 * 3600_000;

/** A pid saved before the machine last booted names some other process now, if any. */
const bootedAt = () => Date.now() - uptime() * 1000;

/**
 * At startup: a run still marked running was started by an earlier server. If its process group is
 * still going, keep it running and finish it from its exit-code file when it ends.
 */
export async function resumeRuns(everyMs = 5000) {
  const gone = 'it ended while the server was down, without an exit code';
  for (const run of listRuns().filter((r) => r.status === 'running')) {
    const code = await exitCode(run);
    const started = Date.parse(run.startedAt);
    const live = (): boolean => !!run.pid && started > bootedAt() && Date.now() - started < LONGEST_MS && groupAlive(run.pid);
    if (code !== null || !live()) {
      await finish(run, code, code === null ? (run.pid ? gone : 'interrupted when the server stopped') : '');
      continue;
    }
    // The exit-code file comes first: the shell writes it just before it exits.
    const timer = setInterval(async () => {
      const code = await exitCode(run);
      if (code === null && live()) return;
      clearInterval(timer);
      await finish(run, code, code === null ? gone : '');
    }, everyMs);
    timer.unref();
  }
}
