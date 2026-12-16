// Everything that talks to GitHub lives here, so the UI, the CLI, and Claude commands all read the
// queue the same way. It shells out to `gh` so it rides on your existing gh login.

export interface ReviewPR {
  id: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  isDraft: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  labels: string[];
  ci: 'success' | 'failure' | 'pending' | null;
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or null when the repo doesn't require reviews. */
  reviewDecision: string | null;
  /** People with write access whose latest review approved the head commit. relay's high tier needs two. */
  approvals?: number;
  /** "direct" when you were asked by name, otherwise the team slugs that pulled you in. */
  requestedVia: 'direct' | string[];
  /** When the request that put this in front of you was made; falls back to when the PR opened. */
  requestedAt: string;
  createdAt: string;
  updatedAt: string;
  comments: number;
  /** Branch names, used to spot stacks: a PR whose base is another PR's head sits on top of it. */
  baseRef: string;
  headRef: string;
  /** The head commit, so a review run on an older one can show as stale. */
  headSha: string;
  /** Someone turned on GitHub's auto-merge, so it merges by itself once its checks and reviews allow. */
  autoMerge?: boolean;
  /** CONFLICTING when it can't merge into its base; null while GitHub is still working it out. */
  mergeable: 'MERGEABLE' | 'CONFLICTING' | null;
  defaultBranch: string;
  /** GitHub's own stack, when the author made one. Holds every layer, not just the ones asking you. */
  stack: NativeStack | null;
  /** Your latest review, e.g. COMMENTED. */
  myReview: string | null;
  /** When you left that review. */
  myReviewAt?: string | null;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  /** You pulled it in yourself (say, it merged before you got to it) rather than being asked. */
  imported?: boolean;
  /**
   * It left your requests without your review: someone else approved it (a teammate's review clears a team
   * request), it merged or closed, or the request was taken off. Or you commented since you were last asked,
   * which is your part done until someone asks again. It stays in the queue until you clear it.
   */
  left?: 'merged' | 'closed' | 'commented' | 'approved' | 'unrequested';
}

/** A PR you approved or asked changes on, which goes to Done. */
export interface ReviewedPR {
  pr: ReviewPR;
  review: 'APPROVED' | 'CHANGES_REQUESTED';
  at: string;
}

export interface StackEntry {
  position: number;
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft: boolean;
  /** Your latest review on that layer, e.g. COMMENTED or APPROVED. */
  myReview: string | null;
}

export interface NativeStack {
  id: string;
  size: number;
  base: string;
  position: number;
  entries: StackEntry[];
}

export interface Queue {
  viewer: string;
  fetchedAt: string;
  prs: ReviewPR[];
  /** PRs your latest review approved or asked changes on, including merged and closed ones. */
  reviewed: ReviewedPR[];
}

const PR_FIELDS = `
  id number title url isDraft createdAt updatedAt state mergeable
  autoMergeRequest { enabledAt }
  additions deletions changedFiles reviewDecision
  author { login }
  viewerLatestReview { state submittedAt }
  baseRefName headRefName headRefOid
  repository { nameWithOwner defaultBranchRef { name } }
  labels(first: 100) { nodes { name } }
  latestOpinionatedReviews(first: 50, writersOnly: true) { nodes { state commit { oid } } }
  comments { totalCount }
  stackEntry { position }
  stack {
    id size baseRefName
    entries(first: 50) { nodes { position pullRequest { number title url state isDraft viewerLatestReview { state } } } }
  }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  assignees(first: 10) { nodes { login } }
  reviewRequests(first: 30) {
    nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } }
  }
  timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 30) {
    nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { __typename ... on User { login } ... on Team { slug } } } }
  }
`;

const QUERY = `
query($q: String!, $n: Int!) {
  viewer { login }
  search(type: ISSUE, query: $q, first: $n) {
    nodes {
      ... on PullRequest { ${PR_FIELDS} }
    }
  }
}`;

const SEARCH = 'is:pr is:open archived:false review-requested:@me';
// GitHub clears your request once you leave any review, even comments only. Those stay until you clear them.
// Merged and closed ones too, so a PR you approved lands in Done even if it merged before the next fetch.
const REVIEWED = 'is:pr archived:false reviewed-by:@me -review-requested:@me -author:@me sort:updated-desc';

