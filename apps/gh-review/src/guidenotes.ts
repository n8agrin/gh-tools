// The guide's Verify and Untested notes come from one pass with nothing checking them. A refuter reads
// each note next to its code and drops what doesn't hold, so a note that reaches you has survived a second look.

export interface GuideNote {
  file: string;
  lines: string;
  kind: 'check' | 'test-gap';
  note: string;
}

export interface Verdict {
  id: string;
  verdict: 'keep' | 'drop' | 'reword';
  reason: string;
  note?: string;
}

interface Deps {
  /** A file at the PR head, or null when it isn't there. */
  read: (path: string) => Promise<string | null>;
  /** The refuter: gets the notes with their code and returns { verdicts }. */
  ask: (text: string) => Promise<{ verdicts?: Verdict[] }>;
}

const CONTEXT = 8;

/** The lines a note names, with a few around them, numbered so the refuter can point at them. */
export function excerpt(text: string, lines: string): string {
  const [a, b] = String(lines).split('-').map(Number);
  if (!a) return '';
  const all = text.split('\n');
  const from = Math.max(1, a - CONTEXT);
  const to = Math.min(all.length, (b || a) + CONTEXT);
  return all
    .slice(from - 1, to)
    .map((l, i) => `${from + i}: ${l}`)
    .join('\n');
}

/** Apply verdicts by position ("1", "2", ...). No verdict keeps the note, so a short answer hides nothing. */
export function applyVerdicts(notes: GuideNote[], verdicts: Verdict[]) {
  const by = new Map(verdicts.map((v) => [String(v.id), v]));
  const kept: GuideNote[] = [];
  const dropped: (GuideNote & { reason: string })[] = [];
  notes.forEach((n, i) => {
    const v = by.get(String(i + 1));
    if (v?.verdict === 'drop') dropped.push({ ...n, reason: String(v.reason ?? '') });
    else if (v?.verdict === 'reword' && v.note?.trim()) kept.push({ ...n, note: v.note.trim() });
    else kept.push(n);
  });
  return { notes: kept, dropped };
}

export async function verifyGuideNotes<T extends { notes?: GuideNote[] }>(out: T, { read, ask }: Deps) {
  const notes = out.notes ?? [];
  if (!notes.length) return { ...out, notes, dropped: [] };
  const blocks = await Promise.all(
    notes.map(async (n, i) => {
      const text = await read(n.file);
      const code = text ? excerpt(text, n.lines) : '(file not found at the PR head)';
      return `## Note ${i + 1}\nKind: ${n.kind === 'test-gap' ? 'Untested' : 'Verify'}\nWhere: ${n.file}:${n.lines}\nNote: ${n.note}\n\n\`\`\`\n${code}\n\`\`\`\n`;
    }),
  );
  const { verdicts = [] } = await ask(`\n\n# Notes\n\n${blocks.join('\n')}`);
  return { ...out, ...applyVerdicts(notes, verdicts) };
}
