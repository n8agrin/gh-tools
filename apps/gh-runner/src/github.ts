// Every GitHub call goes through `gh`, as you. Nothing else in the runner talks to GitHub.
export interface Issue {
  url: string;
  repo: string;
  number: number;
  title: string;
  labels: string[];
  createdAt: string;
  /** The newest comment, which on a blocked issue may be your answer. */
  lastComment?: { author: string; body: string; at: string } | null;
}

export async function gh(args: string[], stdin?: string): Promise<string> {
  const proc = Bun.spawn(['gh', ...args], { stdout: 'pipe', stderr: 'pipe', stdin: stdin === undefined ? 'ignore' : new Blob([stdin]) });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(err.trim() || `gh ${args[0]} exited ${code}`);
  return out;
}

const SEARCH = `
query($q: String!) {
  search(type: ISSUE, query: $q, first: 50) {
    issueCount
    nodes { ... on Issue { url number title createdAt repository { nameWithOwner } labels(first: 20) { nodes { name } } comments(last: 1) { nodes { author { login } body createdAt } } } }
  }
}`;

/** Exported for tests: one search node as an Issue. */
export function toIssue(n: any): Issue {
  const c = n.comments?.nodes?.[0];
  return {
    url: n.url,
    repo: n.repository?.nameWithOwner ?? '',
    number: n.number,
    title: n.title ?? '',
    labels: (n.labels?.nodes ?? []).map((l: any) => l.name),
    createdAt: n.createdAt,
    lastComment: c ? { author: c.author?.login ?? 'ghost', body: c.body ?? '', at: c.createdAt } : null,
  };
}

/** The search for open issues assigned to you in these repos. Only your own issues are ever picked up: anyone with triage rights can label an issue, but only you put work on your machine. */
export const scope = (repos: string[]) => `is:issue is:open archived:false assignee:@me ${repos.map((r) => `repo:${r}`).join(' ')}`;

export interface Queue {
  /** Waiting for an agent, oldest first. */
  ready: Issue[];
  /** Labeled working: an agent holds them, or did before the runner stopped. */
  working: Issue[];
  /** Labeled blocked: waiting on your answer. */
  blocked: Issue[];
  /** How many hold a working or blocked label. */
  inFlight: number;
}

/** Your issues in each agent state. */
export async function fetchQueue(repos: string[], labels: { ready: string; working: string; blocked: string }): Promise<Queue> {
  const fixture = process.env.GH_RUNNER_FIXTURE;
  if (fixture) return { working: [], blocked: [], ...(await Bun.file(fixture).json()) };
  const q = async (extra: string) => JSON.parse(await gh(['api', 'graphql', '-f', `query=${SEARCH}`, '-f', `q=${scope(repos)} ${extra}`])).data.search;
  const [ready, working, blocked] = await Promise.all([q(`label:"${labels.ready}" sort:created-asc`), q(`label:"${labels.working}"`), q(`label:"${labels.blocked}"`)]);
  const list = (r: any): Issue[] => r.nodes.filter((n: any) => n?.number).map(toIssue);
  return { ready: list(ready), working: list(working), blocked: list(blocked), inFlight: working.issueCount + blocked.issueCount };
}

let me: Promise<string> | null = null;
/** Your GitHub login. Only your own comments ever reach an agent. A failed lookup isn't kept, so the next tick asks again. */
export const viewer = () =>
  (me ??= gh(['api', 'user', '--jq', '.login']).then(
    (o) => o.trim(),
    (e) => {
      me = null;
      throw e;
    },
  ));

/** Marks every comment the runner writes, so it can tell your replies from its own (both are you on GitHub). */
export const MARK = '<!-- gh-runner -->';

const made = new Set<string>();
/** Creates the labels in a repo the first time the runner touches it. */
async function ensureLabels(repo: string, labels: string[]) {
  if (made.has(repo)) return;
  for (const l of labels) await gh(['label', 'create', l, '--repo', repo, '--color', 'BFD4F2']).catch((e) => { if (!/already exists/i.test(e.message)) throw e; });
  made.add(repo);
}

/** `gh pr` for a PR URL, `gh issue` otherwise: a fix request's run lives on a PR, not an issue. */
const kindOfUrl = (url: string) => (/\/pull\/\d+$/.test(url) ? 'pr' : 'issue');

