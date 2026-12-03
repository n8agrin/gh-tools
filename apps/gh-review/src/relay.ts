// The board's Relay button: relay's whole pipeline (`relay run` from n8agrin/relay) on one PR, in the
// background. relay works in its own clone of the repo, never in your checkouts, and posts what it finds
// on the PR itself, so it only starts on a click, or by itself with `relay.auto` in your config.
// It runs like a config action, so the board shows it the same way.
import { listRuns, startAction, type Run } from './actions';
import { loadConfig } from './config';
import type { MyPR, ReviewPR } from './github';
import { relayOf } from './stage';

export const RELAY_RUN = ['relay', 'run', '--repo', '{repo}', '{number}'];

/** Starts relay on a PR. `auto` marks a run the server started by itself, so the card can say so. */
export async function startRelay(pr: ReviewPR, auto = false): Promise<Run> {
  const { relay } = await loadConfig();
  if (!relay) throw new Error('relay is off. Add "relay": {} to your config to run it from the board.');
  const command = relay.command?.length ? relay.command : RELAY_RUN;
  // relay appends each stage's start and end here, so the board and the PR page can show where it is.
  return startAction({ key: 'relay', label: auto ? 'relay (auto)' : 'relay', command }, pr, (log) => ({ RELAY_PROGRESS: progressFile(log) }));
}

export const progressFile = (log: string) => `${log}.progress.jsonl`;

/** Where a relay run is, from its progress file (relay's pr.ProgressEvent lines). */
export interface RelayProgress {
  /** The stages a full run goes through, in order. */
  stages: string[];
  /** Stages that ended without an error. */
  finished: string[];
  /** The stage going now, if any. */
  current?: string;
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
    if (e.kind === 'plan' && Array.isArray(e.stages)) p = { stages: e.stages.map(String), finished: [] };
    if (!p) continue;
    if (e.kind === 'start') {
      p.current = String(e.stage);
      // A stage that runs again starts clean.
      if (p.failedStage === p.current) delete p.failedStage, delete p.error;
    }
    else if (e.kind === 'end') {
      delete p.current;
      if (e.error) (p.failedStage = String(e.stage)), (p.error = String(e.error));
      else if (!p.finished.includes(e.stage)) p.finished.push(String(e.stage));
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
}

export const relayAutoLimits = (a: RelayAuto) => ({ perDay: a.perDay ?? 10, everyMinutes: a.everyMinutes ?? 5 });

export interface RelayAutoState {
  /** When auto was turned on. Only PRs opened since then start by themselves; older ones keep the button. */
  since: string;
  /** PRs relay has ever been started on from here, whatever came of it. A failed run isn't retried. */
  tried: Set<string>;
  /** A relay run is going, started by you or by auto. relay runs one at a time this way. */
  running: boolean;
  startedToday: number;
}

/** The PR to start relay on now, oldest first, or null. Pure, so the rules are easy to test. */
export function relayPick(prs: MyPR[], auto: RelayAuto, s: RelayAutoState): MyPR | null {
  if (s.running || s.startedToday >= relayAutoLimits(auto).perDay) return null;
  const pick = prs
    .filter((p) => p.requestedAt >= s.since && (!auto.repos || auto.repos.includes(p.repo)) && !relayOf(p.labels).ran && !s.tried.has(p.url))
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  return pick[0] ?? null;
}

/** What the server's own relay runs say about the state, for relayPick. */
export function relayRuns(): Pick<RelayAutoState, 'tried' | 'running'> {
  const runs = listRuns().filter((r) => r.action === 'relay');
  return { tried: new Set(runs.map((r) => r.prUrl)), running: runs.some((r) => r.status === 'running') };
}