async function gh(args: string[]): Promise<string> {
  const proc = Bun.spawn(['gh', ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(err.trim() || `gh exited ${code}`);
  return out;
}

const CI: Record<string, ReviewPR['ci']> = { SUCCESS: 'success', FAILURE: 'failure', ERROR: 'failure', PENDING: 'pending', EXPECTED: 'pending' };

type Reviewer = { __typename: string; login?: string; slug?: string } | null;
const who = (r: Reviewer) => (r?.__typename === 'User' ? `@${r.login}` : r?.__typename === 'Team' ? r.slug! : '');

// Exported for tests: turns one search node into the row the app shows.
export function toPR(n: any, viewer: string): ReviewPR {
  const pending: string[] = n.reviewRequests.nodes.map((x: any) => who(x.requestedReviewer)).filter(Boolean);
  const events: { createdAt: string; requestedReviewer: Reviewer }[] = n.timelineItems.nodes;
  // A comment-only review clears the pending request, so the request event is what shows you were asked.
  const direct = pending.includes(`@${viewer}`) || commentedOnly(n, viewer);
  // review-requested:@me matched, so if you aren't named directly a team of yours was. We can't
  // tell which of the requested teams you're on without an extra call, so show all of them.
  const teams = pending.filter((p) => !p.startsWith('@'));
  const mine = direct ? [`@${viewer}`] : teams;
  const asked = events.filter((e) => mine.includes(who(e.requestedReviewer))).at(-1);
  return {
    id: n.id,
    repo: n.repository.nameWithOwner,
    number: n.number,
    title: n.title,
    url: n.url,
    author: n.author?.login ?? 'ghost',
    isDraft: n.isDraft,
    additions: n.additions,
    deletions: n.deletions,
    changedFiles: n.changedFiles,
    labels: n.labels.nodes.map((l: any) => l.name),
    ci: CI[n.commits.nodes[0]?.commit.statusCheckRollup?.state ?? ''] ?? null,
    reviewDecision: n.reviewDecision ?? null,
    approvals: (n.latestOpinionatedReviews?.nodes ?? []).filter((r: any) => r.state === 'APPROVED' && r.commit?.oid === n.headRefOid).length,
    requestedVia: direct ? 'direct' : teams,
    requestedAt: asked?.createdAt ?? n.createdAt,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    comments: n.comments.totalCount,
    baseRef: n.baseRefName ?? '',
    headRef: n.headRefName ?? '',
    headSha: n.headRefOid ?? '',
    autoMerge: !!n.autoMergeRequest,
    mergeable: n.mergeable === 'CONFLICTING' || n.mergeable === 'MERGEABLE' ? n.mergeable : null,
    defaultBranch: n.repository.defaultBranchRef?.name ?? '',
    stack: n.stack
      ? {
          id: n.stack.id,
          size: n.stack.size,
          base: n.stack.baseRefName,
          position: n.stackEntry?.position ?? 0,
          entries: n.stack.entries.nodes.map((e: any) => ({
            position: e.position,
            number: e.pullRequest.number,
            title: e.pullRequest.title,
            url: e.pullRequest.url,
            state: e.pullRequest.state,
            isDraft: e.pullRequest.isDraft,
            myReview: e.pullRequest.viewerLatestReview?.state ?? null,
          })),
        }
      : null,
    myReview: n.viewerLatestReview?.state ?? null,
    myReviewAt: n.viewerLatestReview?.submittedAt ?? null,
    state: n.state ?? 'OPEN',
  };
}

/** You were asked by name and your latest review only commented, so GitHub's search dropped it. */
export function commentedOnly(n: any, viewer: string): boolean {
  return (n.state ?? 'OPEN') === 'OPEN' && n.viewerLatestReview?.state === 'COMMENTED' && n.timelineItems.nodes.some((e: any) => e.requestedReviewer?.login === viewer);
}

/** One of your own open PRs, for the separate My PRs page. */
export interface MyPR extends ReviewPR {
  /** Who it's on: reviewers still asked and not yet answered (@logins and team slugs), then anyone else assigned. */
  waitingOn: string[];
}

export interface MyQueue {
  viewer: string;
  fetchedAt: string;
  prs: MyPR[];
}

// Merged and closed PRs drop out, which is what "done" means for your own PRs. The search index
// lags a merge by minutes, so fetchMine also checks each PR's own state.
const MINE = 'is:pr is:open archived:false author:@me sort:updated-desc';

// GitHub answers a 100-PR search with these fields with a 502 after about 10 seconds, so ask in pages.
const MINE_PAGE = 25;
const MINE_MAX = 100;
const PAGED = `
query($q: String!, $n: Int!, $after: String) {
  viewer { login }
  search(type: ISSUE, query: $q, first: $n, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { ${PR_FIELDS} } }
  }
}`;

export function toMine(n: any, viewer: string): MyPR {
  const asked: string[] = n.reviewRequests.nodes.map((x: any) => who(x.requestedReviewer)).filter(Boolean);
  // Assigning someone is how you hand a PR over too. Bots can't be assigned, so only you are left out.
  const assigned: string[] = (n.assignees?.nodes ?? []).map((a: any) => `@${a.login}`).filter((a: string) => a !== `@${viewer}`);
  const waitingOn = [...new Set([...asked, ...assigned])];
  return { ...toPR(n, viewer), waitingOn, requestedVia: 'direct', requestedAt: n.createdAt };
}

/** One search, a page at a time. A 5xx is GitHub timing out, so that page is tried once more. */
async function searchPages(q: string): Promise<{ viewer: string; nodes: any[] }> {
  const nodes: any[] = [];
  let viewer = '';
  let after: string | null = null;
  do {
    const args = ['api', 'graphql', '-f', `query=${PAGED}`, '-f', `q=${q}`, '-F', `n=${MINE_PAGE}`, ...(after ? ['-f', `after=${after}`] : [])];
    const data = JSON.parse(await gh(args).catch((e) => (/HTTP 5\d\d/.test(e.message) ? gh(args) : Promise.reject(e)))).data;
    viewer = data.viewer.login;
    nodes.push(...data.search.nodes);
    after = data.search.pageInfo.hasNextPage ? data.search.pageInfo.endCursor : null;
  } while (after && nodes.length < MINE_MAX);
  return { viewer, nodes };
}

/** Your own open PRs, drafts included. Kept apart from fetchQueue so the review queue never sees them. */
export async function fetchMine(): Promise<MyQueue> {
  const fixture = process.env.GH_REVIEW_MINE_FIXTURE;
  // Ready PRs and drafts are two searches side by side, which halves the wait.
  const data = fixture ? JSON.parse(await Bun.file(fixture).text()).data : null;
  const [ready, drafts] = data
    ? [{ viewer: data.viewer.login, nodes: data.search.nodes }, { nodes: [] }]
    : await Promise.all([searchPages(`${MINE} draft:false`), searchPages(`${MINE} draft:true`)]);
  const viewer = ready.viewer;
  const prs = [...ready.nodes, ...drafts.nodes].filter((n: any) => n?.number).map((n: any) => toMine(n, viewer)).filter((p) => p.state === 'OPEN');
  return { viewer, fetchedAt: new Date().toISOString(), prs };
}

/** One of your PRs that merged. */
export interface Merged {
  url: string;
  repo: string;
  number: number;
  title: string;
  mergedAt: string;
}

const MERGED = `
query($q: String!) {
  search(type: ISSUE, query: $q, first: 100) {
    nodes { ... on PullRequest { url number title mergedAt repository { nameWithOwner } } }
  }
}`;

/** Your PRs merged in the last two days. The board's Done lane keeps the ones from its own local day, so the server needn't know your time zone. */
export async function fetchMerged(now = new Date()): Promise<Merged[]> {
  if (process.env.GH_REVIEW_MINE_FIXTURE) return [];
  const since = new Date(now.getTime() - 2 * 86_400_000).toISOString().slice(0, 10);
  const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=${MERGED}`, '-f', `q=is:pr is:merged author:@me merged:>=${since}`]));
  return out.data.search.nodes.filter((n: any) => n?.url && n.mergedAt && n.repository?.nameWithOwner).map((n: any) => ({ url: n.url, repo: n.repository.nameWithOwner, number: n.number, title: n.title, mergedAt: n.mergedAt }));
}

/** One of your open PRs as the board watcher sees it: just enough to notice a change. */
export interface PulsePR {
  url: string;
  repo: string;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  updatedAt: string;
  mergedAt: string | null;
  ci: string | null;
  conflicting: boolean;
}

export interface Pulse {
  prs: PulsePR[];
  /** GraphQL points left this hour, and when they refill. */
  remaining: number;
  resetAt: string;
}

// A PR's updatedAt moves on pushes, reviews, comments, labels and merges, but not when CI finishes or the base moves under it,
// so the CI rollup and mergeable ride along.
// About one point a call: 15 seconds apart is 240 of the 5,000 an hour.
const PULSE = `
query($q: String!) {
  rateLimit { remaining resetAt }
  search(type: ISSUE, query: $q, first: 100) {
    nodes { ... on PullRequest { url number title state isDraft updatedAt mergedAt mergeable repository { nameWithOwner } commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }
  }
}`;

/** The cheap look the board watcher takes every few seconds. GraphQL has no 304s, so it asks for as little as it can. */
export async function fetchPulse(): Promise<Pulse> {
  const out = JSON.parse(await gh(['api', 'graphql', '-f', `query=${PULSE}`, '-f', `q=${MINE}`])).data;
  const prs = out.search.nodes
    .filter((n: any) => n?.url)
    .map((n: any) => ({ url: n.url, repo: n.repository.nameWithOwner, number: n.number, title: n.title, state: n.state, isDraft: n.isDraft, updatedAt: n.updatedAt, mergedAt: n.mergedAt, ci: n.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null, conflicting: n.mergeable === 'CONFLICTING' }));
  return { prs, remaining: out.rateLimit.remaining, resetAt: out.rateLimit.resetAt };
}

/** Your GitHub login. */
export async function fetchViewer(): Promise<string> {
  return (await gh(['api', 'user', '--jq', '.login'])).trim();
}

/** A PR you pulled into the queue yourself, and when. */
export interface Imported {
  url: string;
  at: string;
}

export async function fetchQueue(imported: Imported[] = [], previous: ReviewPR[] = []): Promise<Queue> {
  // A fixture file lets the app run without GitHub, for demos and tests.
  const fixture = process.env.GH_REVIEW_FIXTURE;
  const search = (q: string, n: number) => gh(['api', 'graphql', '-f', `query=${QUERY}`, '-f', `q=${q}`, '-F', `n=${n}`]).then((r) => JSON.parse(r).data);
  const [data, byMe] = fixture ? [JSON.parse(await Bun.file(fixture).text()).data, null] : await Promise.all([search(SEARCH, 100), search(REVIEWED, 40).catch(() => null)]);
  const viewer: string = data.viewer.login;
  const nodes = [...data.search.nodes, ...(byMe?.search.nodes.filter((n: any) => n?.number && commentedOnly(n, viewer)) ?? [])];
  const prs = nodes.filter((n: any) => n?.number).map((n: any) => toPR(n, viewer));
  // An imported PR that someone has since asked you on shows as a normal request instead.
  const extra = fixture ? [] : await fetchImported(imported.filter((i) => !prs.some((p) => p.url === i.url)), viewer).catch(() => []);
  prs.push(...extra);
  const reviewed: ReviewedPR[] = (byMe?.search.nodes ?? [])
    .filter((n: any) => n?.number && ['APPROVED', 'CHANGES_REQUESTED'].includes(n.viewerLatestReview?.state))
    .map((n: any) => ({ pr: toPR(n, viewer), review: n.viewerLatestReview.state, at: n.viewerLatestReview.submittedAt }));
  // PRs from the last fetch that the searches no longer find stay, fetched one by one, until you clear them.
  const gone = fixture ? [] : previous.filter((p) => !p.imported && !prs.some((x) => x.url === p.url) && !reviewed.some((r) => r.pr.url === p.url));
  const kept = gone.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt)).slice(0, MAX_LEFT);
  const fresh = await fetchNodes(kept.map((p) => p.url)).catch(() => null);
  kept.forEach((prev, k) => {
    // A failed fetch keeps the last copy rather than dropping the row.
    const n = fresh ? fresh[k] : undefined;
    if (n === null) return;
    const out = n ? stillLeft(prev, n, viewer) : { pr: { ...prev, left: prev.left ?? 'unrequested' } };
    if ('reviewed' in out) reviewed.push(out.reviewed);
    else prs.push(out.pr);
  });
  for (const p of prs) if (commentedSince(p) && (!p.left || p.left === 'approved' || p.left === 'unrequested')) p.left = 'commented';
  return { viewer, fetchedAt: new Date().toISOString(), prs, reviewed };
}

/** Enough rows that a busy week stays visible, few enough for one GraphQL call. */
const MAX_LEFT = 60;

/** Your latest review is a comment left after you were last asked, so it waits on the author, not you, until someone asks again. */
export function commentedSince(pr: ReviewPR): boolean {
  return pr.state === 'OPEN' && pr.myReview === 'COMMENTED' && !!pr.myReviewAt && Date.parse(pr.myReviewAt) >= Date.parse(pr.requestedAt);
}

/** Why a PR that left your requests did, most final first. */
export function leftReason(pr: ReviewPR): NonNullable<ReviewPR['left']> {
  if (pr.state === 'MERGED') return 'merged';
  if (pr.state === 'CLOSED') return 'closed';
  if (pr.reviewDecision === 'APPROVED' || (pr.approvals ?? 0) > 0) return 'approved';
  return 'unrequested';
}

/**
 * A PR from the last fetch that the searches no longer find, read fresh. Your own approval or changes request
 * sends it to Done; a comment-only review with the request still on the timeline keeps it as asked, for
 * `commentedSince()` to mark;
 * anything else keeps the row where it was asked, marked with why it left.
 */
export function stillLeft(prev: ReviewPR, n: any, viewer: string): { pr: ReviewPR } | { reviewed: ReviewedPR } {
  const pr = toPR(n, viewer);
  const mine = n.viewerLatestReview;
  if (['APPROVED', 'CHANGES_REQUESTED'].includes(mine?.state)) return { reviewed: { pr, review: mine.state, at: mine.submittedAt } };
  const keep = { ...pr, requestedVia: prev.requestedVia, requestedAt: prev.requestedAt };
  return { pr: commentedOnly(n, viewer) ? keep : { ...keep, left: leftReason(pr) } };
}

const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;

/**
 * What to import from text typed in the filter: a PR link, owner/repo#123, or a bare number,
 * which means a PR in `defaultRepo`. Returns the canonical PR URL, or null.
 */
export function parsePRRef(text: string, defaultRepo: string | null = null): string | null {
  const t = text.trim();
  const link = t.match(PR_URL);
  if (link) return `https://github.com/${link[1]}/${link[2]}/pull/${link[3]}`;
  const ref = t.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (ref) return `https://github.com/${ref[1]}/pull/${ref[2]}`;
  const num = t.match(/^#?(\d+)$/);
  return num && defaultRepo ? `https://github.com/${defaultRepo}/pull/${num[1]}` : null;
}

/** PR nodes by url in one GraphQL call, in the same order; null for one GitHub couldn't find. */
async function fetchNodes(urls: string[]): Promise<any[]> {
  if (!urls.length) return [];
  const parts = urls.map((url, k) => {
    const [, owner, name, number] = url.match(PR_URL)!;
    return `p${k}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequest(number: ${number}) { ${PR_FIELDS} } }`;
  });
  const data = JSON.parse(await gh(['api', 'graphql', '-f', `query=query { ${parts.join('\n')} }`])).data;
  return urls.map((_, k) => data?.[`p${k}`]?.pullRequest ?? null);
}

/** PRs you imported, fresh from GitHub in one call. Their age counts from when you imported them. */
export async function fetchImported(list: Imported[], viewer: string): Promise<ReviewPR[]> {
  if (!list.length) return [];
  const found = await fetchNodes(list.map((i) => i.url));
  return list
    .map((i, k) => {
      const n = found[k];
      if (!n) return null;
      const pr = toPR(n, viewer);
      return { ...pr, requestedVia: 'direct' as const, requestedAt: i.at, imported: true };
    })
    .filter((p): p is ReviewPR => !!p);
}

export interface PRDetail {
  url: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  isDraft: boolean;
  labels: string[];
  baseRef: string;
  baseSha: string;
  headSha: string;
  additions: number;
  deletions: number;
  files: { path: string; additions: number; deletions: number }[];
  /** Copilot has submitted a review. It counts the same as the bug-pass label. */
  copilotReviewed: boolean;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  /** Issues this PR closes ("Fixes #123"), which are usually the spec it answers. */
  linkedIssues: LinkedIssue[];
}

export interface LinkedIssue {
  repo: string;
  number: number;
  title: string;
  url: string;
  body: string;
}

const LINKED = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 5) { nodes { number title url body repository { nameWithOwner } } }
    }
  }
}`;

/** Exported for tests: the issues from the GraphQL answer, bodies cut so a long one can't crowd out the diff. */
export function toLinkedIssues(res: any): LinkedIssue[] {
  const nodes = res?.data?.repository?.pullRequest?.closingIssuesReferences?.nodes ?? [];
  return nodes.map((n: any) => ({ repo: n.repository?.nameWithOwner ?? '', number: n.number, title: n.title ?? '', url: n.url ?? '', body: String(n.body ?? '').slice(0, 8000) }));
}

/** The PR's closing issues. A failure here leaves the brief without them rather than failing the page. */
async function fetchLinkedIssues(repo: string, number: number): Promise<LinkedIssue[]> {
  const [owner, name] = repo.split('/');
  try {
    return toLinkedIssues(JSON.parse(await gh(['api', 'graphql', '-f', `query=${LINKED}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`])));
  } catch {
    return [];
  }
}

/** A submitted review by Copilot, whatever the exact bot login is. Pending requests don't count, and nor does Copilot saying it couldn't review (out of quota, too large). */
export const hasCopilotReview = (reviews: { author?: { login?: string } | null; state?: string; body?: string }[]) =>
  reviews.some((r) => /copilot/i.test(r.author?.login ?? '') && r.state !== 'PENDING' && !/\b(was )?unable to review\b/i.test(r.body ?? ''));

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
export interface LineComment {
  path: string;
  line: number;
  /** LEFT for a removed line, RIGHT for an added or unchanged one, as GitHub's review API wants. */
  side: 'LEFT' | 'RIGHT';
  body: string;
}

/** The body of GitHub's create-review call. Throws on anything GitHub would reject, so nothing half-posts. */
export function reviewPayload(event: string, body: string, comments: LineComment[], commitId: string) {
  if (!['COMMENT', 'APPROVE', 'REQUEST_CHANGES'].includes(event)) throw new Error(`unknown review type: ${event}`);
  if (!/^[0-9a-f]{40}$/.test(commitId)) throw new Error('missing the commit to review');
  const text = body.trim();
  if (event === 'REQUEST_CHANGES' && !text) throw new Error('Requesting changes needs a summary for the author.');
  if (event === 'COMMENT' && !text && !comments.length) throw new Error('Add a summary or at least one line comment.');
  for (const c of comments) {
    if (!c.path || !Number.isInteger(c.line) || c.line < 1 || (c.side !== 'LEFT' && c.side !== 'RIGHT') || !String(c.body ?? '').trim()) throw new Error(`bad line comment on ${c.path}:${c.line}`);
  }
  return { event, body: text, commit_id: commitId, comments: comments.map((c) => ({ path: c.path, line: c.line, side: c.side, body: c.body.trim() })) };
}

/** Posts your review to GitHub. Only the Submit button on the PR page calls this; review runs never do. */
export async function submitReview(url: string, payload: ReturnType<typeof reviewPayload>): Promise<{ url: string }> {
  const m = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/);
  if (!m) throw new Error(`not a PR URL: ${url}`);
  const proc = Bun.spawn(['gh', 'api', '-X', 'POST', `repos/${m[1]}/pulls/${m[2]}/reviews`, '--input', '-'], { stdin: new Blob([JSON.stringify(payload)]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code === 0) return { url: JSON.parse(out).html_url ?? url };
  const why = ghApiError(out, err, code);
  if (!PENDING_TAKEN.test(why)) throw new Error(why);
  // GitHub keeps one unsent draft review per person per PR, and REST can't add to it, so say where it is.
  const drafts = JSON.parse(await gh(['api', `repos/${m[1]}/pulls/${m[2]}/reviews?per_page=100`]).catch(() => '[]'));
  const me = await fetchViewer().catch(() => '');
  throw new Error(pendingDraftMessage(drafts.find((r: any) => r.state === 'PENDING' && (!me || r.user?.login === me))));
}

const PENDING_TAKEN = /one pending review/i;

/** What GitHub said, from the JSON body gh prints on stdout, since its stderr only has the status line. Exported for tests. */
export function ghApiError(out: string, err: string, code: number): string {
  let res: any = null;
  try {
    res = JSON.parse(out);
  } catch {}
  const errors: string[] = (Array.isArray(res?.errors) ? res.errors : []).map((e: any) => (typeof e === 'string' ? e : e?.message || [e?.field, e?.code].filter(Boolean).join(' '))).filter(Boolean);
  const status = err.trim().split('\n').pop() || `gh exited ${code}`;
  if (errors.length) return `${errors.join('; ')} (${status.replace(/^gh: /, '')})`;
  return status || out.trim();
}

/** The 422 for a second pending review, said so you can act on it. Exported for tests. */
export function pendingDraftMessage(draft: { html_url?: string; commit_id?: string } | undefined): string {
  const where = draft?.html_url ? ` (${draft.html_url}${draft.commit_id ? `, started at ${draft.commit_id.slice(0, 7)}` : ''})` : '';
  return `You have an unsent draft review on GitHub${where}, and GitHub allows only one per PR. Submit or delete that draft on GitHub, then submit here again. Your comments are still saved here.`;
}

/** Files an issue in a PR's repo. Only the follow-up issue form on the PR page calls this, after a confirm. */
export async function createIssue(prUrl: string, title: string, body: string): Promise<{ url: string; number: number }> {
  const m = prUrl.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/);
  if (!m) throw new Error(`not a PR URL: ${prUrl}`);
  const t = title.trim();
  if (!t) throw new Error('An issue needs a title.');
  const proc = Bun.spawn(['gh', 'api', '-X', 'POST', `repos/${m[1]}/issues`, '--input', '-'], { stdin: new Blob([JSON.stringify({ title: t, body: body.trim() })]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(err.trim() || out.trim() || `gh exited ${code}`);
  const res = JSON.parse(out);
  return { url: res.html_url, number: res.number };
}

export interface PRComment {
  id: number;
  user: string;
  bot: boolean;
  body: string;
  at: string;
  url: string;
}
export interface LineThreadComment extends PRComment {
  path: string;
  /** Null when the code moved on and GitHub marks the comment outdated. */
  line: number | null;
  originalLine: number | null;
  side: 'LEFT' | 'RIGHT';
  replyTo: number | null;
}
export interface ReviewSummary extends PRComment {
  state: string;
}

const isBot = (u: any) => u?.type === 'Bot' || /\[bot\]$/.test(u?.login ?? '');

/** Everyone's comments on a PR, read only: line comments, the conversation, and each review's summary. */
export async function fetchComments(url: string): Promise<{ lines: LineThreadComment[]; conversation: PRComment[]; reviews: ReviewSummary[] }> {
  const m = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/);
  if (!m) throw new Error(`not a PR URL: ${url}`);
  // --jq prints one object per line, which survives --paginate joining pages together.
  const list = async (path: string) =>
    (await gh(['api', '--paginate', `repos/${m[1]}/${path}?per_page=100`, '--jq', '.[] | tojson']))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  const [lines, issue, reviews] = await Promise.all([list(`pulls/${m[2]}/comments`), list(`issues/${m[2]}/comments`), list(`pulls/${m[2]}/reviews`)]);
  const base = (c: any): PRComment => ({ id: c.id, user: c.user?.login ?? 'ghost', bot: isBot(c.user), body: c.body ?? '', at: c.submitted_at ?? c.created_at, url: c.html_url });
  return {
    lines: lines.map((c) => ({ ...base(c), path: c.path, line: c.line ?? null, originalLine: c.original_line ?? null, side: c.side === 'LEFT' ? 'LEFT' : 'RIGHT', replyTo: c.in_reply_to_id ?? null })),
    conversation: issue.map(base),
    // Pending reviews are someone's unsent draft, and a bare COMMENTED review is just the wrapper for line comments.
    reviews: reviews.filter((r) => r.state !== 'PENDING' && (r.body?.trim() || r.state !== 'COMMENTED')).map((r) => ({ ...base(r), state: r.state })),
  };
}

/** One file's text at a commit, read only, for previews like rendered markdown. */
export async function fetchFile(url: string, path: string, sha: string): Promise<string> {
  const m = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/);
  if (!m) throw new Error(`not a PR URL: ${url}`);
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('missing the commit to read');
  if (!path || path.split('/').some((p) => p === '..' || p === '')) throw new Error(`bad path: ${path}`);
  const enc = path.split('/').map(encodeURIComponent).join('/');
  return gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${m[1]}/contents/${enc}?ref=${sha}`]);
}

