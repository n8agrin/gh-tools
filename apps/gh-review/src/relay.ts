// The board's Relay button: relay's whole pipeline (`relay run` from n8agrin/relay) on one PR, in the
// background. relay works in its own clone of the repo, never in your checkouts, and posts what it finds
// on the PR itself, so it only starts on a click, or by itself with `relay.auto` in your config.
// It runs like a config action, so the board shows it the same way.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { listRuns, startAction, type Run } from './actions';
import { expand, loadConfig } from './config';
import type { MyPR, ReviewPR } from './github';
import { relayOf } from './stage';

export const RELAY_RUN = ['relay', 'run', '--repo', '{repo}', '{number}'];

/** The stages `relay run --only` can redo on their own. */
export const STAGES = ['loop', 'security', 'e2e', 'describe', 'status'];

/**
 * Starts relay on a PR. `auto` marks a run the server started by itself, so the card can say so.
 * With `stage`, relay redoes just that stage (relay's $RELAY_ONLY); a whole run sets it empty, so an
 * exported RELAY_ONLY can't turn it into one stage.
 */
export async function startRelay(pr: ReviewPR, auto = false, stage = ''): Promise<Run> {
  const { relay, checkouts } = await loadConfig();
  if (!relay) throw new Error('relay is off. Add "relay": {} to your config to run it from the board.');
  if (stage && !STAGES.includes(stage)) throw new Error(`${stage} isn't a relay stage.`);
  const command = relay.command?.length ? relay.command : RELAY_RUN;
  if (stage && !(await knowsOnly(command))) throw new Error('This relay predates --only. Rebuild relay from main to run one stage again.');
  const label = stage ? `relay ${stage}` : auto ? 'relay (auto)' : 'relay';
  // One stage again carries on from the last run's progress, so the other stages keep how they came out.
  const last = stage ? listRuns().find((r) => r.prUrl === pr.url && r.action === 'relay') : undefined;
  const carried = last && last.status !== 'running' && existsSync(progressFile(last.log)) ? readFileSync(progressFile(last.log), 'utf8') : '';
  // relay appends each stage's start and end here, so the board and the PR page can show where it is.
  // relay runs from your checkout of the repo, so it picks up an untracked .relay.yaml there and your
  // git identity for that repo. It works in its own clone either way.
  const checkout = checkouts[pr.repo] && expand(checkouts[pr.repo]);
  const cwd = checkout && existsSync(checkout) ? checkout : undefined;
  return startAction({ key: 'relay', label, command, cwd }, pr, (log) => {
    if (carried) writeFileSync(progressFile(log), carried);
    // An older relay ignores $RELAY_MODEL and runs on agent.model from your relay.yaml.
    return { RELAY_PROGRESS: progressFile(log), RELAY_ONLY: stage, ...(relay.model ? { RELAY_MODEL: relay.model } : {}) };
  });
}

const onlyProbe = new Map<string, Promise<boolean>>();

/** Whether `relay run` takes --only, from its help. A command that isn't `… run …` is taken on trust. */
function knowsOnly(command: string[]): Promise<boolean> {
  const at = command.indexOf('run');
  if (at < 0) return Promise.resolve(true);
  const help = [...command.slice(0, at + 1).map(expand), '-h'];
  const key = help.join('\0');
  let known = onlyProbe.get(key);
  if (!known) {
    known = (async () => {
      try {
        const p = Bun.spawn(help, { stdout: 'pipe', stderr: 'pipe' });
        const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        await p.exited;
        return /-only\b/.test(out + err);
      } catch {
        return false;
      }
    })();
    // Only a yes sticks, so rebuilding relay doesn't need a gh-review restart.
    known.then((yes) => yes || onlyProbe.delete(key));
    onlyProbe.set(key, known);
  }
  return known;
}

export const progressFile = (log: string) => `${log}.progress.jsonl`;

/** Where a relay run is, from its progress file (relay's pr.ProgressEvent lines). */
export interface RelayProgress {
  /** The stages a full run goes through, in order. */
  stages: string[];
  /** Stages that ended without an error. */
  finished: string[];
  /** How each finished stage came out, from the receipt it left: clean, findings, stuck, error or skipped. */
  outcomes: Record<string, string>;
  /** The commit each finished stage's outcome is at, when relay says (its end event's head). */
  heads: Record<string, string>;
  /** The stage going now, if any. */
  current?: string;
  /** Set when the latest run redid just this stage. */
  only?: string;
  /** A stage that ended with an error. */
  failedStage?: string;
  /** How the run ended: done (status ran), stop (a person must act, or the step cap), fail. */
  end?: 'done' | 'stop' | 'fail';
  why?: string;
  error?: string;
}

