// The Review and Fix stations. After the agent calls an issue done, a fresh Claude session reviews the
// branch and hands back findings; the runner posts them as one PR review with inline comments, the
// agent's own session fixes or declines each, and the runner answers every thread with what it did.
// This file is the pure part: prompts, parsing, and fitting findings onto the diff.

/** One thing the reviewer found, anchored to a line on the PR's side of the diff. */
export interface Finding {
  path: string;
  line: number;
  /** One line, the point of the finding. */
  title: string;
  /** Why it's wrong, with the evidence. */
  body: string;
  /** The change it suggests, in a sentence or two. */
  fix?: string;
}

/** What the reviewer writes to $GH_RUNNER_RESULT. */
export interface Review {
  findings: Finding[];
  /** The reviewer's overall call, like "Safe to merge after fixes", shown at the top of the posted review. */
  verdict?: string;
  /** Set when the reviewer posted its own GitHub review (a skill that posts, like /nate-bug-hunt --comment). The runner
   * then answers on that review's threads instead of posting one. */
  reviewId?: number;
}

/** A finding once it's on GitHub: the inline comment it became, or null when it went in the review body. */
export interface Posted extends Finding {
  commentId: number | null;
}

/** What the fixing session writes back for each finding, by its number in the list it was given. */
export interface Reply {
  n: number;
  /** fixed: committed a change for it. declined: left it, with why. */
  outcome: 'fixed' | 'declined';
  reply: string;
}

/** Leads every comment the stations post, so a reader knows a person didn't write it. */
export const FINDING = '**[AI finding]**';
export const ANSWER = '**[AI fix]**';

export const REVIEW_INSTRUCTIONS = `
## Rules for this review

You are running unattended for gh-runner. Nobody will answer a question mid-run.

- Review only. Don't edit files or commit. Post nothing to GitHub unless the prompt above says to; otherwise the runner posts what you find.
- Report only what you'd stake a review on: bugs, broken behavior, missing tests for changed behavior, and real risks. No style nits.
- Anchor each finding to a line the branch added or changed, on the new side of the diff, so it can go inline.
- When you finish, write JSON to the file named in $GH_RUNNER_RESULT, with this shape:

  {"verdict": "Safe to merge after fixes", "findings": [{"path": "src/a.ts", "line": 42, "title": "one line", "body": "why, with evidence", "fix": "what to change"}]}

  An empty list means the branch is clean. A run that ends without that file is treated as failed.
`;

/** Exported for tests: reads a review, refusing anything that isn't one. */
export function parseReview(raw: unknown): Review {
  const r = raw as Review;
  if (!r || !Array.isArray(r.findings)) throw new Error('review has no findings list');
  const findings = r.findings.filter((f) => f && typeof f.path === 'string' && f.path && Number.isInteger(f.line) && f.line > 0 && typeof f.title === 'string' && f.title.trim());
  return { reviewId: Number.isInteger(r.reviewId) && r.reviewId! > 0 ? r.reviewId : undefined, verdict: typeof r.verdict === 'string' && r.verdict.trim() ? r.verdict.trim() : undefined, findings: findings.map((f) => ({ path: f.path, line: f.line, title: f.title.trim(), body: String(f.body ?? '').trim(), fix: f.fix ? String(f.fix).trim() : undefined })) };
}

/** Exported for tests: the lines on the new side of a unified diff, per file. GitHub only takes inline comments on these. */
export function diffLines(diff: string): Map<string, Set<number>> {
  const lines = new Map<string, Set<number>>();
  let file: Set<number> | null = null;
  let at = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) {
      const path = l.slice(4).replace(/^b\//, '');
      file = path === '/dev/null' ? null : new Set();
      if (file) lines.set(path, file);
    } else if (l.startsWith('@@')) {
      at = Number(/\+(\d+)/.exec(l)?.[1] ?? 0);
    } else if (file && at) {
      if (l.startsWith('+') || l.startsWith(' ')) file.add(at++);
      else if (l.startsWith('\\') || l.startsWith('-')) continue;
      else at = 0;
    }
  }
  return lines;
}

