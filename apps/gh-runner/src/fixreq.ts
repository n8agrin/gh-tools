// Fix requests: the contract between gh-review and gh-runner. On your own PR, gh-review lets you pick the
// comments you want fixed and say how; it posts one PR comment carrying them as hidden JSON and adds the fix
// label. The runner finds the label, reads your newest such comment, and hands the items to an agent.
// gh-review's src/fixreq.ts writes the same format; change both sides together.
import type { Posted } from './review';

/** One comment you want acted on. A line comment's id is its thread's first comment, which the runner replies to. */
export interface FixItem {
  id: number;
  kind: 'line' | 'review' | 'comment';
  author: string;
  body: string;
  path?: string | null;
  line?: number | null;
  /** How you'd address it. Empty means the agent decides. */
  note?: string;
}

export interface FixRequest {
  items: FixItem[];
  /** Anything else you want done, apart from the comments. */
  note?: string;
}

const OPEN = '<!-- gh-runner:fix ';
const CLOSE = ' -->';

/** Exported for tests: your newest fix request in a list of comments, or null. Only your own login counts, as with answers. */
export function latestFixRequest(comments: { author: string; body: string; at: string }[], me: string): FixRequest | null {
  for (const c of [...comments].reverse()) {
    if (c.author !== me) continue;
    const at = c.body.lastIndexOf(OPEN);
    if (at < 0) continue;
    const end = c.body.indexOf(CLOSE, at + OPEN.length);
    try {
      const raw = JSON.parse(c.body.slice(at + OPEN.length, end < 0 ? undefined : end));
      const items: FixItem[] = (Array.isArray(raw.items) ? raw.items : []).filter((i: any) => i && Number.isInteger(i.id) && ['line', 'review', 'comment'].includes(i.kind) && typeof i.body === 'string');
      const note = typeof raw.note === 'string' ? raw.note.trim() : '';
      if (items.length || note) return { items, note: note || undefined };
    } catch {}
  }
  return null;
}

/** Exported for tests: the items as findings for the fix prompt. A line comment keeps its thread so the answer goes there. */
export function fixItems(req: FixRequest): Posted[] {
  const items: Posted[] = req.items.map((i) => ({
    path: i.kind === 'line' ? (i.path ?? '') : '',
    line: i.kind === 'line' ? (i.line ?? 0) : 0,
    title: `@${i.author}: ${i.body.trim().split('\n')[0].slice(0, 140)}`,
    body: i.body.trim(),
    fix: i.note?.trim() || undefined,
    commentId: i.kind === 'line' ? i.id : null,
  }));
  if (req.note) items.push({ path: '', line: 0, title: 'From you, not on a comment', body: req.note, commentId: null });
  return items;
}
