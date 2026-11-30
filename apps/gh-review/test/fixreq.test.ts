import { expect, test } from 'bun:test';
import { fixRequestBody, parseFixRequest } from '../src/fixreq';

test('a fix request keeps well-formed items, and needs at least one item or a note', () => {
  expect(() => parseFixRequest({ items: [] })).toThrow();
  const req = parseFixRequest({ items: [{ id: 1, kind: 'line', author: 'sam', body: 'x', path: 'a.ts', line: 4, note: ' ' }, { id: 'no', kind: 'line', author: 'a', body: 'y' }, { id: 2, kind: 'review', author: 'kim', body: 'z', path: 'ignored.ts' }], note: '' });
  expect(req).toEqual({ items: [{ id: 1, kind: 'line', author: 'sam', body: 'x', path: 'a.ts', line: 4, note: undefined }, { id: 2, kind: 'review', author: 'kim', body: 'z', path: null, line: null, note: undefined }], note: undefined });
  expect(parseFixRequest({ note: ' bump it ' })).toEqual({ items: [], note: 'bump it' });
});

test('the comment reads as a list and carries the request as hidden JSON that survives dashes', () => {
  const req = { items: [{ id: 9, kind: 'line' as const, author: 'sam', body: 'Use the -- flag\nmore', path: 'a.ts', line: 3, note: 'pass --dry-run' }], note: 'also re-run' };
  const body = fixRequestBody(req);
  expect(body).toContain('1. @sam on `a.ts:3`: Use the -- flag\n   **How:** pass --dry-run');
  const hidden = body.slice(body.indexOf('<!-- gh-runner:fix ') + 19, body.lastIndexOf(' -->'));
  expect(hidden).not.toContain('--');
  expect(JSON.parse(hidden)).toEqual(req);
});