/** The PR's unified diff, for the page's one-file-at-a-time view. */
export async function fetchDiff(url: string): Promise<string> {
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(url)) throw new Error(`not a PR URL: ${url}`);
  return gh(['pr', 'diff', url]);
}

/** One PR, fresh from GitHub. The page and the review workflow both use it, so labels are never stale. */
export async function fetchPR(url: string): Promise<PRDetail> {
  const m = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/);
  if (!m) throw new Error(`not a PR URL: ${url}`);
  const fields = 'title,body,author,isDraft,labels,baseRefName,baseRefOid,headRefOid,additions,deletions,files,reviews,state';
  const [n, linkedIssues] = await Promise.all([gh(['pr', 'view', url, '--json', fields]).then((o) => JSON.parse(o)), fetchLinkedIssues(m[1], Number(m[2]))]);
  return {
    url,
    repo: m[1],
    number: Number(m[2]),
    title: n.title,
    body: n.body ?? '',
    author: n.author?.login ?? 'ghost',
    isDraft: n.isDraft,
    labels: n.labels.map((l: any) => l.name),
    baseRef: n.baseRefName,
    baseSha: n.baseRefOid,
    headSha: n.headRefOid,
    additions: n.additions,
    deletions: n.deletions,
    files: (n.files ?? []).map((f: any) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
    copilotReviewed: hasCopilotReview(n.reviews ?? []),
    state: n.state,
    linkedIssues,
  };
}

