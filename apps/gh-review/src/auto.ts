// Reviews that start by themselves: with `auto` in your config, the server runs a review on each new
// review request as it arrives, so the queue already has a brief when you open it. Off without it.
import type { ReviewPR } from './github';

export interface Auto {
  /** Most reviews it may start in one day (default 20). The cap on what a busy day can cost. */
  perDay?: number;
  /** Most reviews running at once, counting ones you started (default 2). */
  atOnce?: number;
  /** How often it looks for new requests (default 10). */
  everyMinutes?: number;
  /** What runs again when a PR it already reviewed gets new commits (default ["relay", "files"]). The other steps
   * carry over from the last run, marked as read at the older commit. [] runs nothing again; ⇧R still does. */
  rerun?: string[];
  /** How long a new head must sit unchanged before that re-run, so a burst of pushes costs one run (default 30). */
  quietMinutes?: number;
}

export const autoLimits = (a: Auto) => ({
  perDay: a.perDay ?? 20,
  atOnce: a.atOnce ?? 2,
  everyMinutes: a.everyMinutes ?? 10,
  rerun: a.rerun ?? ['relay', 'files'],
  quietMinutes: a.quietMinutes ?? 30,
});

export const headKey = (url: string, headSha: string) => `${url}@${headSha}`;

export interface AutoState {
  /** Repos with a checkout, since a run needs one. */
  repos: Set<string>;
  /** `headKey` of every head that already has a run, whatever came of it. A failed run isn't retried: it would fail the same way and spend again. */
  seen: Set<string>;
  /** PRs you set aside or marked done. */
  hidden: Set<string>;
  /** PRs with a run on any head; a new head on one of these gets the light re-run. */
  reviewed: Set<string>;
  /** When auto first saw each head (`headKey` to ISO time), from `noteHeads`. */
  since: Record<string, string>;
  running: number;
  startedToday: number;
}

/** The PRs to review now: waiting longest first, within what the day and the machine have left. A PR reviewed
 * before waits until its new head has been quiet for `quietMinutes`, and never comes back with `rerun` empty. */
export function autoPick(prs: ReviewPR[], s: AutoState, limits: ReturnType<typeof autoLimits>, now = new Date()): ReviewPR[] {
  const room = Math.min(limits.atOnce - s.running, limits.perDay - s.startedToday);
  if (room <= 0) return [];
  const quiet = (p: ReviewPR) => {
    if (!s.reviewed.has(p.url)) return true;
    if (!limits.rerun.length) return false;
    const at = s.since[headKey(p.url, p.headSha)];
    return !!at && now.getTime() - Date.parse(at) >= limits.quietMinutes * 60_000;
  };
  return prs
    .filter((p) => !p.isDraft && s.repos.has(p.repo) && !s.hidden.has(p.url) && !s.seen.has(headKey(p.url, p.headSha)) && quiet(p))
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))
    .slice(0, room);
}

/** When each head in the queue was first seen, keeping earlier sightings and dropping heads no longer there. */
export function noteHeads(saved: string | null, prs: ReviewPR[], now: string): Record<string, string> {
  let prev: Record<string, string> = {};
  try {
    const o = JSON.parse(saved ?? '');
    if (o && typeof o === 'object' && !Array.isArray(o)) prev = o;
  } catch {}
  return Object.fromEntries(prs.map((p) => headKey(p.url, p.headSha)).map((k) => [k, typeof prev[k] === 'string' ? prev[k] : now]));
}

/** The day's count, kept as `{day, n}`; a count from another day reads as zero. */
export function startedOn(day: string, saved: string | null): number {
  try {
    const o = JSON.parse(saved ?? '');
    return o.day === day && Number.isInteger(o.n) ? o.n : 0;
  } catch {
    return 0;
  }
}