/** Reads relay's progress lines. Unknown kinds, bad lines and newer versions are skipped, as relay's contract asks. */
export function summarizeProgress(text: string): RelayProgress | null {
  let p: RelayProgress | null = null;
  for (const line of text.split('\n')) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.v !== 1) continue;
    if (e.kind === 'plan' && Array.isArray(e.stages)) {
      const stages: string[] = e.stages.map(String);
      // One stage run again (relay run --only) continues the run before it; anything else starts over.
      if (p && stages.length === 1 && p.stages.includes(stages[0])) {
        delete p.end, delete p.why, delete p.error;
        p.only = stages[0];
      } else p = { stages, finished: [], outcomes: {}, heads: {} };
      continue;
    }
    if (!p) continue;
    if (e.kind === 'start') {
      const s = String(e.stage);
      p.current = s;
      // A stage that runs again starts clean.
      if (p.failedStage === s) delete p.failedStage, delete p.error;
      p.finished = p.finished.filter((x) => x !== s);
      delete p.outcomes[s], delete p.heads[s];
    }
    else if (e.kind === 'end') {
      delete p.current;
      if (e.error) (p.failedStage = String(e.stage)), (p.error = String(e.error));
      else {
        if (!p.finished.includes(e.stage)) p.finished.push(String(e.stage));
        if (e.status) p.outcomes[String(e.stage)] = String(e.status);
        if (e.head) p.heads[String(e.stage)] = String(e.head);
      }
    } else if (e.kind === 'done' || e.kind === 'stop' || e.kind === 'fail') {
      delete p.current;
      p.end = e.kind;
      if (e.why) p.why = String(e.why);
      if (e.error) p.error = String(e.error);
    }
  }
  return p;
}

/** The progress of a relay run, or null when relay wrote none (an older relay, or it hasn't started). */
export async function relayProgress(run: Run): Promise<RelayProgress | null> {
  const f = Bun.file(progressFile(run.log));
  return (await f.exists()) ? summarizeProgress(await f.text()) : null;
}

/** relay on your new PRs without a click. `{}` turns it on. */
export interface RelayAuto {
  /** Only PRs in these repos, like ["owner/repo"]. Without it, every repo. */
  repos?: string[];
  /** Most runs it may start in one day (default 10). Each run spends on review, fixes and a Depot box. */
  perDay?: number;
  /** How often it looks for new PRs (default 5). */
  everyMinutes?: number;
  /** Most relay runs going at once, counting ones you started (default 5). Each PR has its own worktree and Depot box. */
  atOnce?: number;
}

export const relayAutoLimits = (a: RelayAuto) => ({ perDay: a.perDay ?? 10, everyMinutes: a.everyMinutes ?? 5, atOnce: a.atOnce ?? 5 });

export interface RelayAutoState {
  /** When auto was turned on. Only PRs opened since then start by themselves; older ones keep the button. */
  since: string;
  /** PRs relay has ever been started on from here, whatever came of it. A failed run isn't retried. */
  tried: Set<string>;
  /** Relay runs going now, started by you or by auto. */
  running: number;
  startedToday: number;
}

/** The PRs to start relay on now, oldest first, within the day and at-once caps. Pure, so the rules are easy to test. */
export function relayPick(prs: MyPR[], auto: RelayAuto, s: RelayAutoState): MyPR[] {
  const { perDay, atOnce } = relayAutoLimits(auto);
  const room = Math.min(atOnce - s.running, perDay - s.startedToday);
  if (room <= 0) return [];
  return prs
    .filter((p) => p.requestedAt >= s.since && (!auto.repos || auto.repos.includes(p.repo)) && !relayOf(p.labels).ran && !s.tried.has(p.url))
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    .slice(0, room);
}

/** What the server's own relay runs say about the state, for relayPick. */
export function relayRuns(): Pick<RelayAutoState, 'tried' | 'running'> {
  const runs = listRuns().filter((r) => r.action === 'relay');
  return { tried: new Set(runs.map((r) => r.prUrl)), running: runs.filter((r) => r.status === 'running').length };
}