/** A GitHub notification that wants you: an @-mention, a reply on a thread you're in, an assignment. */
export interface Mention {
  /** The notification thread's id, which marking it read needs. */
  id: string;
  reason: string;
  repo: string;
  title: string;
  /** PullRequest, Issue, Discussion and so on. */
  kind: string;
  /** The page to open on github.com. */
  url: string;
  updatedAt: string;
}

/** Review requests are the review queue's, and CI, state changes and subscriptions are noise. */
const MENTION_REASONS = new Set(['mention', 'team_mention', 'comment', 'assign']);

/** Exported for tests: one notification as a row, or null for a reason Today leaves out. */
export function toMention(n: any): Mention | null {
  if (!MENTION_REASONS.has(n?.reason)) return null;
  const repo: string = n.repository?.full_name ?? '';
  const api: string = n.subject?.url ?? '';
  const m = api.match(/^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/(pulls|issues)\/(\d+)$/);
  const url = m ? `https://github.com/${m[1]}/${m[2] === 'pulls' ? 'pull' : 'issues'}/${m[3]}` : (n.repository?.html_url ?? `https://github.com/${repo}`);
  return { id: String(n.id), reason: n.reason, repo, title: n.subject?.title ?? '', kind: n.subject?.type ?? '', url, updatedAt: n.updated_at };
}

