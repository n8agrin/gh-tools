import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { fetchMine } = await import('../src/github');

test('reads your own PRs, drafts included, with who they wait on', async () => {
  process.env.GH_REVIEW_MINE_FIXTURE = `${import.meta.dir}/fixture.json`;
  const q = await fetchMine();
  delete process.env.GH_REVIEW_MINE_FIXTURE;
  expect(q.prs.length).toBeGreaterThan(0);
  for (const p of q.prs) expect(Array.isArray(p.waitingOn)).toBe(true);
});

test('drops a PR that merged while the search index still calls it open', async () => {
  const fixture = await Bun.file(`${import.meta.dir}/fixture.json`).json();
  const [first] = fixture.data.search.nodes.filter((n: any) => n?.number);
  first.state = 'MERGED';
  const path = join(tmpdir(), `mine-merged-${process.pid}.json`);
  await Bun.write(path, JSON.stringify(fixture));
  process.env.GH_REVIEW_MINE_FIXTURE = path;
  try {
    const q = await fetchMine();
    expect(q.prs.some((p) => p.url === first.url)).toBe(false);
    expect(q.prs.length).toBeGreaterThan(0);
  } finally {
    delete process.env.GH_REVIEW_MINE_FIXTURE;
  }
});