/** Swaps one agent label for another on an issue or PR. */
export async function moveLabel(issue: Pick<Issue, 'url' | 'repo'>, from: string | null, to: string | null, all: string[]) {
  await ensureLabels(issue.repo, all);
  const args = [kindOfUrl(issue.url), 'edit', issue.url];
  if (from) args.push('--remove-label', from);
  if (to) args.push('--add-label', to);
  await gh(args);
}

/** Comments on an issue, with the runner's mark at the end so the first line stays readable on Today. */
export async function comment(url: string, body: string) {
  await gh([kindOfUrl(url), 'comment', url, '--body-file', '-'], `${body.trim()}\n\n${MARK}\n`);
}

/** Opens a draft PR for a branch already pushed, and returns its URL. */
export async function openDraft(repo: string, branch: string, base: string, title: string, body: string): Promise<string> {
  const out = await gh(['pr', 'create', '--repo', repo, '--head', branch, '--base', base, '--draft', '--title', title, '--body-file', '-'], body);
  const url = out.trim().split('\n').pop() ?? '';
  if (!/^https:\/\/github\.com\/.+\/pull\/\d+$/.test(url)) throw new Error(`gh pr create said: ${out.trim().slice(0, 200)}`);
  return url;
}

/** A PR's state: OPEN, MERGED or CLOSED. */
export async function prState(url: string): Promise<string> {
  return (await gh(['pr', 'view', url, '--json', 'state', '--jq', '.state'])).trim();
}

/** Replaces a PR's description. */
export async function editBody(url: string, body: string) {
  await gh(['pr', 'edit', url, '--body-file', '-'], body);
}

/** One issue's place on a GitHub project: the item, and the project's Status field with its options. */
export interface ProjectItem {
  itemId: string;
  projectId: string;
  title: string;
  status: string | null;
  field: { id: string; options: { id: string; name: string }[] } | null;
}

const ITEMS = `
query($url: URI!) {
  resource(url: $url) {
    ... on Issue {
      projectItems(first: 20) {
        nodes {
          id
          project { id title field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } } }
          fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
        }
      }
    }
  }
}`;

/** Names match ignoring case, spaces, punctuation and emoji, so "In progress" finds "🏗 In Progress". */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Exported for tests: the Status changes that put each project the issue is on at `want`. A project with no
 * Status field, or no option by that name, is left alone, as is one already there. */
export function statusMoves(items: ProjectItem[], want: string) {
  return items.flatMap((i) => {
    const option = i.field?.options.find((o) => norm(o.name) === norm(want));
    if (!i.field || !option || (i.status && norm(i.status) === norm(want))) return [];
    return [{ projectId: i.projectId, itemId: i.itemId, fieldId: i.field.id, optionId: option.id, title: i.title, name: option.name }];
  });
}

/** Sets the issue's Status on every GitHub project it's on that has that option, and returns the projects it moved.
 * Writing needs the `project` scope (`gh auth refresh -s project`). */
export async function setStatus(url: string, want: string): Promise<string[]> {
  const data = JSON.parse(await gh(['api', 'graphql', '-f', `query=${ITEMS}`, '-f', `url=${url}`])).data;
  const items: ProjectItem[] = (data.resource?.projectItems?.nodes ?? []).filter((n: any) => n?.project).map((n: any) => ({
    itemId: n.id,
    projectId: n.project.id,
    title: n.project.title,
    status: n.fieldValueByName?.name ?? null,
    field: n.project.field?.id ? { id: n.project.field.id, options: n.project.field.options ?? [] } : null,
  }));
  const moves = statusMoves(items, want);
  for (const m of moves) {
    const mutation = `mutation { updateProjectV2ItemFieldValue(input: { projectId: ${JSON.stringify(m.projectId)}, itemId: ${JSON.stringify(m.itemId)}, fieldId: ${JSON.stringify(m.fieldId)}, value: { singleSelectOptionId: ${JSON.stringify(m.optionId)} } }) { projectV2Item { id } } }`;
    await gh(['api', 'graphql', '-f', `query=${mutation}`]);
  }
  return moves.map((m) => `${m.title}: ${m.name}`);
}

const prParts = (url: string) => {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  if (!m) throw new Error(`not a PR URL: ${url}`);
  return { repo: m[1], number: m[2] };
};