const findingText = (f: Finding) => [`${FINDING} ${f.title}`, '', f.body, ...(f.fix ? ['', `**Fix:** ${f.fix}`] : [])].join('\n').trim();

/** Exported for tests: the PR review to post. Findings on diff lines go inline; the rest go in the body with their place. */
export function reviewPayload(findings: Finding[], lines: Map<string, Set<number>>, round: number, mark: string, verdict?: string) {
  const inline = findings.filter((f) => lines.get(f.path)?.has(f.line));
  const outside = findings.filter((f) => !inline.includes(f));
  const body = [
    `${FINDING} gh-runner's review, round ${round}: ${findings.length} finding${findings.length === 1 ? '' : 's'}${verdict ? `. ${verdict}` : ''}. The agent fixes or answers each one next; nobody screened these.`,
    ...outside.flatMap((f) => ['', `\`${f.path}:${f.line}\` (not on a changed line)`, '', findingText(f)]),
    '',
    mark,
  ].join('\n');
  return { inline, outside, body, comments: inline.map((f) => ({ path: f.path, line: f.line, side: 'RIGHT', body: `${findingText(f)}\n\n${mark}` })) };
}

/** Exported for tests: findings matched to the inline comments a reviewer already posted, by file and line. A finding
 * with no comment (it went in the review body) gets null, and is answered on the PR's conversation instead. */
export function matchPosted(findings: Finding[], comments: { id: number; path: string; line: number | null }[]): Posted[] {
  const left = [...comments];
  return findings.map((f) => {
    const i = left.findIndex((c) => c.path === f.path && c.line === f.line);
    return { ...f, commentId: i < 0 ? null : left.splice(i, 1)[0].id };
  });
}

/** A finding's place, for lists: its file and line, or nothing for one on the PR's conversation. */
export const where = (f: Pick<Finding, 'path' | 'line'>) => (f.path ? `\`${f.path}${f.line ? `:${f.line}` : ''}\` ` : '');

/** Exported for tests: the message that resumes the agent's own session to work through a review. */
export function fixPrompt(posted: Posted[], round: number | string, fixLabel = 'Suggested fix'): string {
  const list = posted.map((f, i) => [`${i + 1}. ${where(f)}${f.title}`, f.body && `   ${f.body.replace(/\n/g, '\n   ')}`, f.fix && `   ${fixLabel}: ${f.fix}`].filter(Boolean).join('\n'));
  const lead = typeof round === 'number' ? `A review of your branch (round ${round}) found ${posted.length} thing${posted.length === 1 ? '' : 's'}.` : round;
  return `${lead} Work through each one:

${list.join('\n\n')}

For each, either fix it, with a test where the behavior changed, and commit, or decline it with a short reason if it's wrong or not worth the change. Run the tests that cover what you touched.

When you finish, write your result as JSON to the file named in $GH_RUNNER_RESULT: the same shape as before ("status", "summary", and the rest), plus "replies", one per finding by its number:

  "replies": [{"n": 1, "outcome": "fixed" | "declined", "reply": "what you changed, or why you left it"}]

A run that ends without that file is treated as failed.`;
}

/** Exported for tests: the replies a fix run gave, keeping only ones that name a finding it was given. */
export function parseReplies(raw: unknown, count: number): Reply[] {
  const list = (raw as { replies?: unknown })?.replies;
  if (!Array.isArray(list)) return [];
  const seen = new Set<number>();
  return list.flatMap((r: any) => {
    if (!r || !Number.isInteger(r.n) || r.n < 1 || r.n > count || seen.has(r.n) || typeof r.reply !== 'string' || !r.reply.trim()) return [];
    seen.add(r.n);
    return [{ n: r.n, outcome: r.outcome === 'declined' ? 'declined' : 'fixed', reply: r.reply.trim() } as Reply];
  });
}

/** The answer posted on a finding's thread. */
export const replyText = (r: Reply, sha: string, mark: string) =>
  `${ANSWER} ${r.outcome === 'fixed' ? `Fixed in ${sha.slice(0, 10)}.` : 'Left as is.'} ${r.reply}\n\n${mark}`;
