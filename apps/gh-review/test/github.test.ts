import { expect, test } from 'bun:test';
import { fill } from '../src/actions';
import { fetchQueue } from '../src/github';

process.env.GH_REVIEW_FIXTURE = `${import.meta.dir}/fixture.json`;

test('reads a search result into rows', async () => {
  const q = await fetchQueue();
  expect(q.viewer).toBe('n8agrin');
  expect(q.prs).toHaveLength(4);
  const fix = q.prs.find((p) => p.number === 63901)!;
  expect(fix.requestedVia).toBe('direct');
  expect(fix.ci).toBe('success');
  const autosave = q.prs.find((p) => p.number === 63877)!;
  expect(autosave.requestedVia).toEqual(['frontend']);
  expect(autosave.ci).toBe('failure');
  expect(autosave.requestedAt < autosave.updatedAt).toBe(true);
  expect(autosave.autoMerge).toBe(false);
  expect(q.prs.find((p) => p.number === 63910)!.autoMerge).toBe(true);
});

test('fills action templates', () => {
  const pr = { url: 'https://github.com/a/b/pull/1', repo: 'a/b', number: 1, title: 't', author: 'x' };
  expect(fill('/nate-pr-summary {url}', pr)).toBe('/nate-pr-summary https://github.com/a/b/pull/1');
  expect(fill('{repo}#{number} by {author}', pr)).toBe('a/b#1 by x');
});

test('runs an action and records its output', async () => {
  const { startAction, listRuns } = await import('../src/actions');
  const pr = { url: 'https://github.com/a/b/pull/2', repo: 'a/b', number: 2, title: 't', author: 'x' } as any;
  await startAction({ key: 'e', label: 'Echo', command: ['echo', 'hi {repo}#{number}'] }, pr);
  await Bun.sleep(300);
  const run = listRuns().find((r) => r.prUrl === pr.url)!;
  expect(run.status).toBe('done');
  expect(run.tail).toBe('hi a/b#2');
});

test('keeps a PR you were asked on and only commented', async () => {
  const { toPR, commentedOnly } = await import('../src/github');
  const raw = JSON.parse(await Bun.file(`${import.meta.dir}/fixture.json`).text());
  const base = raw.data.search.nodes.find((n: any) => n?.number === 63901);
  // GitHub has cleared the request after the comment-only review; only the timeline event remains.
  const n = {
    ...base,
    reviewRequests: { nodes: [] },
    viewerLatestReview: { state: 'COMMENTED' },
    timelineItems: { nodes: [{ createdAt: '2026-09-15T16:34:53Z', requestedReviewer: { __typename: 'User', login: 'n8agrin' } }] },
  };
  expect(commentedOnly(n, 'n8agrin')).toBe(true);
  const pr = toPR(n, 'n8agrin');
  expect(pr.requestedVia).toBe('direct');
  expect(pr.requestedAt).toBe('2026-09-15T16:34:53Z');
  expect(pr.myReview).toBe('COMMENTED');
  expect(commentedOnly({ ...n, viewerLatestReview: { state: 'APPROVED' } }, 'n8agrin')).toBe(false);
  expect(commentedOnly({ ...n, timelineItems: { nodes: [] } }, 'n8agrin')).toBe(false);
});

test('a comment you left since you were last asked moves the PR out of waiting', async () => {
  const { toPR, commentedSince } = await import('../src/github');
  const raw = JSON.parse(await Bun.file(`${import.meta.dir}/fixture.json`).text());
  const base = raw.data.search.nodes.find((n: any) => n?.number === 63901);
  const asked = { createdAt: '2026-09-15T16:34:53Z', requestedReviewer: { __typename: 'User', login: 'n8agrin' } };
  const n = { ...base, reviewRequests: { nodes: [] }, viewerLatestReview: { state: 'COMMENTED', submittedAt: '2026-09-16T09:00:00Z' }, timelineItems: { nodes: [asked] } };
  expect(commentedSince(toPR(n, 'n8agrin'))).toBe(true);
  // Asked again after the comment: it waits on you again.
  const again = { ...n, timelineItems: { nodes: [asked, { ...asked, createdAt: '2026-09-17T10:00:00Z' }] } };
  expect(commentedSince(toPR(again, 'n8agrin'))).toBe(false);
  expect(commentedSince(toPR({ ...n, viewerLatestReview: { state: 'APPROVED', submittedAt: '2026-09-16T09:00:00Z' } }, 'n8agrin'))).toBe(false);
  expect(commentedSince(toPR({ ...n, state: 'MERGED' }, 'n8agrin'))).toBe(false);
});