/** Your unread notifications that want you. Only Today reads these. */
export async function fetchMentions(): Promise<Mention[]> {
  const fixture = process.env.GH_REVIEW_NOTIFICATIONS_FIXTURE;
  const raw: any[] = fixture
    ? await Bun.file(fixture).json()
    : (await gh(['api', '--paginate', 'notifications?participating=true&per_page=50', '--jq', '.[] | tojson'])).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return raw.map(toMention).filter((m): m is Mention => !!m);
}

/** Marks one notification read, after you open it or set it aside on Today. It touches only your inbox. */
export async function markThreadRead(id: string): Promise<void> {
  if (!/^\d+$/.test(id)) throw new Error(`not a notification id: ${id}`);
  await gh(['api', '-X', 'PATCH', `notifications/threads/${id}`]);
}

const ISSUE_OF = (url: string) => {
  const m = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)$/);
  if (!m) throw new Error(`not a PR or issue URL: ${url}`);
  return { repo: m[1], number: m[2] };
};

/** A PR's labels right now, and the newest comment whose body contains any of `needles`. Read only. */
export async function fetchLabelsAndComment(url: string, needles: string[]): Promise<{ labels: string[]; comment: { body: string; at: string } | null }> {
  const { repo, number } = ISSUE_OF(url);
  const [labels, comments] = await Promise.all([
    gh(['api', `repos/${repo}/issues/${number}/labels`, '--jq', '.[].name']).then((o) => o.split('\n').filter(Boolean)),
    gh(['api', '--paginate', `repos/${repo}/issues/${number}/comments?per_page=100`, '--jq', '.[] | {body, at: .updated_at} | tojson']).then((o) => o.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { body: string; at: string })),
  ]);
  const hit = comments.filter((c) => needles.some((n) => c.body?.includes(n))).sort((a, b) => a.at.localeCompare(b.at)).at(-1) ?? null;
  return { labels, comment: hit };
}

