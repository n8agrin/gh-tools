import { expect, test } from 'bun:test';
// @ts-ignore plain JS module shared with the pages
import { freshRequests } from '../public/notify.js';

const pr = (n: number, requestedAt: string, extra = {}) => ({ url: `https://github.com/o/r/pull/${n}`, requestedAt, updatedAt: requestedAt, ...extra });

test('the first look only takes note; later looks name requests that are new, asked again, and not set aside or done', () => {
  const first = freshRequests({ prs: [pr(1, '2026-12-01T00:00:00Z')] }, null);
  expect(first.fresh).toEqual([]);

  const res = {
    prs: [pr(1, '2026-12-01T00:00:00Z'), pr(1, '2026-12-02T00:00:00Z'), pr(2, '2026-12-02T00:00:00Z'), pr(3, '2026-12-02T00:00:00Z'), pr(4, '2026-12-02T00:00:00Z'), pr(5, '2026-12-02T00:00:00Z', { imported: true })],
    skipped: { 'https://github.com/o/r/pull/3': '2026-12-02T01:00:00Z' },
    done: [{ pr: { url: 'https://github.com/o/r/pull/4' }, doneAt: '2026-12-02T01:00:00Z' }],
  };
  const { fresh, keys } = freshRequests(res, first.keys);
  expect(fresh.map((p: { url: string; requestedAt: string }) => `${p.url.split('/').pop()} ${p.requestedAt}`)).toEqual(['1 2026-12-02T00:00:00Z', '2 2026-12-02T00:00:00Z']);
  expect(keys).toHaveLength(5);
});