test('keeps a PR that left your requests, marked with why', async () => {
  const { toPR, stillLeft } = await import('../src/github');
  const raw = JSON.parse(await Bun.file(`${import.meta.dir}/fixture.json`).text());
  const base = raw.data.search.nodes.find((n: any) => n?.number === 63877);
  const prev = toPR(base, 'n8agrin');
  // A teammate's approval cleared the team request.
  const gone = { ...base, reviewRequests: { nodes: [] }, viewerLatestReview: null };
  const left = (n: any) => {
    const out = stillLeft(prev, n, 'n8agrin');
    return 'pr' in out ? out.pr : null;
  };
  expect(left({ ...gone, reviewDecision: 'APPROVED' })).toMatchObject({ left: 'approved', requestedVia: ['frontend'], requestedAt: prev.requestedAt });
  expect(left({ ...gone, state: 'MERGED', reviewDecision: 'APPROVED' })?.left).toBe('merged');
  expect(left({ ...gone, state: 'CLOSED' })?.left).toBe('closed');
  expect(left({ ...gone, reviewDecision: 'REVIEW_REQUIRED' })?.left).toBe('unrequested');
  // Your own approval sends it to Done instead.
  expect(stillLeft(prev, { ...gone, viewerLatestReview: { state: 'APPROVED', submittedAt: '2026-12-01T00:00:00Z' } }, 'n8agrin')).toHaveProperty('reviewed.review', 'APPROVED');
});

test('a submitted Copilot review counts as a bug pass', async () => {
  const { hasCopilotReview } = await import('../src/github');
  expect(hasCopilotReview([{ author: { login: 'copilot-pull-request-reviewer' }, state: 'COMMENTED' }])).toBe(true);
  expect(hasCopilotReview([{ author: { login: 'Copilot-Pull-Request-Reviewer[bot]' }, state: 'COMMENTED' }])).toBe(true);
  expect(hasCopilotReview([{ author: { login: 'copilot-pull-request-reviewer' }, state: 'PENDING' }])).toBe(false);
  expect(hasCopilotReview([{ author: { login: 'n8agrin' }, state: 'APPROVED' }])).toBe(false);
  const quota = { author: { login: 'copilot-pull-request-reviewer' }, state: 'COMMENTED', body: 'Copilot was unable to review this pull request because the user who requested the review has insufficient remaining quota.' };
  expect(hasCopilotReview([quota])).toBe(false);
  expect(hasCopilotReview([quota, { author: { login: 'copilot-pull-request-reviewer' }, state: 'COMMENTED', body: 'Changes recommended' }])).toBe(true);
});

test('reads a PR to import from a link, owner/repo#n, or a bare number', async () => {
  const { parsePRRef } = await import('../src/github');
  const app = 'https://github.com/acme/app/pull/69713';
  expect(parsePRRef('https://github.com/acme/app/pull/69713')).toBe(app);
  expect(parsePRRef(' https://github.com/acme/app/pull/69713/files ')).toBe(app);
  expect(parsePRRef('69713', 'acme/app')).toBe(app);
  expect(parsePRRef('#69713', 'acme/app')).toBe(app);
  // A bare number means nothing until your config names a repo.
  expect(parsePRRef('69713')).toBeNull();
  expect(parsePRRef('acme/cli#12')).toBe('https://github.com/acme/cli/pull/12');
  expect(parsePRRef('pivot totals')).toBeNull();
  expect(parsePRRef('https://github.com/acme/app/issues/5')).toBeNull();
});

test('reads the issues a PR closes, cutting long bodies', async () => {
  const { toLinkedIssues } = await import('../src/github');
  const res = { data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ number: 74056, title: 'Route lookups through the memo', url: 'https://github.com/o/r/issues/74056', body: 'x'.repeat(9000), repository: { nameWithOwner: 'o/r' } }] } } } } };
  const [i] = toLinkedIssues(res);
  expect(i).toMatchObject({ repo: 'o/r', number: 74056, title: 'Route lookups through the memo' });
  expect(i.body).toHaveLength(8000);
  expect(toLinkedIssues({ data: { repository: null } })).toEqual([]);
});

test('your own PR is on whoever is asked or assigned, never on you', async () => {
  const { toMine } = await import('../src/github');
  const raw = JSON.parse(await Bun.file(`${import.meta.dir}/fixture.json`).text());
  const base = raw.data.search.nodes.find((n: any) => n?.number === 63901);
  const asked = { nodes: [{ requestedReviewer: { __typename: 'User', login: 'sam' } }, { requestedReviewer: { __typename: 'Bot', login: 'Copilot' } }] };
  const assigned = (...logins: string[]) => ({ nodes: logins.map((login) => ({ login })) });
  expect(toMine({ ...base, reviewRequests: asked, assignees: assigned('n8agrin', 'kim', 'sam') }, 'n8agrin').waitingOn).toEqual(['@sam', '@kim']);
  expect(toMine({ ...base, reviewRequests: { nodes: [] }, assignees: assigned('n8agrin') }, 'n8agrin').waitingOn).toEqual([]);
  // Older cached nodes have no assignees.
  expect(toMine({ ...base, reviewRequests: { nodes: [] }, assignees: undefined }, 'n8agrin').waitingOn).toEqual([]);
});