/** Posts one comment on a PR's conversation. Only the board's Relay button calls this, with relay watch on, after a click. */
export async function postComment(url: string, body: string): Promise<{ url: string }> {
  const { repo, number } = ISSUE_OF(url);
  if (!body.trim()) throw new Error('no comment');
  const proc = Bun.spawn(['gh', 'api', '-X', 'POST', `repos/${repo}/issues/${number}/comments`, '--input', '-'], { stdin: new Blob([JSON.stringify({ body })]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(err.trim() || out.trim() || `gh exited ${code}`);
  return { url: JSON.parse(out).html_url };
}

/** Adds or removes one label on a PR or issue. Only a click on Today (Test on Depot) calls this. */
export async function setLabel(url: string, label: string, on: boolean): Promise<void> {
  const { repo, number } = ISSUE_OF(url);
  if (!label.trim()) throw new Error('no label');
  if (on) {
    const proc = Bun.spawn(['gh', 'api', '-X', 'POST', `repos/${repo}/issues/${number}/labels`, '--input', '-'], { stdin: new Blob([JSON.stringify({ labels: [label] })]), stdout: 'pipe', stderr: 'pipe' });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(err.trim() || `gh exited ${code}`);
    return;
  }
  // Removing a label that's already gone is fine: the box is off either way.
  await gh(['api', '-X', 'DELETE', `repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`]).catch((e) => {
    if (!/404|Label does not exist/.test(e.message)) throw e;
  });
}
