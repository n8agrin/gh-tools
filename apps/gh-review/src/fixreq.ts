// Fix requests: on your own PR, the comments you pick for gh-runner to act on, each with how you'd address it.
// They go up as one PR comment carrying the request as hidden JSON, plus the runner's fix label. gh-runner's
// src/fixreq.ts reads the same format; change both sides together.

export interface FixItem {
  /** The comment's id: a line thread's first comment, a review, or a conversation comment. */
  id: number;
  kind: 'line' | 'review' | 'comment';
  author: string;
  body: string;
  path?: string | null;
  line?: number | null;
  /** How you'd address it. Empty leaves it to the agent. */
  note?: string;
}

export interface FixRequest {
  items: FixItem[];
  note?: string;
}

/** Exported for tests: a request from a POST body, keeping only well-formed items. Throws when nothing is left. */
export function parseFixRequest(raw: any): FixRequest {
  const items: FixItem[] = (Array.isArray(raw?.items) ? raw.items : [])
    .filter((i: any) => i && Number.isInteger(i.id) && ['line', 'review', 'comment'].includes(i.kind) && typeof i.body === 'string' && typeof i.author === 'string')
    .map((i: any) => ({ id: i.id, kind: i.kind, author: i.author, body: i.body, path: i.kind === 'line' ? String(i.path ?? '') : null, line: i.kind === 'line' && Number.isInteger(i.line) ? i.line : null, note: typeof i.note === 'string' && i.note.trim() ? i.note.trim() : undefined }));
  const note = typeof raw?.note === 'string' && raw.note.trim() ? raw.note.trim() : undefined;
  if (!items.length && !note) throw new Error('Pick at least one comment, or say what you want done.');
  return { items, note };
}

const quote = (s: string) => s.trim().split('\n')[0].slice(0, 120);

/** Exported for tests: the PR comment: a readable list for people, the request as hidden JSON for the runner. `--`
 * can't appear inside an HTML comment, so dashes are escaped; JSON reads them back as dashes. */
export function fixRequestBody(req: FixRequest): string {
  const lines = req.items.map((i, n) => {
    const at = i.kind === 'line' && i.path ? ` on \`${i.path}${i.line ? `:${i.line}` : ''}\`` : i.kind === 'review' ? ' (review)' : '';
    return `${n + 1}. @${i.author}${at}: ${quote(i.body)}${i.note ? `\n   **How:** ${i.note}` : ''}`;
  });
  const json = JSON.stringify(req).replace(/-/g, '\\u002d');
  return [
    `**Fix request for gh-runner.** The agent works through ${req.items.length ? `these ${req.items.length}` : 'this'} and answers each one on its thread.`,
    '',
    ...lines,
    ...(req.note ? ['', `**Also:** ${req.note}`] : []),
    '',
    `<!-- gh-runner:fix ${json} -->`,
  ].join('\n');
}
