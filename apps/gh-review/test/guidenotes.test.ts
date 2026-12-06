import { describe, expect, it } from 'bun:test';
import { applyVerdicts, excerpt, verifyGuideNotes, type GuideNote } from '../src/guidenotes';

const notes: GuideNote[] = [
  { file: 'a.ts', lines: '3', kind: 'check', note: 'Read the retry' },
  { file: 'b.ts', lines: '1-2', kind: 'test-gap', note: 'No test for empty input' },
  { file: 'c.ts', lines: '5', kind: 'check', note: 'Order matters here' },
];

describe('guide notes refuter', () => {
  it('drops, rewords and keeps by position, and keeps a note with no verdict', () => {
    const r = applyVerdicts(notes, [
      { id: '1', verdict: 'drop', reason: 'a guard at line 2 settles it' },
      { id: '2', verdict: 'reword', reason: 'narrower', note: 'Empty input to parse() has no test' },
    ]);
    expect(r.notes.map((n) => n.note)).toEqual(['Empty input to parse() has no test', 'Order matters here']);
    expect(r.dropped).toEqual([{ ...notes[0], reason: 'a guard at line 2 settles it' }]);
  });

  it('numbers the lines around a note', () => {
    expect(excerpt('l1\nl2\nl3', '2')).toBe('1: l1\n2: l2\n3: l3');
  });

  it('sends each note with its code and skips the call when there are none', async () => {
    let sent = '';
    const out = await verifyGuideNotes({ minutes: 5, notes: notes.slice(0, 1) }, { read: async () => 'x\ny\nretry()', ask: async (t) => ((sent = t), { verdicts: [{ id: '1', verdict: 'drop', reason: 'no' }] }) });
    expect(sent).toContain('3: retry()');
    expect(out.notes).toEqual([]);
    let asked = false;
    await verifyGuideNotes({ notes: [] }, { read: async () => null, ask: async () => ((asked = true), {}) });
    expect(asked).toBe(false);
  });
});
