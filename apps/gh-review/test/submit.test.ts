import { expect, test } from 'bun:test';
import { ghApiError, pendingDraftMessage, reviewPayload } from '../src/github';

const sha = 'a'.repeat(40);

test('builds the create-review body with line comments', () => {
  const p = reviewPayload('COMMENT', '  Looks close. ', [{ path: 'a.ts', line: 12, side: 'RIGHT', body: ' nit ' }], sha);
  expect(p).toEqual({ event: 'COMMENT', body: 'Looks close.', commit_id: sha, comments: [{ path: 'a.ts', line: 12, side: 'RIGHT', body: 'nit' }] });
});

test('approve needs nothing else', () => {
  expect(reviewPayload('APPROVE', '', [], sha).event).toBe('APPROVE');
});

test('rejects what GitHub would reject', () => {
  expect(() => reviewPayload('REQUEST_CHANGES', ' ', [], sha)).toThrow('summary');
  expect(() => reviewPayload('COMMENT', '', [], sha)).toThrow();
  expect(() => reviewPayload('MERGE', 'x', [], sha)).toThrow('unknown');
  expect(() => reviewPayload('COMMENT', 'x', [], 'abc')).toThrow('commit');
  expect(() => reviewPayload('COMMENT', '', [{ path: 'a.ts', line: 0, side: 'RIGHT', body: 'x' }], sha)).toThrow('bad line comment');
  expect(() => reviewPayload('COMMENT', '', [{ path: 'a.ts', line: 3, side: 'UP' as any, body: 'x' }], sha)).toThrow('bad line comment');
});

test("names GitHub's reason, which gh prints on stdout, not stderr", () => {
  const out = '{"message":"Unprocessable Entity","errors":["User can only have one pending review per pull request"],"status":"422"}';
  expect(ghApiError(out, 'gh: Unprocessable Entity (HTTP 422)\n', 1)).toBe('User can only have one pending review per pull request (Unprocessable Entity (HTTP 422))');
  const field = '{"message":"Validation Failed","errors":[{"resource":"PullRequestReviewComment","field":"line","code":"invalid"}]}';
  expect(ghApiError(field, 'gh: Validation Failed (HTTP 422)', 1)).toBe('line invalid (Validation Failed (HTTP 422))');
  expect(ghApiError('', 'gh: Not Found (HTTP 404)', 1)).toBe('gh: Not Found (HTTP 404)');
});

test('points at the draft review that blocks a new one', () => {
  const msg = pendingDraftMessage({ html_url: 'https://github.com/o/r/pull/1#pullrequestreview-9', commit_id: 'dce1fe1' + '0'.repeat(33) });
  expect(msg).toContain('#pullrequestreview-9, started at dce1fe1');
  expect(msg).toContain('Submit or delete that draft');
  expect(pendingDraftMessage(undefined)).toStartWith('You have an unsent draft review on GitHub, and');
});
