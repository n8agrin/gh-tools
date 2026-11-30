// The CI station. Omni's CI skips draft PRs, so once review is done the runner marks the PR ready, waits for
// the checks on its head, and hands failures back to the agent's own session. Pure parts only; the loop is
// `ciAndHandOff()` in worker.ts.

/** One check run on a commit, as GitHub's check-runs API gives it. */
export interface Check {
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
}

const PASSING = new Set(['success', 'neutral', 'skipped']);

/** Exported for tests: where a commit's checks stand. A commit with no checks at all is `none`. */
export function ciState(checks: Check[]): { state: 'none' | 'pending' | 'pass' | 'fail'; failed: Check[] } {
  if (!checks.length) return { state: 'none', failed: [] };
  // A rerun leaves the old run behind, so only the newest run per name counts; the API lists newest first.
  const byName = new Map<string, Check>();
  for (const c of checks) if (!byName.has(c.name)) byName.set(c.name, c);
  const runs = [...byName.values()];
  if (runs.some((c) => c.status !== 'completed')) return { state: 'pending', failed: [] };
  const failed = runs.filter((c) => !PASSING.has(c.conclusion ?? ''));
  return { state: failed.length ? 'fail' : 'pass', failed };
}

/** The job id in an Actions check's URL, for `gh run view --job`. */
const jobId = (url: string) => /\/job\/(\d+)/.exec(url)?.[1] ?? null;

/** Exported for tests: the message that resumes the agent's session on red CI. */
export function ciPrompt(failed: Check[], repo: string, round: number): string {
  const list = failed.map((c) => {
    const job = jobId(c.url);
    return `- ${c.name} (${c.conclusion}): ${c.url}${job ? `\n  Logs: \`gh run view --job ${job} --log-failed --repo ${repo}\`` : ''}`;
  });
  return `CI failed on your PR (round ${round}):

${list.join('\n')}

Read the failing logs, find the cause and fix it, then run the same check locally where you can. A failure is yours unless the log shows it's unrelated to this branch; if you're sure it is, say why in your summary instead of changing code. Never skip, disable or loosen a test to get green.

When you finish, write your result as JSON to the file named in $GH_RUNNER_RESULT, the same shape as before.`;
}
