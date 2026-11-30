import { expect, test } from 'bun:test';
import { diffLines, fixPrompt, matchPosted, parseReplies, parseReview, replyText, reviewPayload } from '../src/review';

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@ fn
 keep
-old
+new
+added
 tail
diff --git a/gone.ts b/gone.ts
--- a/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-bye
`;

test('diffLines lists new-side lines, context included, and skips deleted files', () => {
  const lines = diffLines(DIFF);
  expect([...lines.get('src/a.ts')!]).toEqual([10, 11, 12, 13]);
  expect(lines.has('gone.ts')).toBe(false);
});

test('a finding on a changed line goes inline and one elsewhere goes in the body with its place', () => {
  const findings = [
    { path: 'src/a.ts', line: 11, title: 'Off by one', body: 'Loop ends early.', fix: 'Use <=.' },
    { path: 'src/b.ts', line: 3, title: 'Unused export', body: '' },
  ];
  const p = reviewPayload(findings, diffLines(DIFF), 1, '<!-- m -->', 'Safe to merge after fixes');
  expect(p.comments).toEqual([{ path: 'src/a.ts', line: 11, side: 'RIGHT', body: '**[AI finding]** Off by one\n\nLoop ends early.\n\n**Fix:** Use <=.\n\n<!-- m -->' }]);
  expect(p.outside.map((f) => f.path)).toEqual(['src/b.ts']);
  expect(p.body).toContain('Safe to merge after fixes');
  expect(p.body).toContain('`src/b.ts:3` (not on a changed line)');
  expect(p.body.endsWith('<!-- m -->')).toBe(true);
});

test('parseReview drops findings it could not anchor and refuses a result with no list', () => {
  expect(() => parseReview({})).toThrow();
  const r = parseReview({ verdict: ' ', findings: [{ path: 'a', line: 2, title: 'x', body: 'y' }, { path: 'a', line: 0, title: 'x' }, { path: '', line: 1, title: 'x' }, { path: 'a', line: 1, title: ' ' }] });
  expect(r).toEqual({ verdict: undefined, findings: [{ path: 'a', line: 2, title: 'x', body: 'y', fix: undefined }] });
});

test('the fix prompt numbers each finding, and replies keep only ones that name a real finding once', () => {
  const prompt = fixPrompt([{ path: 'a.ts', line: 1, title: 'T1', body: 'B1', commentId: 5 }, { path: 'b.ts', line: 2, title: 'T2', body: '', fix: 'F2', commentId: null }], 2);
  expect(prompt).toContain('1. `a.ts:1` T1');
  expect(prompt).toContain('2. `b.ts:2` T2\n   Suggested fix: F2');
  const replies = parseReplies({ replies: [{ n: 1, outcome: 'fixed', reply: 'Done.' }, { n: 1, outcome: 'fixed', reply: 'again' }, { n: 3, reply: 'x' }, { n: 2, outcome: 'nope', reply: ' ok ' }, { n: 2, reply: '' }] }, 2);
  expect(replies).toEqual([{ n: 1, outcome: 'fixed', reply: 'Done.' }, { n: 2, outcome: 'fixed', reply: 'ok' }]);
  expect(parseReplies({}, 2)).toEqual([]);
});

test('a reply says what happened and to which commit', () => {
  expect(replyText({ n: 1, outcome: 'fixed', reply: 'Added the guard.' }, 'abcdef1234567', '<!-- m -->')).toBe('**[AI fix]** Fixed in abcdef1234. Added the guard.\n\n<!-- m -->');
  expect(replyText({ n: 1, outcome: 'declined', reply: 'The caller already checks.' }, 'abc', '').trim()).toBe('**[AI fix]** Left as is. The caller already checks.');
});

test("findings line up with a posting reviewer's own inline comments, and one it put in the body gets none", () => {
  const f = (path: string, line: number) => ({ path, line, title: 't', body: '' });
  const posted = matchPosted([f('a.ts', 1), f('a.ts', 1), f('b.ts', 9)], [{ id: 11, path: 'a.ts', line: 1 }, { id: 12, path: 'a.ts', line: 1 }]);
  expect(posted.map((p) => p.commentId)).toEqual([11, 12, null]);
  expect(parseReview({ reviewId: 42, findings: [] }).reviewId).toBe(42);
  expect(parseReview({ reviewId: 'x', findings: [] }).reviewId).toBeUndefined();
});