/** Posts one COMMENT review on a PR at `sha`, and returns the ids of its inline comments in the order given. */
export async function postReview(url: string, sha: string, body: string, comments: { path: string; line: number; side: string; body: string }[]): Promise<number[]> {
  const { repo, number } = prParts(url);
  const review = JSON.parse(await gh(['api', '-X', 'POST', `repos/${repo}/pulls/${number}/reviews`, '--input', '-'], JSON.stringify({ commit_id: sha, event: 'COMMENT', body, comments })));
  if (!comments.length) return [];
  const made: { id: number; path: string; line: number | null; original_line: number | null; body: string }[] = JSON.parse(await gh(['api', `repos/${repo}/pulls/${number}/reviews/${review.id}/comments?per_page=100`]));
  const left = [...made];
  return comments.map((c) => {
    const i = left.findIndex((m) => m.path === c.path && (m.line ?? m.original_line) === c.line && m.body === c.body);
    return i < 0 ? 0 : left.splice(i, 1)[0].id;
  });
}

/** Answers an inline review comment on its own thread. */
export async function replyTo(url: string, commentId: number, body: string) {
  const { repo, number } = prParts(url);
  await gh(['api', '-X', 'POST', `repos/${repo}/pulls/${number}/comments/${commentId}/replies`, '-f', `body=${body}`]);
}

/** Comments on a PR's conversation, with the runner's mark. */
export async function prComment(url: string, body: string) {
  await gh(['pr', 'comment', url, '--body-file', '-'], `${body.trim()}\n\n${MARK}\n`);
}

/** The inline comments of one review on a PR. */
export async function reviewComments(url: string, reviewId: number): Promise<{ id: number; path: string; line: number | null }[]> {
  const { repo, number } = prParts(url);
  const made: any[] = JSON.parse(await gh(['api', `repos/${repo}/pulls/${number}/reviews/${reviewId}/comments?per_page=100`]));
  return made.map((c) => ({ id: c.id, path: c.path, line: c.line ?? c.original_line ?? null }));
}

/** The check runs on a commit, newest first. */
export async function checkRuns(repo: string, sha: string): Promise<{ name: string; status: string; conclusion: string | null; url: string }[]> {
  const out = JSON.parse(await gh(['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`]));
  const runs = [...(out.check_runs ?? [])].sort((a: any, b: any) => b.id - a.id);
  return runs.map((c: any) => ({ name: c.name, status: c.status, conclusion: c.conclusion ?? null, url: c.details_url ?? c.html_url ?? '' }));
}

/** Takes a PR out of draft, which is what starts CI on repos that skip drafts. */
export async function markReady(url: string) {
  await gh(['pr', 'ready', url]).catch((e) => {
    if (!/already .*ready|not a draft/i.test(e.message)) throw e;
  });
}

/** One of your open PRs waiting on a fix request. */
export interface FixPR {
  url: string;
  repo: string;
  number: number;
  title: string;
  branch: string;
  draft: boolean;
  /** A PR from a fork: the runner can't push to its branch, so it never picks one up. */
  fork: boolean;
}

const FIX_SEARCH = `
query($q: String!) {
  search(type: ISSUE, query: $q, first: 20) {
    nodes { ... on PullRequest { url number title isDraft headRefName isCrossRepository repository { nameWithOwner } } }
  }
}`;

/** Your open PRs in these repos that carry the fix label, which gh-review adds with a fix request. */
export async function fetchFixQueue(repos: string[], label: string): Promise<FixPR[]> {
  if (process.env.GH_RUNNER_FIXTURE) return [];
  const q = `is:pr is:open archived:false author:@me ${repos.map((r) => `repo:${r}`).join(' ')} label:"${label}"`;
  const nodes = JSON.parse(await gh(['api', 'graphql', '-f', `query=${FIX_SEARCH}`, '-f', `q=${q}`])).data.search.nodes ?? [];
  return nodes.filter((n: any) => n?.number).map((n: any) => ({ url: n.url, repo: n.repository.nameWithOwner, number: n.number, title: n.title, branch: n.headRefName, draft: n.isDraft, fork: n.isCrossRepository }));
}

/** The newest conversation comments on an issue or PR, oldest first. */
export async function recentComments(repo: string, number: number): Promise<{ author: string; body: string; at: string }[]> {
  const list: any[] = JSON.parse(await gh(['api', `repos/${repo}/issues/${number}/comments?per_page=100&sort=created&direction=desc`]));
  return list.map((c) => ({ author: c.user?.login ?? 'ghost', body: c.body ?? '', at: c.created_at })).reverse();
}
