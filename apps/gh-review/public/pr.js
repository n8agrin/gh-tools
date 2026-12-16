// The page for one PR, laid out as PR Page v3: a checklist of what to read on the left, and on the right
// either the brief (risk, description, how it works, taste questions), one file with its notes and diff, or a finish screen.
import { openLink, routeGitHubLinks } from './open.js';
import { watchQueue } from './notify.js';
import { inline, markdown } from './md.js';
import { initChat } from './chat.js';
import { findStacks } from './stacks.js';
import { followUpDraft, threadDefers } from './followup.js';
import { toMarkdown } from './tomd.js';
import { createPlayer, RATES, segments } from './narrate.js';

const [, , owner, name, number] = location.pathname.split('/');
const url = `https://github.com/${owner}/${name}/pull/${number}`;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// Claude's prose fields use `code` spans, so render those; inline() escapes everything else.
const t = (s) => inline(String(s ?? ''));
const safe = (u) => (/^https:\/\//.test(u) ? esc(u) : '#');
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

const REVIEWED_KEY = `reviewed:${url}`;
const loadReviewed = () => {
  try {
    return new Set(JSON.parse(localStorage.getItem(REVIEWED_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
};

// Follow-up issues you filed from this PR's threads, by the thread's first comment id.
const FILED_KEY = `followups:${url}`;
function loadFiled() {
  try {
    return JSON.parse(localStorage.getItem(FILED_KEY) ?? '{}');
  } catch {
    return {};
  }
}

// Your line comments wait here, per PR, until you submit them as one review.
const COMMENTS_KEY = `comments:${url}`;
const SUMMARY_KEY = `summary:${url}`;
const loadComments = () => {
  try {
    return JSON.parse(localStorage.getItem(COMMENTS_KEY) ?? '[]');
  } catch {
    return [];
  }
};

const state = {
  pr: null, error: null, reviews: [], optional: [], extras: new Set(), shown: null, diffIds: {}, starting: false, queue: null,
  help: false, override: null, runOpen: false, cur: 'brief', reviewed: loadReviewed(), diff: null, diffError: null, showRoutine: false, descOpen: false, split: !!localStorage.getItem('diffSplit'), comments: loadComments(), draft: null, verdict: 'COMMENT', summary: localStorage.getItem(SUMMARY_KEY) ?? '', back: 'brief', submitError: null, submitting: false, gh: null, drawer: !!localStorage.getItem('runDrawer'), files: {}, mdRendered: localStorage.getItem('mdRendered') !== '', mineList: null, bh: {}, fu: null, filed: loadFiled(), ratings: {},
};

// The Narration check, read aloud. With follow along on, the whole-PR narration opens each file as it reaches it.
const player = createPlayer((why) => {
  if (!state.pr) return;
  const cur = player.current();
  if (why === 'segment' && player.follow && player.scope === 'all' && cur) {
    const to = cur.file && state.pr.files.some((f) => f.path === cur.file) ? cur.file : cur.id === 'overview' ? 'brief' : null;
    if (to && to !== state.cur) return open(to);
  }
  render();
});
addEventListener('pagehide', () => player.stop());

// Back goes to Today when that's where you came from. Otherwise your own PRs come back to My PRs instead
// of the review queue, or to the board when that's where you came from.
const BACK_NAMES = { '/': 'Today', '/board': 'Board', '/mine': 'My PRs' };
const home = () => {
  const back = sessionStorage.getItem('back');
  if (back === '/' || back === '/today') return '/';
  return state.pr?.mine ? (back === '/board' ? '/board' : '/mine') : '/queue';
};

$('#ref').textContent = `${name}#${number}`;
$('#github').href = url;
document.title = `${name}#${number}`;

function ago(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function ago2(iso) {
  const m = (Date.now() - Date.parse(iso)) / 60000;
  if (m < 60) return `${Math.max(1, Math.floor(m))}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  if (m < 20160) return `${Math.floor(m / 1440)}d`;
  return `${Math.floor(m / 10080)}w`;
}

// GitHub anchors each file in the diff by the sha256 of its path.
async function diffIds(files) {
  const out = {};
  for (const f of files) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(f.path));
    out[f.path] = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return out;
}

const base = (p) => p.slice(p.lastIndexOf('/') + 1);

// When two changed files share a name, each gets just enough of its folder to tell them apart.
let prefixCache = { files: null, map: new Map() };
function prefixOf(path) {
  const files = state.pr?.files;
  if (prefixCache.files !== files) {
    const paths = (files ?? []).map((f) => f.path);
    const map = new Map();
    for (const p of paths) {
      const parts = p.split('/');
      const twins = paths.filter((q) => q !== p && base(q) === base(p)).map((q) => q.split('/'));
      if (!twins.length) continue;
      // Grow the folder part from the file outward until no twin ends the same way.
      let k = 1;
      while (k < parts.length - 1 && twins.some((t) => t.slice(-k - 1).join('/') === parts.slice(-k - 1).join('/'))) k++;
      let pfx = parts.slice(-k - 1, -1).join('/') || '.';
      // Route folders like api.v1.ai.credit-controls.users differ only at the end, so keep just the dotted parts that differ.
      const dir = parts[parts.length - 2];
      if (k === 1 && dir?.includes('.')) {
        const others = twins.map((t) => t[t.length - 2] ?? '');
        const toks = dir.split('.');
        let n = 1;
        while (n < toks.length && others.some((o) => o.split('.').slice(-n).join('.') === toks.slice(-n).join('.'))) n++;
        if (n < toks.length) pfx = `…${toks.slice(-n).join('.')}`;
      }
      map.set(p, pfx + '/');
    }
    prefixCache = { files, map };
  }
  return prefixCache.map.get(path) ?? '';
}
const nameHtml = (path) => `${prefixOf(path) ? `<span class="pfx">${esc(prefixOf(path))}</span>` : ''}<span class="bn">${esc(base(path))}</span>`;
const shortName = (path) => prefixOf(path) + base(path);
const fileUrl = (file) => `${url}/files${state.diffIds[file] ? `#diff-${state.diffIds[file]}` : ''}`;

// "path:12" or "path:12-20" to a link at the PR head. Inside this PR it opens the file here instead.
function whereLink(where, sha) {
  const m = String(where).match(/^([^:\s]+)(?::(\d+)(?:-(\d+))?)?/);
  if (!m) return esc(where);
  const label = `${esc(base(m[1]))}${m[2] ? `:${m[2]}` : ''}`;
  const full = state.pr?.files.find((f) => f.path === m[1] || f.path.endsWith(`/${m[1]}`));
  if (full) return `<a class="ref-l" href="#" data-open="${esc(full.path)}" title="${esc(where)}">${label}</a>`;
  const lines = m[2] ? `#L${m[2]}${m[3] ? `-L${m[3]}` : ''}` : '';
  return `<a class="ref-l" href="https://github.com/${owner}/${name}/blob/${sha}/${esc(m[1])}${lines}" target="_blank" rel="noreferrer" title="${esc(where)}">${label}</a>`;
}

const parse = (step) => {
  try {
    return JSON.parse(step.output);
  } catch {
    return null;
  }
};

// The queue's last fetch knows what GitHub's single-PR view doesn't: CI, the request, your review, the stack.
const row = () => state.queue?.prs.find((p) => p.url === url) ?? state.mineList?.prs.find((p) => p.url === url);
const doneEntry = () => {
  const d = state.queue?.done.find((x) => x.pr.url === url);
  const live = row();
  return d && (!live || d.doneAt >= live.requestedAt) ? d : null;
};

// The bug pass as a few words in the meta line, or a box when the PR should go back to its author.
function gate() {
  const pr = state.pr;
  if (pr.reviewedLabel && pr.labels.includes(pr.reviewedLabel)) return { word: 'Author ran a bug pass', why: `The PR has the ${pr.reviewedLabel} label` };
  if (pr.copilotReviewed) return { word: 'Copilot reviewed', why: 'Copilot submitted a review on GitHub' };
  // Without a bug-pass label in your config there's no bug pass to expect, so say nothing.
  if (!pr.reviewedLabel) return { word: '' };
  // Sending back only makes sense on an open PR you haven't approved or finished with.
  const past = pr.mine || pr.state !== 'OPEN' || doneEntry() || row()?.myReview === 'APPROVED';
  return { word: 'No bug pass', sendBack: !past };
}

const REVIEW_WORD = { APPROVED: 'you approved', CHANGES_REQUESTED: 'you requested changes', COMMENTED: 'you commented' };
const DONE_WORD = { approved: 'You approved', 'changes requested': 'You requested changes', marked: 'You marked it done' };

const pagePath = (u) => {
  const m = u.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  return m ? `/pr/${m[1]}/${m[2]}/${m[3]}` : u;
};

// The stack as one pip per layer, bottom first: you're the big one, filled means merged or approved.
function stackPips() {
  if (!state.queue) return '';
  // PRs in Done still carry their stack, so a layer you already approved keeps its neighbors.
  const prs = [...state.queue.prs, ...state.queue.done.map((d) => d.pr).filter((p) => !state.queue.prs.some((q) => q.url === p.url))];
  const stacks = findStacks(prs);
  const s = stacks.get(url);
  if (!s) return '';
  const layers = s.entries
    ? [...s.entries].sort((a, b) => a.position - b.position).map((e) => ({ url: e.url, number: e.number, title: e.title, state: e.state, myReview: e.myReview }))
    : prs.filter((p) => stacks.get(p.url)?.id === s.id).sort((a, b) => stacks.get(a.url).index - stacks.get(b.url).index);
  const i = layers.findIndex((l) => l.url === url);
  const asking = new Set(state.queue.prs.map((p) => p.url));
  const pip = (l, k) => {
    const why = l.url === url ? 'this PR' : l.state === 'MERGED' ? 'merged' : l.state === 'CLOSED' ? 'closed' : l.myReview === 'APPROVED' ? 'you approved' : asking.has(l.url) ? 'asking you' : 'not asking you';
    const cls = { 'this PR': 'me', merged: 'merged', closed: 'merged', 'you approved': 'approved', 'asking you': 'asking' }[why] ?? '';
    return `<a class="pip ${cls}" href="${pagePath(l.url)}" title="${k + 1} of ${layers.length} · #${l.number} · ${esc(why)}"></a>`;
  };
  const link = (l, label) => (l ? `<a href="${pagePath(l.url)}" title="#${l.number} ${esc(l.title)}">${label}</a>` : '');
  return `<span class="stack">${link(layers[i - 1], '←')}<span class="pips">${layers.map(pip).join('')}</span>${link(layers[i + 1], '→')}<span>stack part ${s.index + 1} of ${s.size}</span></span>`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const num = (n) => n.toLocaleString();
const COLOR = { green: 'Green', yellow: 'Yellow', red: 'Red' };
const RANK = { green: 0, yellow: 1, red: 2 };
// The merge call at the top of the brief. Merge and merge with fixes are both safe to merge as they are.
const CALL = { merge: 'Merge', fixes: 'Merge with fixes', review: 'Merge with review', block: 'Do not merge' };
const CALL_TONE = { merge: 'green', fixes: 'green', review: 'yellow', block: 'red' };
const CALL_SUB = { merge: 'Good as it is', fixes: 'Safe to merge as it is, better with these changes', review: 'Needs a careful read before it merges', block: 'Something is broken' };
// The brief's lane: what this PR needs from you.
const LANE = { approve: 'Agent approves', answer: 'Answer questions', read: 'Read it', block: 'Do not merge' };
const LANE_TONE = { approve: 'green', answer: 'yellow', read: 'red', block: 'red' };
const LANE_SUB = { approve: 'Nothing here needs you. Approve when CI is green.', answer: 'Approve once you answer these.', read: 'A full read, for the reasons below.', block: 'Something is broken.' };
const CLAIM = { verified: ['Verified', 'ok'], deliberate: ['Deliberate', 'ok'], author_data: ["Author's data", 'info'], unverified: ['Unverified', 'warn'], not_done: ['Not done', 'warn'], contradicted: ['Contradicted', 'bad'] };
const GROUP = { core: 'Core · read this', pattern: 'Pattern', tests: 'Tests', other: 'Other' };
const doneOutput = (steps, k) => (steps[k]?.status === 'done' ? parse(steps[k]) : null);
// Questions for the author. Area standards can also note shortfalls in the existing code (kind "existing"); those are for you, not the author.
const allTaste = (taste) => (taste?.lenses ?? []).flatMap((l) => l.questions.map((q) => ({ ...q, lens: l.lens })));
const tasteQuestions = (taste) => allTaste(taste).filter((q) => q.kind !== 'existing');
const tasteExisting = (taste) => allTaste(taste).filter((q) => q.kind === 'existing');
const LENS = { duplicate: 'Duplicate', simpler: 'Simpler', consistency: 'Consistency', simple_first: 'Simple first', right_sized: 'Right-sized fix', area_standards: 'Area standards' };

// Prior art is what the reviewer clicks, so a taste note links a written rule first, then its first Base: link.
// Only code outside the PR counts: a Simpler question's own PR: link is already the question's line link.
const priorArt = (q) => q.evidence?.find((e) => /^rule:/i.test(e.label)) ?? q.evidence?.find((e) => /^base:/i.test(e.label)) ?? q.evidence?.find((e) => !/^pr:/i.test(e.label)) ?? null;
// A taste question can carry a sketch of the suggestion: the code now, the code after, and what it replaces.
const hasExample = (ex) => !!(ex && (ex.before?.trim() || ex.after?.trim()));
const codeHtml = (code, lang) => {
  if (lang && window.hljs?.getLanguage(lang)) {
    try {
      return window.hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    } catch {}
  }
  return esc(code);
};
function exampleHtml(ex, path) {
  if (!hasExample(ex)) return '';
  const lang = path ? langOf(path) : undefined;
  const side = (label, cls, code) => (code?.trim() ? `<div class="ex-side ${cls}"><span class="ex-l">${label}</span><pre><code>${codeHtml(code.replace(/\s+$/, ''), lang)}</code></pre></div>` : '');
  return `<div class="ex">${ex.replaces ? `<p class="ex-r">${t(ex.replaces)}</p>` : ''}${side('Now', 'now', ex.before)}${side('Suggested', 'after', ex.after)}</div>`;
}
// The same sketch as markdown, for a review comment.
function exampleMd(ex, path) {
  if (!hasExample(ex)) return '';
  const fence = (code) => `\`\`\`${(path && langOf(path)) || ''}\n${code.replace(/\s+$/, '')}\n\`\`\``;
  const parts = [ex.replaces?.trim()];
  if (ex.before?.trim() && ex.after?.trim()) parts.push(`Now:\n\n${fence(ex.before)}`, `Suggested:\n\n${fence(ex.after)}`);
  else parts.push(fence(ex.after?.trim() ? ex.after : ex.before));
  return parts.filter(Boolean).join('\n\n');
}

const artLink = (art) => {
  if (!art) return '';
  const rule = /^rule:/i.test(art.label);
  return `<a class="ref-l" href="${safe(art.url)}" target="_blank" rel="noreferrer">${rule ? 'rule' : 'prior art'}: ${esc(art.label.replace(/^(base|rule):\s*/i, ''))}</a>`;
};

// Short paths like "mutate.server.ts" in the brief's fixes, as the changed file they name.
const fullPath = (p) => state.pr?.files.find((f) => f.path === p || f.path.endsWith(`/${p}`))?.path ?? p;
const briefFixes = (steps) =>
  (doneOutput(steps, 'brief')?.fixes ?? []).flatMap((f) => {
    const m = String(f.where).match(/^([^:\s]+)(?::(\d+)(?:-(\d+))?)?/);
    return m ? [{ file: fullPath(m[1]), lines: m[2] ? `${m[2]}${m[3] ? `-${m[3]}` : ''}` : '', kind: 'fix', note: f.fix }] : [];
  });

// relay's reviewer, when it ran, is the bug hunt; the brief's fixes, the guide's notes and taste sit beside it.
const relayOf = (steps) => doneOutput(steps, 'relay');
const SEVS = ['important', 'nit', 'pre-existing'];
const isSev = (x) => SEVS.includes(x.kind);
function allNotes(steps) {
  const rv = relayOf(steps);
  const hunt = rv
    ? (rv.findings ?? []).map((f) => ({ id: f.id, file: fullPath(f.file), lines: f.lines, kind: f.sev, note: f.title, scenario: f.body, instances: f.instances ?? [], category: f.sev }))
    : (doneOutput(steps, 'check')?.findings ?? []).map((f) => ({ ...f, kind: 'finding' }));
  return [
    ...hunt,
    ...briefFixes(steps),
    ...(doneOutput(steps, 'guide')?.notes ?? []),
    ...tasteQuestions(doneOutput(steps, 'taste')).map((q) => ({ file: q.file, lines: q.lines, kind: 'taste', note: q.question, why: q.why, art: priorArt(q), example: q.example, lens: q.lens })),
  ];
}
// Everything the agents wrote is marked AI, and says what kind of note it is.
const NOTE_WORD = { important: 'AI · Important:', nit: 'AI · Nit:', 'pre-existing': 'AI · Pre-existing:', finding: 'AI · Bug:', check: 'AI · Verify:', 'test-gap': 'AI · Untested:', taste: 'AI · Taste:', fix: 'AI · Fix:' };
const isCheck = (n) => n.kind === 'check' || n.kind === 'finding' || n.kind === 'important';

// The files to read and the routine ones, decided once so the sidebar, the numbers and the map agree.
// A file on a red path or with a Check finding always gets read, even when the guide called it routine.
function fileItems(steps) {
  const g = doneOutput(steps, 'guide');
  const b = doneOutput(steps, 'brief');
  const floor = new Set((b?.floor ?? doneOutput(steps, 'signal')?.floor ?? []).map((f) => f.file));
  // Files the brief found applying one mechanical edit, with no outliers, read as routine.
  const pattern = new Set((b?.groups ?? []).filter((x) => x.kind === 'pattern').flatMap((x) => x.files.filter((f) => !x.outliers.includes(f))));
  const sizes = Object.fromEntries((state.pr?.files ?? []).map((f) => [f.path, f]));
  // After new commits the guide can name files the PR no longer has, like a renamed migration folder, and those can't open.
  const guided = state.pr ? g.files.filter((f) => sizes[f.file]) : g.files;
  const seen = new Set(guided.map((f) => f.file));
  // Files the guide left out still show, so nothing changed goes unlisted. Files new since the run aren't routine, the guide just never saw them.
  const stale = !!state.pr && shownRun()?.headSha !== state.pr.headSha;
  const all = [...guided, ...(state.pr?.files ?? []).filter((f) => !seen.has(f.path)).map((f) => ({ file: f.path, color: 'yellow', note: '', routine: !stale }))];
  const found = {};
  for (const x of doneOutput(steps, 'check')?.findings ?? []) if ((RANK[x.color] ?? 0) > (RANK[found[x.file]] ?? -1)) found[x.file] = x.color;
  // relay's Important findings put their file in Read in full; any other finding at least in Skim.
  for (const x of relayOf(steps)?.findings ?? []) {
    const color = x.sev === 'important' ? 'red' : 'yellow';
    const file = fullPath(x.file);
    if ((RANK[color] ?? 0) > (RANK[found[file]] ?? -1)) found[file] = color;
  }
  const items = all.map((f) => {
    const color = floor.has(f.file) ? 'red' : (RANK[found[f.file]] ?? -1) > (RANK[f.color] ?? 1) ? found[f.file] : f.color;
    return { ...f, color, add: sizes[f.file]?.additions ?? 0, del: sizes[f.file]?.deletions ?? 0, routine: (f.routine || pattern.has(f.file)) && !floor.has(f.file) && !found[f.file] };
  });
  return { items, main: items.filter((f) => !f.routine).sort((a, b) => (RANK[b.color] ?? 1) - (RANK[a.color] ?? 1)), routine: items.filter((f) => f.routine) };
}

const lines = (fs) => fs.reduce((a, f) => a + f.add + f.del, 0);
const mins = (f) => (f.color === 'red' ? Math.max(2, Math.round((f.add + f.del) / 40)) : 1);
const LEVEL = { red: 'read in full', yellow: 'skim', green: 'skim' };

const shownRunAfter = (reviews) => reviews.find((x) => x.status !== 'running' && x.error !== STOPPED);

// The run you picked, else the newest finished one. A rerun keeps the last results up until it's done.
const liveRun = () => state.reviews.find((x) => x.status === 'running');
// A run you stopped as a whole has nothing new to show, so the one before it stays up.
const STOPPED = 'Stopped by you';
// A stopped step's output may go on to say where it had got to.
const wasStopped = (s) => s.status === 'skipped' && String(s.output ?? '').startsWith(STOPPED);
const shownRun = () =>
  state.reviews.find((x) => x.id === state.shown) ?? state.reviews.find((x) => x.status !== 'running' && x.error !== STOPPED) ?? state.reviews.find((x) => x.status !== 'running') ?? state.reviews[0];

// ——— Run progress ———

const secs = (iso) => Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
const dur = (s) => (s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`);
// A step we have no history for gets a minute, which is about what the AI checks take.
const typical = (key) => state.typical?.[key] ?? 60;

// Seconds left on one step, and how far along its bar is. Past its usual time it holds at 95%.
function stepLeft(s) {
  if (s.status === 'running') {
    const t = typical(s.key);
    const el = secs(s.startedAt);
    return { left: Math.max(0, t - el), frac: Math.min(0.95, el / Math.max(1, t)), over: el > t * 1.2 };
  }
  if (s.status === 'queued') return { left: typical(s.key), frac: 0 };
  return { left: 0, frac: 1 };
}

// The worktree comes first, then the checks run side by side, so what's left is the worktree plus the slowest check.
function runLeft(run) {
  const older = run.steps.filter((s) => s.headSha && s.headSha !== run.headSha);
  if (older.length) notes.push(`${esc(older.map(stepLabel).join(', '))} ${older.length === 1 ? 'is' : 'are'} from an earlier commit (${esc(older[0].headSha.slice(0, 7))}); this run redid only the rest after new commits. ⇧R redoes everything.`);
  const wt = run.steps.find((s) => s.key === 'worktree');
  const rest = run.steps.filter((s) => s.key !== 'worktree' && s.key !== 'gate' && s.key !== 'signal');
  const pre = wt && wt.status !== 'done' ? stepLeft(wt).left : 0;
  return pre + Math.max(0, ...rest.map((s) => stepLeft(s).left));
}

const STEP_ICON = { done: '✓', failed: '✕', skipped: '–', running: '', queued: '' };

// ——— The run: a button in the bottom bar, and a drawer on the right with the details ———

// Dollars as the drawer shows them; what a step spent is known only for Claude steps and relay.
const usd = (n) => `$${n.toFixed(2)}`;
const spentOn = (s) => (typeof s.costUsd === 'number' ? ` · ${usd(s.costUsd)}` : '');
const runCost = (run) => {
  const known = run.steps.filter((s) => typeof s.costUsd === 'number');
  return known.length ? usd(known.reduce((a, s) => a + s.costUsd, 0)) : '';
};

// How one step reads in the drawer: its time taken and cost, or its clock and what's left while it runs.
function stepTime(s) {
  const p = stepLeft(s);
  if (s.status === 'running') return `${dur(secs(s.startedAt))}${p.over ? ' · longer than usual' : p.left > 1 ? ` · ~${dur(p.left)} left` : ''}`;
  if (s.status === 'queued') return `usually ${dur(typical(s.key))}`;
  if (s.status === 'done') return (s.startedAt && s.endedAt ? took(s.startedAt, s.endedAt) : 'done') + spentOn(s) + (s.headSha ? ` · read ${s.headSha.slice(0, 7)}` : '');
  if (s.status === 'skipped') return wasStopped(s) ? 'stopped' : 'skipped';
  return s.status + spentOn(s);
}

const runDone = (run) => run.steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
const runLeftLabel = (run) => {
  const left = runLeft(run);
  return left > 1 ? `about ${dur(left)} left` : run.steps.some((s) => s.status === 'running' && stepLeft(s).over) ? 'taking longer than usual' : 'finishing up';
};

// The bottom bar's summary of the run on screen, or the one going now.
function runButtonHtml() {
  const live = liveRun();
  const r = shownRun();
  const stale = r && state.pr && r.headSha !== state.pr.headSha;
  let dot, title, sub;
  if (live) (dot = 'amber'), (title = `Run ${live.id} running`), (sub = `${runDone(live)} of ${live.steps.length} · ${runLeftLabel(live)}`);
  else if (state.starting) (dot = 'amber'), (title = 'Starting a run'), (sub = '');
  else if (r) (dot = r.status === 'failed' ? 'red' : 'green'), (title = `Run ${r.id} ${r.status === 'failed' ? (r.error === STOPPED ? 'stopped' : 'had a failed step') : 'done'}`), (sub = `${when(r.startedAt)}${r.endedAt ? ` · ${took(r.startedAt, r.endedAt)}` : ''}`);
  else (dot = 'faint'), (title = 'No review yet'), (sub = '⇧R to run one');
  return `${live || state.starting ? '<span class="spin"></span>' : `<i class="rdot ${dot}"></i>`}<b>${esc(title)}</b>${sub ? `<span class="rsub">${esc(sub)}</span>` : ''}${stale && !live ? '<span class="rstale" title="New commits since the run on screen">new commits</span>' : ''}`;
}

// Where each step's output shows on the page, and the name the page gives it.
const STEP_SECTION = { brief: 'lane', check: 'feedback', taste: 'taste', explain: 'explain', guide: 'risk', narrate: 'listen', description: 'description', help: 'help', merge: 'merge' };
const STEP_NAME = { check: 'Bug hunt', guide: 'Reading plan' };
const STEP_ORDER = ['worktree', 'brief', 'check', 'taste', 'guide', 'explain', 'files', 'narrate'];
const stepLabel = (s) => (s.label === 'Check' || s.label === 'Reading guide' ? STEP_NAME[s.key] ?? s.label : s.label);
function drawerSteps(run, live) {
  const at = (k) => (STEP_ORDER.includes(k) ? STEP_ORDER.indexOf(k) : STEP_ORDER.length);
  return run.steps.filter((s) => s.key !== 'gate' && !(s.key === 'worktree' && s.status === 'done' && !live)).sort((a, b) => at(a.key) - at(b.key));
}

// The run part of the drawer: which run, what's left, and a row per step with a box to tick it for Run selected.
function drawerRun() {
  const live = liveRun();
  const r = shownRun();
  const run = live ?? r;
  if (!run) return `<div class="rd-title"><b>No review yet</b></div><p class="rd-note">Run review reads the PR in a throwaway worktree with <span class="mono">claude -p</span>. Tick optional steps below to include them.</p>`;
  const cost = runCost(run);
  const left = live ? runLeftLabel(live) : run.endedAt ? `done in ${took(run.startedAt, run.endedAt)}${cost ? ` · ${cost}` : ''}` : '';
  const notes = [];
  if (live && r && live.id !== r.id) notes.push(`Showing run ${r.id} until this one is done, so you can keep reading.`);
  if (live && !r) notes.push('Sections fill in as their steps finish. You can open files and read the diff meanwhile.');
  if (r && state.pr && r.headSha !== state.pr.headSha) notes.push(`The PR has new commits since run ${r.id} (${esc(r.headSha.slice(0, 7))} → ${esc(state.pr.headSha.slice(0, 7))}).`);
  const older = run.steps.filter((s) => s.headSha && s.headSha !== run.headSha);
  if (older.length) notes.push(`${esc(older.map(stepLabel).join(', '))} ${older.length === 1 ? 'is' : 'are'} from an earlier commit (${esc(older[0].headSha.slice(0, 7))}); this run redid only the rest after new commits. ⇧R redoes everything.`);
  const wt = run.steps.find((s) => s.key === 'worktree');
  if (wt?.status === 'failed') notes.push(`<span class="bad">${esc(wt.output)}</span>`);
  if (!live && doneOutput(Object.fromEntries(run.steps.map((s) => [s.key, s])), 'taste')?.verify_error) notes.push("Taste questions weren't checked against the cited code.");
  const pickable = new Set((state.checks ?? []).filter((c) => !c.unavailable).map((c) => c.key));
  // The steps in the order the page shows them. The gate only reads a label, so it isn't a step you wait on,
  // and the worktree only matters while it's being made or when it failed.
  const rows = drawerSteps(run, live)
    .map((s) => {
      const p = stepLeft(s);
      const box = pickable.has(s.key) ? `<input type="checkbox" data-extra="${esc(s.key)}" ${state.extras.has(s.key) ? 'checked' : ''} title="Tick to rerun just this step">` : '<span></span>';
      const x = live && (s.status === 'running' || s.status === 'queued') && s.key !== 'worktree' && s.key !== 'gate' ? `<button class="sx" type="button" data-stop="${esc(s.key)}" title="Stop just this step">×</button>` : '';
      const sec = STEP_SECTION[s.key];
      const name = sec && s.status === 'done' ? `<button class="rl link" type="button" data-sec-go="${esc(sec)}" title="Go to this section">${esc(stepLabel(s))}</button>` : `<span class="rl">${esc(stepLabel(s))}</span>`;
      const why = (s.status === 'failed' || s.status === 'running' || (s.status === 'skipped' && s.output !== STOPPED)) && s.output ? `<span class="rwhy">${esc(String(s.output).slice(0, 240))}</span>` : '';
      return `<div class="rstep ${s.status}" data-key="${esc(s.key)}">${box}${name}<span class="rt">${esc(stepTime(s))}</span>${x}<span class="rb"><i style="width:${Math.round(p.frac * 100)}%"></i></span>${why}</div>`;
    })
    .join('');
  return `<div class="rd-title"><b>${live ? `Run ${live.id} running` : `Run ${run.id}`}</b><span id="rd-left" class="${live ? 'warn' : ''}">${esc(left)}</span></div>${notes.length ? `<p class="rd-note">${notes.join(' ')}</p>` : ''}<div class="rd-steps">${rows}</div>`;
}

function drawerHtml() {
  const live = liveRun();
  const r = shownRun();
  const run = live ?? r;
  const busy = !!live || state.starting;
  const inRun = new Set((run?.steps ?? []).map((s) => s.key));
  const at = (k) => (STEP_ORDER.includes(k) ? STEP_ORDER.indexOf(k) : STEP_ORDER.length);
  const others = (state.checks ?? state.optional.map((o) => ({ ...o, optional: true }))).filter((c) => !inRun.has(c.key)).sort((a, b) => Number(!!a.optional) - Number(!!b.optional) || at(a.key) - at(b.key));
  const extras = others
    .map((c) => `<label class="rx ${c.unavailable ? 'faint' : ''}" title="${esc(c.unavailable ?? c.hint ?? '')}"><input type="checkbox" data-extra="${esc(c.key)}" ${state.extras.has(c.key) ? 'checked' : ''} ${c.unavailable ? 'disabled' : ''}><span>${esc(stepLabel(c))}</span><i>${c.optional ? 'optional' : 'not in this run'}</i></label>`)
    .join('');
  const n = state.extras.size;
  const sameHead = r && state.pr && r.headSha === state.pr.headSha;
  const sel = r ? `<button class="btn" id="run-sel" type="button" ${busy || !n || !sameHead ? 'disabled' : ''} title="${sameHead ? 'Runs only the ticked steps and keeps the rest of this run' : 'The PR has new commits since this run, so run everything'}">${n ? `Run ${n} selected` : 'Run selected'}</button>` : '';
  const main = live ? `<button class="btn stop" type="button" id="stop-run" title="Stop every step and clean up">Cancel run</button>` : `<button class="btn primary" type="button" id="run" ${state.starting ? 'disabled' : ''}>${state.starting ? 'Starting…' : r ? 'Run everything' : 'Run review'}<kbd>⇧R</kbd></button>`;
  const pick = state.reviews.length > 1 ? `<select id="pick">${state.reviews.map((x) => `<option value="${x.id}" ${x.id === r?.id ? 'selected' : ''}>Run ${x.id} · ${when(x.startedAt)} · ${x.error === STOPPED ? 'stopped' : x.status}</option>`).join('')}</select>` : '';
  const hints = state.optional.filter((o) => o.hint && state.extras.has(o.key)).map((o) => `<p class="rd-foot">${esc(o.label)}: ${esc(o.hint)}</p>`).join('');
  return `<div class="rd-head"><span>Review run</span><button type="button" id="rd-close" title="Close (⇧D)">✕</button></div>
    <div class="rd-body"><div id="rd-live">${drawerRun()}</div>
    ${extras ? `<div class="rd-opt"><span class="kicker">${others.every((c) => c.optional) ? 'Optional' : 'More steps'}</span>${extras}</div>` : ''}
    <div class="rd-btns">${sel}${main}${pick}</div>
    <p class="rd-foot">Tick steps to redo just those. Runs locally in a throwaway worktree. Nothing is posted to GitHub.</p>${hints}</div>`;
}

function drawRun() {
  $('#runbtn').innerHTML = runButtonHtml();
  $('#runbtn').classList.toggle('on', !!state.drawer);
  const d = $('#rundrawer');
  d.hidden = !state.drawer;
  // An open run picker would close if redrawn under you, so leave the drawer alone while it has focus.
  if (state.drawer && !(d.contains(document.activeElement) && document.activeElement.tagName === 'SELECT')) {
    const top = d.scrollTop;
    d.innerHTML = drawerHtml();
    d.scrollTop = top;
  }
}

function toggleDrawer(open = !state.drawer) {
  state.drawer = open;
  localStorage.setItem('runDrawer', open ? '1' : '');
  drawRun();
}

// A section whose step is still going shows a placeholder with its own clock instead of a blank.
function pendingBody(step) {
  if (!step || (step.status !== 'running' && step.status !== 'queued')) return '';
  const p = stepLeft(step);
  const what = step.status === 'queued' ? `Waiting to start · usually ${dur(typical(step.key))}` : `Running ${dur(secs(step.startedAt))}${p.left > 1 ? ` · about ${dur(p.left)} left` : ''}`;
  return `<div class="pending" data-step="${esc(step.key)}"><span class="pw">${what}</span><span class="sk" style="width:92%"></span><span class="sk" style="width:78%"></span><span class="sk" style="width:85%"></span></div>`;
}

// Everything the page draws comes from one model, so the sidebar, the keys and the views agree on the order.
function model() {
  const r = shownRun();
  const steps = Object.fromEntries((r?.steps ?? []).map((s) => [s.key, s]));
  const lists = doneOutput(steps, 'guide')?.files ? fileItems(steps) : null;
  const notes = allNotes(steps);
  let groups;
  if (lists) {
    const full = lists.main.filter((f) => f.color === 'red');
    const skim = lists.main.filter((f) => f.color !== 'red');
    groups = [{ key: 'full', label: 'Read in full', files: full }, { key: 'skim', label: 'Skim', files: skim }];
    if (state.showRoutine || lists.routine.some((f) => f.file === state.cur)) groups.push({ key: 'routine', label: 'Routine', files: lists.routine });
  } else {
    groups = [{ key: 'all', label: 'Files', files: (state.pr?.files ?? []).map((f) => ({ file: f.path, color: null, note: '', add: f.additions, del: f.deletions })) }];
  }
  groups = groups.filter((g) => g.files.length);
  const files = groups.flatMap((g) => g.files);
  const order = ['brief', ...files.map((f) => f.file)];
  return { r, steps, lists, notes, groups, files, order };
}

function nextOpen(order, from) {
  const i = Math.max(0, order.indexOf(from));
  return [...order.slice(i + 1), ...order.slice(0, i)].find((x) => !state.reviewed.has(x)) ?? 'done';
}

// ——— Sidebar ———

function sidebar(m) {
  const g = gate();
  const R = state.reviewed;
  const reading = m.groups.filter((x) => x.key !== 'routine').flatMap((x) => x.files);
  const done = reading.filter((f) => R.has(f.file)).length;
  // The reading plan's minutes, less the share of lines you've read, so this and the plan agree.
  const planned = doneOutput(m.steps, 'guide')?.minutes;
  const unread = reading.filter((f) => !R.has(f.file));
  const all = lines(reading);
  const files = planned && all ? Math.round((planned * lines(unread)) / all) : unread.reduce((a, f) => a + mins(f), 0);
  const left = files + (R.has('brief') ? 0 : 2);
  const sig = signalOf(m.steps);
  let html = '';
  if (g.sendBack) html += `<div class="sendback"><span class="k1">Send back</span><b>Author should run a bug pass</b><span>No bug-pass label and no Copilot review.</span></div>`;
  html += `<section class="prog"><div class="top"><span><span class="big">${done}</span><span class="of">of ${reading.length} reviewed</span></span><span class="left">${left ? `~${left} min left` : 'nothing left'}</span></div>`;
  html += `<span class="pbar">${reading.map((f) => `<i class="${R.has(f.file) ? 'on' : ''}"></i>`).join('')}</span>`;
  const lane = doneOutput(m.steps, 'brief');
  const a = designA();
  if (lane && LANE[lane.lane] && !a) html += `<span class="risk c-${LANE_TONE[lane.lane]}"><i class="dot"></i><b>${esc(LANE[lane.lane])}</b><span class="rs" title="${esc(lane.intent)}">${lane.lane === 'answer' ? esc(plural(lane.decisions.length, 'question')) : esc(lane.kind || lane.intent)}</span></span>`;
  const mc = doneOutput(m.steps, 'merge');
  if (mc && CALL[mc.call]) html += `<span class="risk c-${CALL_TONE[mc.call]}"><i class="dot"></i><b>${esc(CALL[mc.call])}</b><span class="rs" title="${esc(mc.reason)}">${esc(mc.reason)}</span></span>`;
  if (sig) html += `<span class="risk c-${esc(sig.color)}"><i class="dot"></i><b>${esc(sig.title)}</b><span class="rs" title="${esc(sig.reason)}">${esc(sig.reason)}</span></span>`;
  html += `</section><nav>`;
  const item = (id, label, meta, hot = false, tag = '') =>
    `<div class="it ${R.has(id) ? 'done' : ''} ${state.cur === id ? 'cur' : ''} ${speakingOn(id) ? 'speaking' : ''}" data-go="${esc(id)}" title="${esc(id === 'brief' ? label : id)}"><span class="box" data-tick="${esc(id)}" title="Mark reviewed (space)">${R.has(id) ? '✓' : ''}</span><span class="lbl">${id === 'brief' ? esc(label) : nameHtml(id)}</span>${tag}<span class="im ${hot ? 'hot' : ''}">${esc(meta)}</span></div>`;
  const d = doneOutput(m.steps, 'description');
  const nGaps = d ? d.gaps.length + (d.ui_change && !d.has_screenshots ? 1 : 0) : 0;
  const gaps = d?.verdict === 'no description' ? 'no description' : nGaps ? plural(nGaps, 'gap') : '';
  html += `<div class="grp"><span class="glabel"><span>Read first</span><span>${R.has('brief') ? 'read' : ''}</span></span>${item('brief', a ? 'Brief' : 'Brief: the call, claims and shape', lane?.decisions?.length ? plural(lane.decisions.length, 'question') : gaps, !!(lane?.decisions?.length || gaps))}</div>`;
  for (const grp of m.groups) {
    const count = `${grp.files.filter((f) => R.has(f.file)).length}/${grp.files.length}`;
    html += `<div class="grp g-${esc(grp.key)}"><span class="glabel"><span>${esc(grp.label)}</span><span>${count}</span></span>`;
    for (const f of grp.files) {
      const ns = m.notes.filter((n) => n.file === f.file);
      const checks = ns.filter(isCheck).length;
      const untested = ns.filter((n) => n.kind === 'test-gap').length;
      const taste = ns.filter((n) => n.kind === 'taste').length;
      const imp = ns.filter((n) => n.kind === 'important').length;
      const nits = ns.filter((n) => n.kind === 'nit').length;
      const mine = state.comments.filter((c) => c.path === f.file).length;
      const talk = threadCount(f.file);
      if (a && m.lists) {
        // Design A tags each file with the most serious thing on it, in its kind's color.
        const kind = ['important', 'nit', 'fix', 'check', 'test-gap', 'taste', 'pre-existing'].find((k) => ns.some((n) => n.kind === k));
        const dec = (lane?.decisions ?? []).findIndex((d) => fullPath(String(d.where ?? '').split(':')[0]) === f.file);
        const tag = kind && kind !== 'pre-existing' ? `<span class="itag b-${kind}">${esc(FA_WORD[kind][0])}</span>` : dec >= 0 ? `<span class="itag b-fix">Decision ${dec + 1}</span>` : '';
        html += item(f.file, base(f.file), [talk && `${talk} 💬`, mine && `${mine} yours`, !tag && `${mins(f)}m`].filter(Boolean).join(' · '), false, tag);
        continue;
      }
      const meta = !m.lists ? `+${f.add} −${f.del}` : imp ? `${imp} Important` : nits ? plural(nits, 'Nit') : checks ? `${checks} check` : untested ? `${untested} untested` : taste ? `${taste} taste` : `${mins(f)}m`;
      html += item(f.file, base(f.file), [meta, talk && `${talk} 💬`, mine && `${mine} yours`].filter(Boolean).join(' · '), checks > 0);
    }
    html += `</div>`;
  }
  if (m.lists?.routine.length && !m.groups.some((x) => x.key === 'routine')) {
    const rt = m.lists.routine;
    html += `<button class="hidden-note" id="show-routine" type="button" title="Show them in the list">${plural(rt.length, 'routine file')} hidden · +${num(rt.reduce((a, f) => a + f.add, 0))} −${num(rt.reduce((a, f) => a + f.del, 0))}</button>`;
  }
  const n = state.comments.length;
  // Each pending comment as one line you can click to jump to it.
  const list = [...state.comments]
    .sort((a, b) => m.order.indexOf(a.path) - m.order.indexOf(b.path) || a.line - b.line)
    .map((c) => `<button class="cj" type="button" data-jump="${c.id}" title="${esc(c.text)}"><span class="cf">${esc(shortName(c.path))}:${c.line}</span><span class="cx">${esc(firstLine(c.text))}</span></button>`)
    .join('');
  html += `</nav><div class="subbox">${list ? `<div class="clist">${list}</div>` : ''}<span class="sbt"><span>${n ? plural(n, 'pending comment') : 'No pending comments'}</span>${n ? '<span class="faint">not posted yet</span>' : ''}</span>${state.cur === 'submit' ? `<button class="btn primary" type="button" id="side-submit" ${state.submitting ? 'disabled' : ''}>${state.submitting ? 'Posting…' : esc(submitLabel())}<kbd>⌘⏎</kbd></button>` : `<button class="btn ${n ? 'primary' : ''}" type="button" id="open-submit">Submit review<kbd>⇧S</kbd></button>`}</div>`;
  return html;
}

// ——— Brief ———

// Your color wins over the run's.
function signalOf(steps) {
  const sig = doneOutput(steps, 'signal');
  const o = state.override;
  // The run's reason often starts with its own color word, which the page already shows.
  const reason = (sig?.reason ?? '').replace(/^(red|yellow|green):\s*/i, '');
  if (o) return { color: o, title: `${COLOR[o]}, your call`, reason };
  if (!sig) return null;
  return { color: sig.color, title: COLOR[sig.color], reason, raisedBy: sig.raisedBy, floor: sig.floor };
}

function headMeta() {
  const pr = state.pr;
  const bits = [`<span class="who"><span class="av" style="background-image:url(https://github.com/${encodeURIComponent(pr.author)}.png?size=48)"></span>@${esc(pr.author)}</span>`];
  const d = doneEntry();
  const p = row();
  if (pr.state && pr.state !== 'OPEN') bits.push(`<b>${pr.state.toLowerCase()}</b>`);
  if (d) bits.push(`✓ ${esc(DONE_WORD[d.reason] ?? d.reason)} ${ago2(d.doneAt)} ago`);
  if (pr.mine) {
    bits.push('<span class="direct">your PR</span>');
    if (p?.waitingOn) bits.push(p.waitingOn.length ? `waiting on ${esc(p.waitingOn.join(', '))}` : 'no reviewer asked');
    if (p?.reviewDecision === 'APPROVED') bits.push('approved');
    if (p?.reviewDecision === 'CHANGES_REQUESTED') bits.push('changes requested');
  } else if (p && !d) {
    bits.push(`${p.requestedVia === 'direct' ? '<span class="direct">asked you</span>' : `via ${esc(p.requestedVia.join(', ') || 'a team')}`} ${ago2(p.requestedAt)} ago`);
    if (REVIEW_WORD[p.myReview]) bits.push(REVIEW_WORD[p.myReview]);
    if (p.reviewDecision === 'CHANGES_REQUESTED') bits.push('changes requested');
  }
  bits.push(`<span class="num"><span class="add">+${num(pr.additions)}</span> <span class="del">−${num(pr.deletions)}</span></span> in ${plural(pr.files.length, 'file')}`);
  bits.push(`into <code>${esc(pr.baseRef)}</code>`);
  if (pr.isDraft) bits.push('<span class="draft-pill">Draft</span>');
  if (p?.ci === 'failure') bits.push('<span class="bad">CI failing</span>');
  if (p?.ci === 'pending') bits.push('CI running');
  const g = gate();
  if (g.word) bits.push(`<span title="${esc(g.why ?? '')}">${esc(g.word)}</span>`);
  const stack = stackPips();
  if (stack) bits.push(stack);
  return `<div class="meta">${bits.map((b) => `<span>${b}</span>`).join('')}</div>`;
}

const tools = `<span class="tools"><button class="ask-md" type="button" title="Ask Claude about this section">Ask</button><button class="copy-md" type="button" title="Copy this section as markdown for a GitHub comment">Copy</button></span>`;
// The steps each section comes from, so its Rerun button redoes just those.
const SEC_STEPS = { lane: ['brief', 'check'], claims: ['brief'], shape: ['brief'], merge: ['merge', 'check'], risk: ['guide', 'signal'], help: ['help'], description: ['description'], explain: ['explain'], taste: ['taste'], feedback: ['check', 'taste'] };
const rerunBtn = (id) => {
  // Only steps your config still has; a retired one (signal, merge) would be dropped by the server anyway.
  const has = (k) => !state.checks || state.checks.some((c) => c.key === k);
  const keys = (SEC_STEPS[id] ?? (shownRun()?.steps.some((x) => x.key === id) ? [id] : null))?.filter(has);
  if (!keys?.length) return '';
  return shownRun() && !liveRun() ? `<button class="ask-md rerun-sec" type="button" data-only="${esc(keys.join(','))}" title="Rerun just this section, keeping the rest of the run">Rerun</button>` : '';
};
const bsec = (id, title, body, extra = '', cls = '') => `<section class="bsec ${cls}" id="c-${id}" data-sec="${id}"><div class="shead"><h2>${esc(title)}</h2>${extra}${tools.replace('<span class="tools">', `<span class="tools">${rerunBtn(id)}`)}</div><div class="sec-body">${body}</div></section>`;

// The numbers row: how long, then what's waiting. Each number is the thing you act on.
function stats(m) {
  const g = doneOutput(m.steps, 'guide');
  const d = doneOutput(m.steps, 'description');
  const spots = m.notes.filter(isCheck).length;
  const untested = m.notes.filter((n) => n.kind === 'test-gap').length;
  const taste = m.notes.filter((n) => n.kind === 'taste').length;
  const cell = (big, label, cls = '', href = '') => `<${href ? `a href="${href}"` : 'div'} class="stat ${cls}"><span class="big">${big}</span><span class="label">${label}</span></${href ? 'a' : 'div'}>`;
  const cells = [cell(`~${g.minutes === 90 ? '90+' : g.minutes} min`, `to read ${m.lists.main.length} of ${m.lists.items.length} files`)];
  cells.push(cell(spots, `spot${spots === 1 ? '' : 's'} to check`, spots ? 'bad' : 'zero'));
  cells.push(cell(untested, `untested behavior${untested === 1 ? '' : 's'}`, untested ? 'warn' : 'zero'));
  if (taste) cells.push(cell(taste, `taste question${taste === 1 ? '' : 's'}`, '', '#c-taste'));
  if (d) {
    const shots = d.ui_change && !d.has_screenshots;
    if (d.verdict === 'matches' && !shots) cells.push(cell('✓', 'description matches', 'zero'));
    else cells.push(cell(d.verdict === 'no description' ? '—' : d.gaps.length, `${d.verdict === 'no description' ? 'no description' : `description gap${d.gaps.length === 1 ? '' : 's'}`}${shots ? ', no screenshots' : ''}`, 'warn', '#c-description'));
  }
  return `<div class="stats">${cells.join('')}</div>`;
}

const SEG = { red: 'read in full', yellow: 'skim', green: 'nothing flagged' };

// One bar for the whole diff: a segment per file to read, sized by changed lines, then the routine rest.
function fileMap(main, routine) {
  const caption = `${num(lines(main))} of ${num(lines(main) + lines(routine))} changed lines need eyes`;
  const segs = main.map((f) => `<span class="seg ${esc(f.color)}" data-file="${esc(f.file)}" data-cap="${esc(`${shortName(f.file)} · +${f.add} −${f.del} · ${SEG[f.color] ?? ''}`)}" style="flex:${Math.max(1, f.add + f.del)}"></span>`);
  if (routine.length) segs.push(`<span class="seg routine" data-cap="${esc(`${plural(routine.length, 'routine file')} · +${num(routine.reduce((a, f) => a + f.add, 0))} −${num(routine.reduce((a, f) => a + f.del, 0))}`)}" style="flex:${Math.max(1, lines(routine))}"></span>`);
  const used = new Set([...main.map((f) => f.color), ...(routine.length ? ['routine'] : [])]);
  const legend = ['red', 'yellow', 'green', 'routine'].filter((c) => used.has(c)).map((c) => `<span><i class="sw ${c}"></i>${SEG[c] ?? 'routine'}</span>`).join('');
  return `<div class="map"><div class="mapbar">${segs.join('')}</div><div class="map-foot"><span class="cap" data-default="${esc(caption)}">${esc(caption)}</span><span class="legend">${legend}</span></div></div>`;
}

const took = (from, to) => {
  const s = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
};

function statusWord(s) {
  if (s.status === 'running') return `running ${ago(s.startedAt)}`;
  if (s.status === 'done' && s.startedAt && s.endedAt) return `done in ${took(s.startedAt, s.endedAt)}`;
  return s.status;
}

const when = (iso) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function stepBody(step) {
  if (step.status === 'queued' || step.status === 'running') return pendingBody(step);
  if (step.status === 'skipped') return `<p class="faint">Skipped. ${esc(step.output)}</p>`;
  if (step.status === 'failed') return `<pre class="err">${esc(step.output)}</pre>`;
  return `<div class="md">${markdown(step.output)}</div>`;
}

// Steps the brief and the files already show. Anything else, like the optional checks, gets its own section.
const SHOWN = ['relay', 'gate', 'worktree', 'brief', 'merge', 'help', 'explain', 'guide', 'description', 'signal', 'check', 'taste', 'risk', 'files', 'narrate'];

// The first sentence of each step leads in bold, so the list reads as a summary at a glance.
function howStep(s, sha) {
  const m = String(s.text).match(/^(.+?[.!?])\s+(.+)$/s);
  return `<p>${m ? `<b>${t(m[1])}</b> ${t(m[2])}` : t(s.text)} ${whereLink(s.where, sha)}</p>`;
}

// ——— Narration ———

const narration = (m) => doneOutput(m.steps, 'narrate');
// The parts each player plays: the whole PR, or one file.
const narrList = (scope) => {
  const all = segments(narration(model()));
  return scope === 'all' ? all : all.filter((s) => s.file === scope);
};
const speakingOn = (id) => {
  const cur = player.playing && player.current();
  return !!cur && (cur.file === id || (cur.id === 'overview' && id === 'brief'));
};
// A file page drives the whole-PR narration while it's on that file, and its own one otherwise.
const scopeFor = (view) => (['brief', 'done', 'submit'].includes(view) ? 'all' : player.scope === 'all' && player.current()?.file === view ? 'all' : view);
const IMPORTANCE = { high: 'read closely', medium: 'skim', low: 'pass-through' };
const minutesOf = (list) => Math.max(1, Math.round(list.reduce((a, s) => a + s.text.split(/\s+/).length, 0) / (150 * player.rate)));

function playerControls(scope) {
  const mine = player.scope === scope;
  const label = mine && player.playing ? 'Pause' : mine ? 'Resume' : 'Play';
  let html = `<button class="btn primary narr-play" type="button" data-scope="${esc(scope)}">${label}<kbd>p</kbd></button>`;
  if (mine && scope === 'all') html += `<button class="btn narr-skip" type="button" data-d="-1">Back</button><button class="btn narr-skip" type="button" data-d="1">Next</button>`;
  if (mine) html += `<button class="btn narr-stop" type="button">Stop</button>`;
  html += `<select class="narr-rate" title="Speed">${RATES.map((r) => `<option value="${r}" ${r === player.rate ? 'selected' : ''}>${r}×</option>`).join('')}</select>`;
  return `<span class="narr-ctl">${html}</span>`;
}

function listenSection(m) {
  const step = m.steps.narrate;
  const n = narration(m);
  const configured = state.checks?.some((c) => c.key === 'narrate');
  if (!step && !configured) return '';
  const sub = `<span class="sub">The change and each important file, read aloud</span>`;
  if (!n) {
    const body = step
      ? stepBody(step)
      : `<p class="riskwhy">No narration yet. <button class="link" type="button" id="narr-write">Write one</button> to hear what the code does and each important file, with its risks. It runs Claude on the diff${shownRun() ? ' and keeps the rest of the run' : ' as part of a review run'}.</p>`;
    return bsec('narrate', 'Listen', body, sub);
  }
  if (!player.supported) return bsec('narrate', 'Listen', `<p class="faint">This browser can't speak. Try Chrome or Safari.</p>`, sub);
  const list = segments(n);
  const at = player.scope === 'all' ? player.seg : -1;
  const en = player.voices.filter((v) => /^en/i.test(v.lang));
  const chosen = player.voiceName && en.some((v) => v.name === player.voiceName) ? player.voiceName : '';
  const voices = en.length
    ? `<select class="narr-voice" title="Voice"><option value="">Best voice here</option>${en.map((v) => `<option value="${esc(v.name)}" ${v.name === chosen ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select>`
    : '';
  const follow = `<label class="narr-follow"><input type="checkbox" class="narr-follow-box" ${player.follow ? 'checked' : ''}> Follow along</label>`;
  const name = (s) => (s.id === 'overview' ? 'Overview' : s.id === 'routine' ? 'Routine files' : nameHtml(s.file));
  const items = list
    .map((s, i) => `<li class="${i === at ? 'on' : ''}"><button class="narr-at" type="button" data-at="${i}"><span class="nn">${name(s)}</span>${s.importance ? `<span class="ni">${esc(IMPORTANCE[s.importance] ?? s.importance)}</span>` : ''}</button>${i === at ? `<p>${esc(s.text)}</p>` : ''}</li>`)
    .join('');
  const body = `<div class="narr"><div class="narr-bar">${playerControls('all')}${voices}${follow}<span class="faint">about ${minutesOf(list)} min</span></div><ol class="narr-list">${items}</ol></div>`;
  return bsec('narrate', 'Listen', body, sub);
}

function filePlayer(m, path) {
  const seg = segments(narration(m)).find((s) => s.file === path);
  if (!seg || !player.supported) return '';
  const scope = scopeFor(path);
  const note = scope === 'all' ? `<span class="faint">Playing as part of the whole PR</span>` : `<span class="faint">${esc(IMPORTANCE[seg.importance] ?? '')} · about ${minutesOf([seg])} min</span>`;
  return `<div class="narr narr-file"><div class="narr-bar">${playerControls(scope)}${note}</div></div>`;
}

function togglePlayer(scope = scopeFor(state.cur)) {
  if (player.scope === scope) return player.toggle();
  const list = narrList(scope);
  if (!list.length) return status(state.cur === 'brief' ? 'No narration yet. Write one from the Listen section.' : 'The narration skips this file');
  player.play(scope, list);
}

function writeNarration() {
  if (liveRun()) return status('A run is going. Write the narration once it finishes.');
  if (shownRun()) return runReview(['narrate']);
  state.extras.add('narrate');
  runReview();
}

// Merge, merge with fixes, merge with review or do not merge, front and center.
function mergeSection(steps, r) {
  const mc = doneOutput(steps, 'merge');
  if (!mc) return steps.merge && steps.merge.status !== 'skipped' ? bsec('merge', 'Merge call', stepBody(steps.merge), '', 'first') : '';
  const call = CALL[mc.call] ? mc.call : 'review';
  const where = (w) => (w ? whereLink(w, r.headSha) : '');
  let body = `<div class="mcall c-${CALL_TONE[call]}"><span class="mword"><i></i>${esc(CALL[call])}</span><span class="msub">${esc(CALL_SUB[call])}</span></div>`;
  const bits = [mc.reason && t(mc.reason[0].toUpperCase() + mc.reason.slice(1)), mc.domain && `Touches ${t(mc.domain)}.`, mc.flag && `Behind <code>${esc(mc.flag)}</code>.`].filter(Boolean);
  if (bits.length) body += `<p class="mreason">${bits.join(' ')}</p>`;
  if (mc.why) body += `<p class="mwhy">${t(mc.why)}</p>`;
  if (mc.fixes?.length) body += `<ul class="mfixes">${mc.fixes.map((f) => `<li>${t(f.fix)} ${where(f.where)}</li>`).join('')}</ul>`;
  if (mc.raisedBy) body += `<p class="riskwhy">Raised from ${esc((CALL[mc.raisedFrom] ?? mc.raisedFrom).toLowerCase())}: ${esc(mc.raisedBy)}.</p>`;
  return bsec('merge', 'Merge call', `<div class="merge">${body}</div>`, '', 'first');
}

// The lane, the intent and the decisions that need you, front and center.
// The brief's risk tier and what it asks of the one reviewer (low, medium, high).
const TIER = {
  low: ['Low', 'green', 'Approve', 'A customer wouldn\'t notice if it\'s wrong'],
  medium: ['Medium', 'yellow', 'Skim and approve', 'One reviewer, a quick read'],
  high: ['High', 'red', 'Review thoroughly', 'One reviewer reads it all'],
};
// Under the tier: what could happen if it's wrong, then the line in the diff that sets it. Older briefs have only the second.
const tierSub = (b) => [b.impact && `<b>If it's wrong:</b> ${t(b.impact)}`, b.tier_why && (b.impact ? `<span class="faint tierwhy">${t(b.tier_why)}</span>` : t(b.tier_why))].filter(Boolean).join(' ');
// Whether merging can be fully taken back, from the brief: the label and what it means.
const DOOR = {
  one_way: ['One-way door', "A revert or flag flip won't put everything back"],
  two_way: ['Two-way door', 'A revert or flag flip undoes it'],
};
// What the diff touches, from the changed paths (src/signal.ts touches): a bar by lines, the top area as the headline, sensitive files named.
const AREA = { supporting: 'Supporting', app: 'App code', sensitive: 'Sensitive' };
function touchRow(tc, kicker = 'vk') {
  const a = tc?.areas;
  if (!a) return '';
  const keys = ['supporting', 'app', 'sensitive'];
  const top = ['sensitive', 'app', 'supporting'].find((k) => a[k]?.files) ?? 'supporting';
  const n = (x) => `${x} file${x === 1 ? '' : 's'}`;
  const bar = keys.filter((k) => a[k]?.files).map((k) => `<i class="a-${k}" style="flex-grow:${Math.max(a[k].lines, 1)}"></i>`).join('');
  const legend = keys.map((k) => `<span class="a-${k}"><i></i><em>${AREA[k]} · ${n(a[k]?.files ?? 0)}${a[k]?.files ? `, ${(a[k].lines ?? 0).toLocaleString()} lines` : ''}</em></span>`).join('');
  const short = (f) => f.split('/').slice(-2).join('/');
  const sens = (tc.sensitive ?? []).map((s) => `<div><b>${esc(s.why)}</b><code title="${esc(s.files.join('\n'))}">${esc(s.files.slice(0, 2).map(short).join(', '))}${s.files.length > 2 ? ` +${s.files.length - 2} more` : ''}</code></div>`).join('');
  return `<div class="vtouch"><div><span class="${kicker}">What it touches</span><span class="vtw a-${top}">${AREA[top]} · ${n(a[top].files)}</span></div><div><div class="vtbar">${bar}</div><div class="vtlegend">${legend}</div>${sens ? `<div class="vtsens">${sens}</div>` : ''}</div></div>`;
}
// A section you open when you want it: claims, conversation and description.
const foldSection = (id, title, sub, body, open) => `<details class="bsec bfold" id="c-${id}" data-sec="${id}"${open ? ' open' : ''}><summary class="shead"><h2>${esc(title)}</h2>${sub ? `<span class="sub">${sub}</span>` : ''}</summary><div class="sec-body">${body}</div></details>`;

function laneSection(steps, r, a = false) {
  const b = doneOutput(steps, 'brief');
  if (!b) return steps.brief && steps.brief.status !== 'skipped' ? bsec('lane', 'Brief', stepBody(steps.brief), '', 'first') : '';
  const lane = LANE[b.lane] ? b.lane : 'answer';
  const where = (w) => (w ? whereLink(w, r.headSha) : '');
  if (a) return laneA(b, lane, where);
  const call = `<div class="mcall c-${LANE_TONE[lane]}"><span class="mword"><i></i>${esc(LANE[lane])}</span><span class="msub">${esc(LANE_SUB[lane])}</span></div>`;
  // With a risk tier the call reads as three answers: how risky, how closely to review, what you do.
  const tier = TIER[b.tier];
  let body = !tier
    ? call + touchRow(b.touches, 'kicker')
    : `<div class="verdict"><div class="vcell"><span class="kicker">Risk</span><span class="vword c-${tier[1]}"><i></i>${esc(tier[0])}</span>${tierSub(b) ? `<span class="msub">${tierSub(b)}</span>` : ''}</div><div class="vcell"><span class="kicker">Review</span><span class="vword">${esc(tier[2])}</span><span class="msub">${esc(tier[3])}</span></div><div class="vcell"><span class="kicker">Your call</span><span class="vword c-${LANE_TONE[lane]}"><i></i>${esc(LANE[lane])}</span><span class="msub">${esc(LANE_SUB[lane])}</span></div>${touchRow(b.touches, 'kicker')}</div>`;
  const lead = [b.kind && `<b>${t(b.kind[0].toUpperCase() + b.kind.slice(1))}.</b>`, b.intent && t(b.intent)].filter(Boolean).join(' ');
  if (lead) body += `<p class="mreason">${lead}</p>`;
  if (b.behavior_change && !/^none/i.test(b.behavior_change)) body += `<p class="mwhy"><b>Behavior change:</b> ${t(b.behavior_change)}</p>`;
  const mine = state.pr.mine;
  body += (b.decisions ?? [])
    .map(
      (d, i) => `<div class="decision"><span class="kicker">Your decision${b.decisions.length > 1 ? ` ${i + 1} of ${b.decisions.length}` : ''}</span><p class="dq">${t(d.question)}</p><p class="ds">${t(d.stake)}${d.why_you ? ` <span class="faint">${t(d.why_you)}</span>` : ''}</p>${d.where ? `<p class="dw">Look at ${where(d.where)}</p>` : ''}<span class="dacts"><button class="btn" type="button" data-decide="ask" data-i="${i}">Ask the author</button>${d.where ? `<button class="btn quiet" type="button" data-decide="read" data-i="${i}">Read the code first</button>` : ''}</span></div>`,
    )
    .join('');
  // One approve for the whole brief: answering yes to every decision is what approving means here.
  const n = b.decisions?.length ?? 0;
  if ((lane === 'approve' || lane === 'answer') && !mine) body += `<span class="dacts"><button class="btn primary" type="button" data-decide="approve">${n ? `Accept ${n === 1 ? 'it' : n === 2 ? 'both' : `all ${n}`} and approve` : 'Approve'}</button></span>`;
  // With relay, the fixes are Fix notes in Findings, next to the rest.
  if (b.fixes?.length && !relayOf(steps)) body += `<span class="kicker">Worth fixing before merge</span><ul class="mfixes">${b.fixes.map((f) => `<li>${t(f.fix)} ${where(f.where)}</li>`).join('')}</ul>`;
  const why = [];
  for (const x of b.raises ?? []) why.push(`<p><span class="tag up">Raised</span> ${t(x.why)} ${where(x.where)}${x.quote ? `<code class="quote">${esc(x.quote)}</code>` : ''}</p>`);
  for (const x of b.lowers ?? []) why.push(`<p><span class="tag down">Lowered</span> ${t(x.why)} ${where(x.where)}</p>`);
  if (b.movedFrom) why.push(`<p class="riskwhy">The AI said ${esc(LANE[b.movedFrom]?.toLowerCase() ?? b.movedFrom)}; moved because ${esc((b.movedBy ?? []).join(', and '))}.</p>`);
  if (why.length) body += `<details class="lanewhy"><summary>Why this lane</summary>${why.join('')}</details>`;
  return bsec('lane', 'Brief', `<div class="merge">${body}</div>`, '', 'first');
}

// Design A's brief: the verdict strip, what the PR does, then the decisions as numbered cards.
function laneA(b, lane, where) {
  const tier = TIER[b.tier];
  const cell = (label, word, tone, sub, cls = '') => `<div class="vcell ${cls}"><span class="vk">${label}</span><span class="vword${tone ? ` c-${tone}` : ''}">${esc(word)}</span>${sub ? `<span class="msub">${sub}</span>` : ''}</div>`;
  const cells = [tier && cell('Risk', tier[0], tier[1], tierSub(b)), tier && cell('Review', tier[2], '', esc(tier[3])), cell('Your call', LANE[lane], LANE_TONE[lane], esc(LANE_SUB[lane]), 'call')].filter(Boolean);
  // The door runs the strip's full width under the three cells, so its reason has room.
  const door = DOOR[b.door];
  const band = door ? `<div class="vdoor d-${b.door}"><span class="door d-${b.door}" title="${esc(door[1])}">${esc(door[0])}</span><span class="msub">${b.door_why ? t(b.door_why) : esc(door[1])}</span></div>` : '';
  let body = `<div class="verdict a t-${LANE_TONE[lane]}" style="--cells:${cells.length}">${cells.join('')}${touchRow(b.touches)}${band}</div>`;
  const lead = [b.kind && `<b>${t(b.kind[0].toUpperCase() + b.kind.slice(1))}.</b>`, b.intent && t(b.intent)].filter(Boolean).join(' ');
  const change = b.behavior_change && !/^none/i.test(b.behavior_change) ? `<p><b>Behavior change:</b> ${t(b.behavior_change)}</p>` : '';
  if (lead || change) body += `<div class="alead">${lead ? `<p>${lead}</p>` : ''}${change}</div>`;
  const ds = b.decisions ?? [];
  if (ds.length) {
    const card = (d, i) => `<div class="adec"><span class="dn">${i + 1}</span><div class="dbody"><p class="dq">${t(d.question)}</p><p class="ds">${t(d.stake)}${d.why_you ? ` ${t(d.why_you)}` : ''}${d.where ? ` ${where(d.where)}` : ''}</p></div><span class="dbtns"><button class="btn" type="button" data-decide="ask" data-i="${i}">Ask the author</button>${d.where ? `<button class="btn" type="button" data-decide="read" data-i="${i}">Read the code</button>` : ''}</span></div>`;
    body += `<div class="adecide"><div class="ahead"><h2>Only you can decide</h2><span class="sub">the code can't settle ${ds.length === 1 ? 'this' : 'these'}</span></div>${ds.map(card).join('')}</div>`;
  }
  const n = ds.length;
  if ((lane === 'approve' || lane === 'answer') && !state.pr.mine) body += `<span class="dacts"><button class="btn" type="button" data-decide="approve">${n ? `Fine as is: accept ${n === 1 ? 'it' : n === 2 ? 'both' : `all ${n}`} and approve` : 'Approve'}</button></span>`;
  const why = [];
  for (const x of b.raises ?? []) why.push(`<p><span class="tag up">Raised</span> ${t(x.why)} ${where(x.where)}${x.quote ? `<code class="quote">${esc(x.quote)}</code>` : ''}</p>`);
  for (const x of b.lowers ?? []) why.push(`<p><span class="tag down">Lowered</span> ${t(x.why)} ${where(x.where)}</p>`);
  if (b.movedFrom) why.push(`<p class="riskwhy">The AI said ${esc(LANE[b.movedFrom]?.toLowerCase() ?? b.movedFrom)}; moved because ${esc((b.movedBy ?? []).join(', and '))}.</p>`);
  if (why.length) body += `<details class="lanewhy"><summary>Why this lane</summary>${why.join('')}</details>`;
  return bsec('lane', 'Brief', `<div class="merge">${body}</div>`, '', 'first alane');
}

// Every claim from the issue and the description, with what settles it.
function claimsSection(b, r, fold = false) {
  if (!b?.claims?.length) return '';
  const rows = b.claims
    .map((c) => {
      const [word, tone] = CLAIM[c.status] ?? CLAIM.unverified;
      return `<tr><td>${t(c.claim)}${c.source ? ` <span class="faint">${esc(c.source)}</span>` : ''}</td><td><span class="cst ${tone}">${esc(word)}</span></td><td>${c.proof ? '<span class="tag proof">Proof test</span> ' : ''}${t(c.evidence)} ${c.where ? whereLink(c.where, r.headSha) : ''}</td></tr>`;
    })
    .join('');
  const open = b.claims.filter((c) => ['unverified', 'not_done', 'contradicted'].includes(c.status)).length;
  const bad = b.claims.some((c) => ['not_done', 'contradicted'].includes(c.status));
  const count = (sts) => b.claims.filter((c) => sts.includes(c.status)).length;
  const tally = [[['verified', 'deliberate'], 'verified', 'c-green'], [['author_data'], "rest on the author's data", ''], [['unverified', 'not_done'], 'open', 'c-yellow'], [['contradicted'], 'contradicted', 'c-red']]
    .map(([sts, word, cls]) => [count(sts), word, cls])
    .filter(([n]) => n)
    .map(([n, word, cls]) => `<span class="${cls}">${n} ${word}</span>`)
    .join('');
  if (fold) return foldSection('claims', 'What the agent checked', tally, `<div class="claims"><table><thead><tr><th>Claim</th><th>Status</th><th>Evidence</th></tr></thead><tbody>${rows}</tbody></table></div>`, bad);
  return bsec('claims', 'What the agent checked', `<div class="claims"><table><thead><tr><th>Claim</th><th>Status</th><th>Evidence</th></tr></thead><tbody>${rows}</tbody></table></div>`, `<span class="sub">${open ? `${plural(open, 'claim')} still open` : 'Every claim settled'}</span>`);
}

// The diff as a few items: the core change, each repeated edit, the tests.
function shapeSection(b) {
  if (!b?.groups?.length) return '';
  const sizes = Object.fromEntries((state.pr?.files ?? []).map((f) => [f.path, f]));
  const cards = b.groups
    .map((g) => {
      const add = g.files.reduce((a, f) => a + (sizes[f]?.additions ?? 0), 0);
      const del = g.files.reduce((a, f) => a + (sizes[f]?.deletions ?? 0), 0);
      const label = g.kind === 'pattern' ? (g.outliers.length ? `Pattern · ${plural(g.outliers.length, 'outlier')}` : `Pattern · ${g.files.length} of ${g.files.length} match`) : GROUP[g.kind];
      const first = g.outliers[0] ?? g.files[0];
      return `<button type="button" class="shape ${g.kind}" data-go="${esc(first)}"><span class="kicker">${esc(label)}</span><b>${t(g.title)}</b><span class="faint">${plural(g.files.length, 'file')}, +${num(add)} −${num(del)}${g.note ? ` · ${esc(g.note)}` : ''}</span>${g.outliers.length ? `<span class="c-yellow">Differs: ${g.outliers.map((f) => esc(shortName(f))).join(', ')}</span>` : ''}</button>`;
    })
    .join('');
  return bsec('shape', 'Shape of the change', `<div class="shapes">${cards}</div>`, `<span class="sub">${plural(state.pr.files.length, 'file')} as ${plural(b.groups.length, 'item')}</span>`);
}

// The bug hunt's call on merging, what it found, and what it left out and why.
const HUNT = { safe: ['Safe to merge', 'green'], careful: ['Merge with care', 'yellow'], dangerous: ['Dangerous to merge', 'red'] };
const huntOf = (steps) => {
  const h = doneOutput(steps, 'check');
  return h?.verdict && HUNT[h.verdict] ? h : null;
};
// Every note the agents wrote, in one list you pick from: bugs first, then fixes, spots to verify and taste.
// Add to review puts it straight into your pending review on its line; you can edit it there before you submit.
const FB_ORDER = { important: 0, nit: 1, 'pre-existing': 2, finding: 3, fix: 4, check: 5, 'test-gap': 6, taste: 7 };
function feedbackItems(m) {
  return m.notes
    .filter((x) => x.kind in FB_ORDER && x.file)
    .sort((a, b) => FB_ORDER[a.kind] - FB_ORDER[b.kind] || (a.kind === 'finding' ? (RANK[b.color] ?? 0) - (RANK[a.color] ?? 0) : 0));
}
const inReview = (x) => state.comments.find((c) => c.path === x.file && c.from === noteKey(x));
// A note on a file the diff doesn't touch can't sit on a line, so it goes in the review's summary instead.
const inSummary = (x) => !!x.note && state.summary.includes(x.note);
const inEither = (x) => inReview(x) || inSummary(x) || posted(x);
// A note already in a review you submitted: your GitHub comment, on its file or in a review's summary, that carries its text.
// Matching the text, not a local record, catches reviews sent from another browser too. An edit before submitting breaks the match.
function posted(x) {
  const g = state.gh;
  if (!g || !x.note) return null;
  const mine = (c) => !me() || c.user === me();
  return g.lines.find((c) => mine(c) && c.path === x.file && c.body.includes(x.note)) ?? g.reviews.find((r) => mine(r) && r.body.includes(x.note)) ?? null;
}
const postedBtn = (c) => `<a class="link nadd" href="${esc(c.url)}" title="Already in a review you submitted. Opens it on GitHub">Posted ✓</a>`;

// The changed line nearest the note's own, since a review comment has to sit on a line in the diff.
function diffLine(path, want) {
  const ls = (state.diff?.[path]?.hunks ?? []).flatMap((h) => h.lines).filter((l) => l[0] !== '-' && l[2]);
  if (!ls.length) return null;
  return ls.reduce((best, l) => (Math.abs(l[2] - want) < Math.abs(best[2] - want) ? l : best), ls[0]);
}

function addNote(x) {
  const want = Number(String(x.lines ?? '').split('-')[0]) || 1;
  const l = diffLine(x.file, want);
  if (!l && !state.diff) return status('The diff is still loading');
  if (!l) {
    if (!inSummary(x)) setSummary([state.summary.trim(), `${noteText(x, x.file)}\n\n${whereMd(x)}`].filter(Boolean).join('\n\n'));
    if (rateSource(x) && !state.ratings[noteKey(x)]) rate(x, 'useful');
    status(`${shortName(x.file)} isn't in the diff, so this went in your review's summary`);
    return render();
  }
  state.comments.push({ id: Date.now(), path: x.file, side: 'RIGHT', line: l[2], code: l[3], text: noteText(x, x.file), sha: state.pr.headSha, from: noteKey(x) });
  saveComments();
  if (rateSource(x) && !state.ratings[noteKey(x)]) rate(x, 'useful');
  status(`Added to your pending review on ${shortName(x.file)}:${l[2]}${l[2] !== want ? `, the nearest changed line to ${want}` : ''} · ${plural(state.comments.length, 'pending comment')}`);
  render();
}

// Each kind of note gets its own group, in FB_ORDER, with a line on where it came from.
const FB_GROUP = {
  important: ['Important', 'should be fixed before merge'],
  nit: ['Nits', 'minor, worth fixing'],
  'pre-existing': ['Pre-existing', 'bugs that were here before this PR'],
  finding: ['Bugs', 'from the bug hunt, checked by the skeptic'],
  fix: ['Fixes', 'worth making before merge, from the brief'],
  check: ['Verify', 'spots the reading guide wants a person to check'],
  'test-gap': ['Untested', 'behavior no test covers'],
  taste: ['Taste', 'duplicate code and simpler ways to write it'],
};
const FB_CHIP = { important: 'Important', nit: 'Nit', 'pre-existing': 'Pre-existing', finding: 'Bug', fix: 'Fix', check: 'Verify', 'test-gap': 'Untested', taste: 'Taste' };
const lineOf = (x) => Number(String(x.lines ?? '').split('-')[0]) || 1;
// Names a note is about: camelCase or snake_case identifiers and `code` spans, which tell one issue from another.
const namesIn = (x) => new Set([...(x.note ?? '').matchAll(/`([^`]+)`|\b([a-z]+[A-Z]\w*|[a-z]+_[a-z_]+)\b/g)].map((g) => g[1] ?? g[2]));
// Notes about the same issue as a bug: they name the same identifier, or sit within 15 lines of it in the same file.
function sameIssue(items) {
  const of = new Map();
  for (const bug of items.filter((x) => x.kind === 'finding')) {
    const names = namesIn(bug);
    const near = items.filter((x) => x !== bug && x.kind !== 'finding' && !of.has(x) && ((x.file === bug.file && Math.abs(lineOf(x) - lineOf(bug)) <= 15) || [...namesIn(x)].some((n) => names.has(n))));
    if (!near.length) continue;
    const group = { bug, notes: [bug, ...near], name: [...names][0] ?? shortName(bug.file) };
    for (const x of group.notes) of.set(x, group);
  }
  return of;
}
const fbHide = () => !!localStorage.getItem('fbHide');

// Design A's findings: one list of cards, each with its kind as a filled badge and Add to review on the right.
const FA_SRC = { finding: 'checked by the skeptic', important: 'survived the refuter', nit: 'survived the refuter', 'pre-existing': 'was here before this PR', fix: 'from the brief', check: 'the refuter kept it', 'test-gap': 'no test covers it', taste: 'a question for the author' };
const FA_WORD = { finding: ['Bug', 'Bugs'], important: ['Important', 'Important'], nit: ['Nit', 'Nits'], 'pre-existing': ['Pre-existing', 'Pre-existing'], fix: ['Fix', 'Fixes'], check: ['Verify', 'Verify'], 'test-gap': ['Untested', 'Untested'], taste: ['Taste', 'Taste'] };
// Design A is the page for every config with the brief; only an old config without it keeps the old page.
const designA = () => !!state.checks?.some((c) => c.key === 'brief');
// A brief fix on the same spot as one of relay's findings is the same issue, so it shows once, on the finding.
const twinFixes = (notes) => new Map(notes.filter(isSev).map((x) => [x, notes.find((f) => f.kind === 'fix' && f.file === x.file && Math.abs(lineOf(f) - lineOf(x)) <= 3)]).filter(([, f]) => f));
function findingsA(m, steps, rv, items, pending, h) {
  const hide = fbHide();
  const sha = m.r?.headSha;
  const twin = twinFixes(items);
  const merged = new Set(twin.values());
  // Runs from before the refuter have no dropped list, so their Verify and Untested notes weren't checked.
  const refuted = !!doneOutput(steps, 'guide')?.dropped;
  const row = (x) => {
    if (merged.has(x)) return '';
    const i = items.indexOf(x);
    const sent = posted(x);
    const done = !sent && inReview(x);
    const summed = !sent && !done && inSummary(x);
    if ((sent || done || summed) && hide) return '';
    const btn = sent
      ? postedBtn(sent)
      : done
      ? `<button class="link nadd" type="button" data-jump="${done.id}" title="Open it in your pending review">In your review ✓</button>`
      : summed
      ? `<button class="link nadd" type="button" data-open-submit title="It's in your review's summary, since its file isn't in the diff">In your summary ✓</button>`
      : `<button class="btn" type="button" data-fb="${i}" title="Adds it to your pending review on its line, marked as an AI finding you triaged">Add to review</button>`;
    const l = state.diff && diffLine(x.file, lineOf(x));
    const place = sent || done || summed ? '' : l && l[2] !== lineOf(x) ? `<span class="fplace">Goes on line ${l[2]}</span>` : state.diff && !l ? '<span class="fplace">Not in the diff, goes in the summary</span>' : '';
    const word = x.kind === 'taste' && LENS[x.lens] ? `Taste · ${LENS[x.lens]}` : FB_CHIP[x.kind];
    const why = !x.scenario ? (x.why ? `<p class="why">${t(x.why)}</p>` : '') : isSev(x) ? `<details class="fwhy"><summary>Why this was flagged</summary><p>${t(x.scenario)}</p>${x.instances?.length ? `<p>Also at ${x.instances.map((w) => whereLink(w, sha)).join(', ')}</p>` : ''}</details>` : `<p class="why">${t(x.scenario)}</p>`;
    const meta = [whereLink(`${x.file}${x.lines ? `:${x.lines}` : ''}`, sha), esc(refuted || !['check', 'test-gap'].includes(x.kind) ? FA_SRC[x.kind] ?? '' : 'from the reading guide'), twin.has(x) && "the brief's fix too", x.art ? artLink(x.art) : ''].filter(Boolean).join(' · ');
    return `<div class="arow${sent || done || summed ? ' added' : ''}"><span class="badge b-${x.kind}">${esc(word)}</span><div class="fx"><p>${t(x.note)}</p><span class="fl">${meta}${rateBtns(x)}</span>${why}${x.kind === 'taste' ? exampleHtml(x.example, x.file) : ''}</div><span class="fa">${btn}${place}</span></div>`;
  };
  const n = (k) => items.filter((x) => x.kind === k && !merged.has(x)).length;
  const counts = Object.keys(FA_WORD).filter(n).map((k) => `<span class="cnt b-${k}">${n(k)} ${FA_WORD[k][n(k) === 1 ? 0 : 1]}</span>`).join('');
  const src = rv ? `relay review, read-only · hunter, then refuter${rv.costUsd ? ` · $${rv.costUsd.toFixed(2)}` : ''}` : h ? 'bug hunt, then a skeptic' : '';
  let body = '';
  // A run from before relay, or without it, has the bug hunt's own call on merging.
  if (h) body += `<p class="alead-sm"><span class="c-${HUNT[h.verdict][1]}"><b>${esc(HUNT[h.verdict][0])}.</b></span> ${t(h.verdict_why)}${h.verdict_moved ? ` <span class="faint">Was dangerous; came down because ${esc(h.verdict_moved)}.</span>` : ''}</p>`;
  if (rv?.skipped) body += `<p class="mwhy"><b>relay review skipped:</b> ${t(rv.skipped)}</p>`;
  if (pending) body += pending;
  const rows = items.map(row).join('');
  if (rows) body += `<div class="alist">${rows}</div>`;
  else if (items.length) body += `<p class="faint">Everything here is in your review or posted.</p>`;
  else if (rv && !rv.skipped) body += `<p class="anone"><b>No findings.</b> relay review read the changed files and nothing survived the refuter.</p>`;
  else if (!pending) body += `<p class="anone"><b>No findings.</b> Nothing to send the author.</p>`;
  // What got left out, one click away so a wrong drop is easy to spot.
  const gone = doneOutput(steps, 'guide')?.dropped ?? [];
  const out = [];
  if (gone.length) out.push(`<details class="fwhy aleft"><summary>Left out: the refuter dropped ${plural(gone.length, 'Verify or Untested note')}</summary>${gone.map((x) => `<p>${t(x.note)} ${whereLink(`${x.file}:${x.lines}`, sha)} <span class="faint">${t(x.reason)}</span></p>`).join('')}</details>`);
  if (h?.already_said?.length) out.push(`<details class="fwhy aleft"><summary>Left out: ${plural(h.already_said.length, 'note')} already raised on the PR</summary>${h.already_said.map((x) => `<p>${t(x)}</p>`).join('')}</details>`);
  if (h?.dropped?.length) out.push(`<details class="fwhy aleft"><summary>Left out: the skeptic dropped ${plural(h.dropped.length, 'note')}</summary>${h.dropped.map((x) => `<p>${t(x.note)} <span class="faint">${esc(shortName(x.file))}:${esc(String(x.lines).split('-')[0])} · ${t(x.reason)}</span></p>`).join('')}</details>`);
  if (h?.verify_error) out.push(`<p class="faint">The skeptic didn't run: ${esc(h.verify_error)}</p>`);
  const added = items.filter(inEither).length;
  if (items.length) out.push(`<label class="fhide"><input type="checkbox" id="fb-hide" ${hide ? 'checked' : ''}>Hide added and posted${added ? ` (${added})` : ''}</label>`);
  if (out.length) body += `<div class="afoot">${out.join('')}</div>`;
  return bsec('feedback', 'Findings', body, `${counts}<span class="asrc">${src}</span>`, 'afind');
}

function feedbackSection(m, steps) {
  const h = huntOf(steps);
  const rv = relayOf(steps);
  const items = feedbackItems(m);
  const pending = !h && !rv && (pendingBody(steps.relay) || pendingBody(steps.check));
  if (!items.length && !h && !rv && !pending) return '';
  // With relay in the run, design A: one card list, most serious first.
  if (designA()) return findingsA(m, steps, rv, items, pending, h);
  const added = items.filter(inEither).length;
  const sent = items.filter(posted).length;
  const tally = [added - sent && `${added - sent} in your review`, sent && `${sent} posted`].filter(Boolean).join(' · ');
  const issues = sameIssue(items);
  const kinds = Object.keys(FB_ORDER).filter((k) => items.some((x) => x.kind === k));
  if (state.fbKind && !kinds.includes(state.fbKind)) state.fbKind = null;
  const hide = fbHide();
  const row = (x) => {
    const i = items.indexOf(x);
    const sent = posted(x);
    const done = !sent && inReview(x);
    const summed = !sent && !done && inSummary(x);
    if ((sent || done || summed) && hide) return '';
    const btn = sent
      ? postedBtn(sent)
      : done
      ? `<button class="link nadd" type="button" data-jump="${done.id}" title="Open it in your pending review">In your review ✓</button>`
      : summed
      ? `<button class="link nadd" type="button" data-open-submit title="It's in your review's summary, since its file isn't in the diff">In your summary ✓</button>`
      : `<button class="btn" type="button" data-fb="${i}" title="Adds it to your pending review on its line, marked as an AI finding you triaged">Add to review</button>`;
    const g = issues.get(x);
    let chip = '';
    if (g && g.bug === x) {
      const counts = Object.keys(FB_CHIP).filter((k) => k !== 'finding').map((k) => [k, g.notes.filter((n) => n.kind === k).length]).filter(([, n]) => n);
      chip = `<span class="fsame" title="Other notes about the same issue">Same issue: ${counts.map(([k, n]) => `${FB_CHIP[k]} ${n}`).join(' · ')}</span>`;
    } else if (g) chip = `<span class="fsame" title="${esc(g.bug.note)}">Same issue as the bug</span>`;
    // Where the comment will land, when the note's own line isn't in the diff.
    const l = state.diff && diffLine(x.file, lineOf(x));
    const place = sent || done || summed ? '' : l && l[2] !== lineOf(x) ? `<span class="fplace">Goes on line ${l[2]}, the nearest changed line</span>` : state.diff && !l ? '<span class="fplace">Not in the diff, so it goes in the summary</span>' : '';
    const tone = x.kind === 'finding' && x.color === 'red' ? ' red' : '';
    // relay's reasoning is there when you want it, folded so the list stays a list.
    const why = !x.scenario ? '' : isSev(x) ? `<details class="fwhy"><summary>Why this was flagged</summary><p>${t(x.scenario)}</p>${x.instances?.length ? `<p class="faint">Also at ${x.instances.map((w) => whereLink(w, m.r?.headSha)).join(', ')}</p>` : ''}</details>` : `<p class="why">${t(x.scenario)}</p>`;
    return `<div class="fb${sent || done || summed ? ' added' : ''}"><span class="fk k-${x.kind}${tone}">AI · ${FB_CHIP[x.kind]}</span><div class="fx"><p>${t(x.note)}</p>${why}<span class="fl">${whereLink(`${x.file}${x.lines ? `:${x.lines}` : ''}`, m.r?.headSha)}${chip}${rateBtns(x)}</span></div><span class="fa">${btn}${place}</span></div>`;
  };
  const groups = kinds
    .filter((k) => !state.fbKind || state.fbKind === k)
    .map((k) => {
      const rows = items.filter((x) => x.kind === k).map(row).join('');
      const [title, sub] = FB_GROUP[k];
      return rows ? `<div class="fgroup"><div class="fgh"><h3 class="k-${k}">${title}</h3><span class="faint">${sub}</span></div>${rows}</div>` : '';
    })
    .join('');
  let body = '';
  if (rv?.skipped) body += `<p class="mwhy"><b>relay review skipped:</b> ${t(rv.skipped)}</p>`;
  else if (rv) body += `<p class="fsrc">${items.length ? '' : '<b>No findings.</b> '}From relay review${rv.backend ? ` (${esc(rv.backend)}${rv.costUsd ? `, $${rv.costUsd.toFixed(2)}` : ''})` : ''}. Nothing goes to the author unless you add it.</p>`;
  if (h) body += `<p class="mwhy"><b>Bug hunt:</b> ${t(h.verdict_why)}${h.verdict_moved ? ` <span class="faint">Was dangerous; came down because ${esc(h.verdict_moved)}.</span>` : ''}</p>`;
  if (pending) body += pending;
  if (items.length) {
    const chip = (k, label, n) => `<button type="button" class="fchip${(state.fbKind ?? null) === k ? ' on' : ''}${k ? ` k-${k}` : ''}" data-fb-kind="${k ?? ''}" aria-pressed="${(state.fbKind ?? null) === k}">${label} ${n}</button>`;
    body += `<div class="fbar"><div class="fchips" role="group" aria-label="Show notes of one kind">${chip(null, 'All', items.length)}${kinds.map((k) => chip(k, FB_CHIP[k], items.filter((x) => x.kind === k).length)).join('')}</div><label class="fhide"><input type="checkbox" id="fb-hide" ${hide ? 'checked' : ''}>Hide added and posted</label></div>`;
  }
  body += groups ? `<div class="fbs">${groups}</div>` : rv && !items.length ? '' : items.length ? `<p class="faint">${hide && added ? 'Everything here is in your review or posted.' : 'Nothing of this kind.'}</p>` : '<p class="faint">Nothing to send the author.</p>';
  const extra = [];
  if (h?.already_said?.length) extra.push(`<details><summary>Already raised on the PR, so left out (${h.already_said.length})</summary><ul>${h.already_said.map((x) => `<li>${t(x)}</li>`).join('')}</ul></details>`);
  if (h?.dropped?.length) extra.push(`<details><summary>Dropped by the skeptic (${h.dropped.length})</summary><ul>${h.dropped.map((x) => `<li>${t(x.note)} <span class="faint">${esc(shortName(x.file))}:${esc(String(x.lines).split('-')[0])} · ${t(x.reason)}</span></li>`).join('')}</ul></details>`);
  if (h?.verify_error) extra.push(`<p class="faint">The skeptic didn't run: ${esc(h.verify_error)}</p>`);
  // Adds every note about the biggest issue that isn't in the review yet, in one click.
  const big = [...new Set(issues.values())].map((g) => ({ ...g, left: g.notes.filter((x) => !inEither(x) && (!state.diff || diffLine(x.file, lineOf(x)))) })).filter((g) => g.left.length > 1).sort((a, b) => b.left.length - a.left.length)[0];
  const n = state.comments.length;
  const foot = items.length
    ? `<div class="fbfoot"><span><b>${plural(n, 'comment')} in your review</b> <span class="faint">· each opens with ${esc(aiHead().replace(/\*\*/g, ''))}, and you can edit it before you submit</span></span><span class="fbacts">${big ? `<button class="btn" type="button" data-fb-all="${items.indexOf(big.bug)}">Add all ${big.left.length} about ${esc(big.name)}</button>` : ''}<button class="btn ${n ? 'primary' : ''}" type="button" data-open-submit>Submit review<kbd>⇧S</kbd></button></span></div>`
    : '';
  const [word, tone] = h ? HUNT[h.verdict] : [];
  const same = [...new Set(issues.values())].reduce((a, g) => a + g.notes.length, 0);
  const head = `${h ? `<span class="sig c-${tone}"><i></i>${esc(word)}</span>` : ''}<span class="sub">${plural(items.length, 'note')}${same ? ` · ${same} about the same issue` : ''}${tally ? ` · ${tally}` : ''}</span>`;
  return bsec('feedback', 'Feedback for the author', `<div class="huntb">${body}${extra.join('')}${foot}</div>`, head);
}

function brief(m) {
  const pr = state.pr;
  const { r, steps } = m;
  const ex = doneOutput(steps, 'explain');
  const bf = doneOutput(steps, 'brief');
  const a = designA();
  const kicker = a ? `<span class="aref mono">${esc(name)}#${esc(String(number))}</span>` : '<span class="kicker">Read first · about 2 min</span>';
  let html = `<div class="brief${a ? ' a' : ''}"><div class="head">${kicker}<h1>${esc(pr.title)}</h1>${headMeta()}${ex && !bf ? `<p class="purpose">${t(ex.one_liner)}</p>` : ''}</div>`;

  // A config with the brief has retired the merge call and the help list; a run from before it
  // still carries them, so offer the brief in their place instead of showing the old page.
  const briefed = !!state.checks?.some((c) => c.key === 'brief');
  const legacy = !briefed;
  let call = laneSection(steps, r, a) || (legacy ? mergeSection(steps, r) : '');
  if (!call && briefed && r && !steps.brief) call = bsec('lane', 'Brief', `<div class="flag">This run is from before the brief, so it has no lane, decisions or claims. ${liveRun() ? 'Write it once this run finishes.' : `<button class="link rerun-sec" type="button" data-only="brief">Write the brief</button> (about 2 minutes; the rest of this run stays).`}</div>`, '', 'first');
  html += call;

  // Reading plan: the numbers and the map of what to read.
  const sig = signalOf(steps);
  let risk = '';
  const why = state.override ? (doneOutput(steps, 'signal') ? `The run said ${esc(COLOR[doneOutput(steps, 'signal').color].toLowerCase())}: ${t(doneOutput(steps, 'signal').reason)}.` : '') : sig?.floor?.length ? `Path floor: ${plural(sig.floor.length, 'file')} on a red path ${sig.floor.length === 1 ? 'is' : 'are'} always read in full.` : sig?.raisedBy ? `Raised by a check, was ${esc(sig.raisedBy)}.` : '';
  if (why) risk += `<span class="riskwhy">${why}</span>`;
  if (m.lists) risk += stats(m) + fileMap(m.lists.main, m.lists.routine);
  const g = doneOutput(steps, 'guide');
  if (g && !g.files) risk += `<div class="flag">This run is from before the file list. Run review again (<kbd>⇧R</kbd>) to get it.</div>`;
  if (!g && pendingBody(steps.guide)) risk += pendingBody(steps.guide);
  // The run itself lives in the bottom bar and its drawer (⇧D); the brief only says when there's nothing yet.
  if (!r && !liveRun()) risk += `<p class="riskwhy">No review yet. <button class="link" type="button" id="run">Run review</button> (⇧R) to get the brief, the bug hunt and the notes, or open the run (⇧D) to pick optional steps first.</p>`;
  const sigHead = sig ? `<span class="sig c-${esc(sig.color)}"><i></i>${esc(sig.title)}${sig.reason ? `: ${t(sig.reason)}` : ''}</span>` : '';
  const plan = risk || sigHead ? bsec('risk', legacy ? 'Risk' : 'Reading plan', risk, sigHead, call ? '' : 'first') : '';

  // Where you can help: the few calls that need an expert, before the wall of findings below.
  let help = '';
  const h = legacy && doneOutput(steps, 'help');
  if (h) {
    const asks = (h.asks ?? []).map((a) => `<div class="ask"><p><b>${t(a.question)}</b> ${t(a.stake)} ${a.where ? whereLink(a.where, r.headSha) : ''}</p>${a.why_you ? `<p class="why">${t(a.why_you)}</p>` : ''}</div>`);
    help = bsec('help', 'Where you can help', `<div class="help"><p class="${asks.length ? 'stake' : ''}">${t(h.at_stake)}</p>${asks.join('')}</div>`, `<span class="sub">The calls that need your expertise</span>`);
  } else if (legacy && steps.help && steps.help.status !== 'skipped') help = bsec('help', 'Where you can help', stepBody(steps.help));

  const hunt = feedbackSection(m, steps);

  const talk = conversation();
  const convo = talk ? bsec('conversation', 'Conversation', talk, `<span class="sub">From GitHub, read only</span>`) : '';

  // Description: what the author wrote, next to where it and the diff disagree.
  const d = doneOutput(steps, 'description');
  // Long descriptions fold so How this works stays close; the toggle shows the rest.
  const written = `<div class="col"><span class="kicker">Description, as written</span><div class="md ${state.descOpen ? '' : 'clip'}" id="desc-body">${pr.body.trim() ? markdown(pr.body) : '<p class="faint">No description.</p>'}</div><button class="link" id="desc-more" type="button" hidden>${state.descOpen ? 'Show less' : 'Show the whole description'}</button></div>`;
  let gaps = '';
  if (d) {
    const shots = d.ui_change && !d.has_screenshots;
    const items = [...(shots ? [`<p><b>No screenshots.</b> This changes UI and the description has none.</p>`] : []), ...d.gaps.map((x) => `<p>${t(x.gap)} ${whereLink(x.where, r.headSha)}</p>`)];
    if (d.verdict === 'no description') items.unshift(`<p><b>No description.</b> ${t(d.summary)}</p>`);
    const n = items.length;
    gaps = `<div class="gaps"><span class="kicker"><span>Description gaps</span><span class="${n ? 'c-yellow' : ''}">${n || '✓'}</span></span>${n ? items.join('') : `<p class="ok">Matches the diff. ${t(d.summary)}</p>`}</div>`;
  } else if (steps.description) gaps = `<div class="gaps">${stepBody(steps.description)}</div>`;
  const desc = bsec('description', 'Description', `<div class="desc2">${written}${gaps}</div>`);

  let how = '';
  if (steps.explain?.status === 'done' && ex) how = bsec('explain', 'How this works', `<div class="how">${ex.steps.map((s) => howStep(s, r.headSha)).join('')}</div>`);
  else if (steps.explain) how = bsec('explain', 'How this works', stepBody(steps.explain));

  let taste = '';
  const qs = tasteQuestions(doneOutput(steps, 'taste'));
  const existing = tasteExisting(doneOutput(steps, 'taste'));
  if (!qs.length && !existing.length && pendingBody(steps.taste)) taste = bsec('taste', 'Taste questions', pendingBody(steps.taste));
  if (qs.length || existing.length) {
    const row = (q, label) => {
      const pr0 = q.file ? whereLink(`${q.file}${q.lines ? `:${String(q.lines).split('-')[0]}` : ''}`, r.headSha) : '';
      return `<div class="taste"><span class="lens">${esc(label)}</span><div class="q"><p>${t(q.question)}</p>${q.why ? `<p>${t(q.why)}</p>` : ''}${exampleHtml(q.example, q.file)}<span class="links">${pr0}${artLink(priorArt(q))}</span></div></div>`;
    };
    let body = qs.map((q) => row(q, LENS[q.lens] ?? q.lens)).join('');
    if (existing.length) body += `<span class="kicker taste-sub">While you're here: the existing code, not for the author</span>${existing.map((q) => row(q, 'Existing code')).join('')}`;
    const newLenses = qs.every((q) => q.lens === 'duplicate' || q.lens === 'simpler');
    taste = bsec('taste', 'Taste questions', body, `<span class="sub">${newLenses ? 'Code that already exists elsewhere, and simpler ways to write it' : "Questions for the author, checked against prior art and the area's standards"}</span>`);
  }

  // The brief first, then what the agents found, then the reading plan and the rest. A legacy run keeps its old order.
  // Design A: the verdict and decisions, relay's findings, then what you open when you want it.
  // A run without relay keeps the old order, so a config that hasn't moved still reads the same.
  const none = !r && !liveRun() ? (a ? `<div class="astate"><p><b>No review yet.</b> The brief, file plan and findings take a few minutes. Files show in diff order until then.</p><button class="btn" type="button" id="run">Run review<kbd>⇧R</kbd></button></div>` : `<p class="riskwhy">No review yet. <button class="link" type="button" id="run">Run review</button> (⇧R) to get the brief and the findings.</p>`) : '';
  if (legacy) html += plan + listenSection(m) + help + claimsSection(bf, r) + shapeSection(bf) + hunt + convo + desc + how + taste;
  else html += none + hunt + '<div class="areceipts">' + claimsSection(bf, r, true) + (talk ? foldSection('conversation', 'Conversation', 'From GitHub, read only', talk) : '') + foldSection('description', 'Description', pr.body.trim() ? 'as the author wrote it' : 'None', `<div class="desc2">${written}${gaps}</div>`, false) + '</div>';
  for (const s of r?.steps ?? []) if (!SHOWN.includes(s.key)) html += bsec(s.key, s.label, `<div class="other">${hasFindings(s.key) && s.status === 'done' && pr.mine ? findingsPick(r, s) : ''}${stepBody(s)}</div>`);

  const read = state.reviewed.has('brief');
  if (a) {
    const reading = m.groups.filter((x) => x.key !== 'routine').flatMap((x) => x.files);
    const rt = m.lists?.routine.length ?? 0;
    const left = reading.length ? `${plural(reading.length, 'file')}, about ${reading.reduce((n, f) => n + mins(f), 0)} minutes.${rt ? ` ${plural(rt, 'routine file')} stay folded.` : ''}` : '';
    html += `<div class="cta"><button class="btn primary" type="button" id="brief-done">Start the files<kbd>space</kbd></button><span>${left}</span></div>`;
  } else html += `<div class="cta"><button class="btn primary" type="button" id="brief-done">${read ? 'Start the files' : 'Done reading, start the files'}<kbd>space</kbd></button><span>Ticks this off and moves it out of the way. It stays one click away in the list.</span></div>`;
  return html + `</div>`;
}

// ——— Findings to post from a bug-finding check (your own PRs only) ———

const SEV = { blocker: 'Blocker', important: 'Important', suggestion: 'Suggestion' };
const hasFindings = (key) => !!state.checks?.some((c) => c.key === key && c.findings);
const bhKey = (reviewId, key) => `${reviewId}:${key}`;

async function loadFindings(reviewId, key) {
  const k = bhKey(reviewId, key);
  state.bh[k] = { reviewId, key, run: undefined, picked: new Set(), posting: false, error: null };
  const res = await fetch(`/api/findings?url=${encodeURIComponent(url)}&review=${reviewId}&key=${encodeURIComponent(key)}`).then((r) => r.json()).catch((e) => ({ error: e.message }));
  if (!state.bh[k]) return;
  state.bh[k].run = res.run ?? null;
  state.bh[k].error = res.error ?? null;
  render();
}

// You tick the findings you want and press Post. Nothing is ticked to start, and nothing posts without that click.
function findingsPick(r, step) {
  const k = bhKey(r.id, step.key);
  const bh = state.bh[k];
  if (!bh) return loadFindings(r.id, step.key), '';
  if (bh.run === undefined) return '<p class="faint">Looking for this run\'s findings…</p>';
  const run = bh.run;
  if (!run) return `<p class="faint">${bh.error ? esc(bh.error) : "This run saved no findings, so there's nothing to post from here."}</p>`;
  const done = new Set(run.posted.flatMap((p) => p.ids));
  const posted = run.posted.map((p) => `<p class="bh-posted">Posted ${plural(p.ids.length, 'finding')} ${when(p.at)}${p.url ? ` · <a href="${safe(p.url)}" target="_blank" rel="noreferrer">see it on GitHub</a>` : ''}</p>`).join('');
  if (!run.findings.length) return `<div class="bh">${posted}<p class="faint">${esc(step.label)} found nothing worth posting.</p></div>`;
  const moved = state.pr.headSha !== run.headSha;
  const items = run.findings
    .map((f) => {
      const was = done.has(f.id);
      const on = bh.picked.has(f.id);
      const where = whereLink(`${f.file}:${f.line}`, run.headSha);
      const sev = f.severity ? `<span class="sev ${esc(f.severity)}">${esc(SEV[f.severity] ?? f.severity)}</span>` : '';
      return `<div class="bhf ${on ? 'on' : ''} ${was ? 'was' : ''}"><label><input type="checkbox" data-bh="${esc(k)}" data-id="${f.id}" ${on ? 'checked' : ''} ${moved ? 'disabled' : ''}>${sev}<b>${t(f.title)}</b>${was ? '<span class="tagp">posted</span>' : ''}</label>
        <div class="bhm">${where}${f.inline ? '' : ' · goes in the review body, GitHub can\'t anchor this line'}</div>${f.body ? `<p>${t(f.body)}</p>` : ''}</div>`;
    })
    .join('');
  const n = bh.picked.size;
  const note = moved
    ? `<p class="flag">The PR has new commits since ${esc(step.label)} ran on ${esc(run.headSha.slice(0, 7))}. Run it again to post from the new head.</p>`
    : '<p class="faint">Posts one review from you with a line comment per finding, saying you picked them.</p>';
  return `<div class="bh"><span class="kicker"><span>Post findings to GitHub</span><span>${n} of ${run.findings.length} picked</span></span>${posted}${items}${note}${bh.error ? `<p class="flag">${esc(bh.error)}</p>` : ''}
    <span class="bh-acts"><button class="btn primary" type="button" id="bh-post" data-bhk="${esc(k)}" ${!n || moved || bh.posting ? 'disabled' : ''}>${bh.posting ? 'Posting…' : n ? `Post ${plural(n, 'finding')}` : 'Pick findings to post'}</button><button class="btn" type="button" id="bh-all" data-bhk="${esc(k)}" ${moved ? 'disabled' : ''}>${n === run.findings.length ? 'Pick none' : 'Pick all'}</button></span></div>`;
}

async function postFindings(k) {
  const bh = state.bh[k];
  if (!bh?.run || !bh.picked.size || bh.posting) return;
  const ids = [...bh.picked].sort((a, b) => a - b);
  if (!confirm(`Post ${plural(ids.length, 'finding')} to #${number} on GitHub? This can't be unsent.`)) return;
  bh.posting = true;
  bh.error = null;
  render();
  const res = await post('/api/findings/post', { url, review: bh.reviewId, key: bh.key, ids }).catch((e) => ({ error: e.message }));
  bh.posting = false;
  if (res.error) bh.error = `GitHub didn't take it: ${res.error}`;
  else (bh.run = res.run), bh.picked.clear(), status(`Posted ${plural(ids.length, 'finding')} to GitHub`);
  render();
  // GitHub's comments on the page pick up the new review.
  loadGh();
}

// ——— One file ———

// gh pr diff, split per file into hunks of [sign, old line, new line, code].
function parseDiff(text) {
  const out = {};
  let file = null;
  let hunk = null;
  let o = 0;
  let n = 0;
  for (const l of text.split('\n')) {
    if (l.startsWith('diff --git ')) {
      file = { hunks: [], binary: false };
      const m = l.match(/ b\/(.+)$/);
      if (m) out[m[1]] = file;
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (l.startsWith('+++ ')) {
      // Renames carry the new path here, which is the one the PR's file list uses.
      const m = l.match(/^\+\+\+ b\/(.+)$/);
      if (m && !out[m[1]]) out[m[1]] = file;
      continue;
    }
    if (l.startsWith('Binary files')) file.binary = true;
    const h = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (h) {
      o = Number(h[1]);
      n = Number(h[2]);
      hunk = { head: l.slice(0, l.indexOf('@@', 2) + 2), ctx: h[3].trim(), lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    const s = l[0];
    if (s === '+') hunk.lines.push(['+', '', n++, l.slice(1)]);
    else if (s === '-') hunk.lines.push(['-', o++, '', l.slice(1)]);
    else if (s === ' ') hunk.lines.push([' ', o++, n++, l.slice(1)]);
  }
  return out;
}

const MAX_LINES = 1500;

// ——— Syntax highlighting ———

const LANG = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', css: 'css', scss: 'scss', less: 'less', html: 'xml', xml: 'xml', svg: 'xml', md: 'markdown', py: 'python', rb: 'ruby', go: 'go',
  rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift', sql: 'sql', sh: 'bash', bash: 'bash', zsh: 'bash', yml: 'yaml', yaml: 'yaml',
  toml: 'ini', ini: 'ini', php: 'php', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cs: 'csharp', graphql: 'graphql', gql: 'graphql', lua: 'lua', mk: 'makefile',
};
const langOf = (path) => (/(^|\/)Makefile$/.test(path) ? 'makefile' : LANG[path.split('.').pop().toLowerCase()]);

// Diffs are highlighted by Shiki, VS Code's TextMate grammars, loaded on first use. highlight.js (still used for
// snippets) loses its place in TypeScript: an apostrophe in a comment inside a parameter's type turned the rest
// of the file into a string.
const SHIKI = 'https://esm.sh/shiki@4.6.1';
const SHIKI_LANG = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  json: 'json', css: 'css', scss: 'scss', less: 'less', html: 'html', xml: 'xml', svg: 'xml', md: 'markdown', mdx: 'mdx', py: 'python', rb: 'ruby',
  go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', kts: 'kotlin', swift: 'swift', sql: 'sql', sh: 'shellscript', bash: 'shellscript', zsh: 'shellscript',
  yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', php: 'php', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cs: 'csharp', graphql: 'graphql', gql: 'graphql',
  lua: 'lua', mk: 'makefile', prisma: 'prisma', tf: 'hcl', vue: 'vue', svelte: 'svelte',
};
const shikiLang = (path) => (/(^|\/)Makefile$/.test(path) ? 'makefile' : /(^|\/)Dockerfile$/.test(path) ? 'docker' : SHIKI_LANG[path.split('.').pop().toLowerCase()]);
const THEMES = { light: 'github-light', dark: 'github-dark' };
let shiki = null;
const highlighter = () => (shiki ??= import(SHIKI).then((m) => m.createHighlighter({ themes: Object.values(THEMES), langs: [] })));

// One HTML string per line of code. Each token carries both themes' colors as CSS variables, and pr.css picks one;
// a token in the theme's plain text color gets no span, so it takes the page's own.
async function shikiLines(code, lang) {
  const hl = await highlighter();
  if (!hl.getLoadedLanguages().includes(lang)) await hl.loadLanguage(lang);
  const plain = Object.values(THEMES).map((t) => hl.getTheme(t).fg.toLowerCase());
  const { tokens } = hl.codeToTokens(code, { lang, themes: THEMES, defaultColor: false });
  const style = (st) => Object.entries(st ?? {}).filter(([k, v]) => /^--shiki-[a-z-]+$/.test(k) && /^[#\w ]+$/.test(v)).map(([k, v]) => `${k}:${v}`).join(';');
  const isPlain = (st) => !st || (String(st['--shiki-light']).toLowerCase() === plain[0] && String(st['--shiki-dark']).toLowerCase() === plain[1] && Object.keys(st).length === 2);
  return tokens.map((line) => line.map((t) => (isPlain(t.htmlStyle) ? esc(t.content) : `<span class="tok" style="${style(t.htmlStyle)}">${esc(t.content)}</span>`)).join(''));
}

// Each side of a hunk is highlighted as one block, so strings and comments that span lines color right.
// Context lines take the new side's colors. Sets each hunk's html, one string per line.
async function highlightFile(f, lang) {
  await Promise.all(
    f.hunks.map(async (h) => {
      const side = async (skip) => {
        const idx = h.lines.map((l, i) => (l[0] === skip ? -1 : i)).filter((i) => i >= 0);
        if (!idx.length) return new Map();
        const lines = await shikiLines(idx.map((i) => h.lines[i][3]).join('\n'), lang);
        return new Map(idx.map((i, k) => [i, lines[k]]));
      };
      const [oldSide, newSide] = await Promise.all([side('+'), side('-')]);
      h.html = h.lines.map((l, i) => (l[0] === '-' ? oldSide.get(i) : newSide.get(i)) ?? esc(l[3]));
    }),
  );
}

// ——— Everyone else's comments, read from GitHub ———

const av = (user) => `<span class="av" style="background-image:url(https://github.com/${encodeURIComponent(user)}.png?size=40)"></span>`;
const ghComment = (c) =>
  `<div class="gc"><span class="gh2">${av(c.user)}<b>@${esc(c.user)}</b><span>${ago2(c.at)} ago</span><a class="gl" href="${safe(c.url)}" target="_blank" rel="noreferrer">on GitHub ↗</a></span><div class="md">${markdown(c.body)}</div></div>`;

// A line's threads: each first comment with its replies under it, oldest first.
function ghThreads(path, side, line) {
  const all = state.gh?.lines ?? [];
  return all
    .filter((c) => !c.replyTo && c.path === path && c.side === side && c.line === line)
    .map((root) => {
      const thread = [root, ...all.filter((r) => r.replyTo === root.id)];
      return `<div class="gthread">${thread.map(ghComment).join('')}${fuBox(root.id, thread, true)}</div>`;
    })
    .join('');
}

// ——— Follow-up issues from threads that put work off ———

// A thread by its first comment: a line comment with its replies, or one conversation comment or review.
function fuThread(id) {
  const g = state.gh;
  if (!g) return null;
  const root = g.lines.find((c) => c.id === id && !c.replyTo);
  if (root) return { comments: [root, ...g.lines.filter((r) => r.replyTo === id)], path: root.path, line: root.line ?? root.originalLine, url: root.url };
  const c = [...g.conversation, ...g.reviews].find((x) => x.id === id);
  return c ? { comments: [c], path: null, line: null, url: c.url } : null;
}

// Under a thread: the issue you filed from it, the draft you're writing, or the offer to make one.
// Threads that read as putting work off get the offer up front; with `quiet`, the rest get a small link.
function fuBox(id, comments, quiet = false) {
  const filed = state.filed[id];
  if (filed) return `<div class="fu done">Follow-up filed: <a href="${safe(filed.url)}" target="_blank" rel="noreferrer">#${esc(filed.number)} ${esc(filed.title)} ↗</a></div>`;
  const d = state.fu;
  if (d?.id === id)
    return `<div class="fu-draft"><span class="kicker"><span>Follow-up issue in ${esc(owner)}/${esc(name)}</span></span>
      <input id="fu-title" type="text" value="${esc(d.title)}" placeholder="Title" aria-label="Issue title">
      <textarea id="fu-body" rows="9" aria-label="Issue body">${esc(d.body)}</textarea>
      ${d.error ? `<p class="flag">${esc(d.error)}</p>` : ''}
      <span class="da"><button class="btn primary" type="button" id="fu-file" ${d.filing ? 'disabled' : ''}>${d.filing ? 'Filing…' : 'File issue'}<kbd>⌘⏎</kbd></button><button class="btn" type="button" id="fu-cancel">Cancel</button><span class="faint">Nothing goes to GitHub until you file it.</span></span></div>`;
  const hit = threadDefers(comments);
  if (hit) return `<div class="fu"><span>Puts work off: “${esc(hit.cue)}”</span><button class="btn" type="button" data-fu="${id}">Create follow-up issue</button></div>`;
  return quiet ? `<div class="fu quiet"><button class="link" type="button" data-fu="${id}">Make a follow-up issue</button></div>` : '';
}

function openFollowUp(id) {
  const thread = fuThread(id);
  if (!thread || !state.pr) return;
  state.fu = { id, ...followUpDraft(state.pr, thread), error: null, filing: false };
  render();
  const el = $('#fu-title');
  el?.focus();
  el?.scrollIntoView({ block: 'nearest' });
}

async function fileFollowUp() {
  const d = state.fu;
  if (!d || d.filing) return;
  if (!d.title.trim()) return (d.error = 'Give the issue a title.'), render();
  if (!confirm(`File "${d.title.trim()}" as an issue in ${owner}/${name}? Anyone who can see the repo will see it.`)) return;
  d.filing = true;
  d.error = null;
  render();
  const res = await post('/api/followup', { url, title: d.title, body: d.body }).catch((e) => ({ error: e.message }));
  d.filing = false;
  if (res.error) d.error = `GitHub didn't take it: ${res.error}`;
  else {
    state.filed[d.id] = { url: res.url, number: res.number, title: d.title.trim() };
    localStorage.setItem(FILED_KEY, JSON.stringify(state.filed));
    state.fu = null;
    status(`Filed #${res.number} in ${owner}/${name}`);
  }
  render();
}

const threadCount = (path) => (state.gh?.lines ?? []).filter((c) => !c.replyTo && c.path === path).length;

// Reviews and the conversation, newest last, with bot comments folded away.
function conversation() {
  const g = state.gh;
  if (!g) return '';
  const word = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', COMMENTED: 'commented', DISMISSED: 'review dismissed' };
  const items = [...g.reviews.map((r) => ({ ...r, review: true })), ...g.conversation.filter((c) => !c.bot)].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const bots = g.conversation.filter((c) => c.bot);
  const roots = g.lines.filter((c) => !c.replyTo);
  if (!items.length && !bots.length && !roots.length) return '';
  const files = [...new Set(roots.map((c) => c.path))];
  let html = '';
  const deferred = roots.filter((r) => !state.filed[r.id] && threadDefers([r, ...g.lines.filter((x) => x.replyTo === r.id)]));
  if (deferred.length) html += `<p class="threads">${deferred.length === 1 ? 'A line thread puts' : `${deferred.length} line threads put`} work off for later: ${deferred.map((r) => `<a href="#" data-open="${esc(r.path)}">${esc(shortName(r.path))}${r.line ? `:${r.line}` : ''}</a>`).join(' · ')}</p>`;
  if (roots.length) html += `<p class="threads">${plural(roots.length, 'line thread')} in ${plural(files.length, 'file')}: ${files.map((f) => `<a href="#" data-open="${esc(f)}">${esc(shortName(f))}</a> <span class="faint">${threadCount(f)}</span>`).join(' · ')}</p>`;
  html += items
    .map((c) => (c.review ? `<div class="gc rv ${esc(c.state.toLowerCase())}"><span class="gh2">${av(c.user)}<b>@${esc(c.user)}</b><span class="st">${esc(word[c.state] ?? c.state.toLowerCase())}</span><span>${ago2(c.at)} ago</span><a class="gl" href="${safe(c.url)}" target="_blank" rel="noreferrer">on GitHub ↗</a></span>${c.body.trim() ? `<div class="md">${markdown(c.body)}</div>` : ''}</div>` : ghComment(c)) + fuBox(c.id, [c]))
    .join('');
  if (bots.length) html += `<details class="bots"><summary>${plural(bots.length, 'bot comment')} (${esc([...new Set(bots.map((b) => b.user))].join(', '))})</summary>${bots.map(ghComment).join('')}</details>`;
  return html;
}

// ——— Your line comments ———

function setSummary(text) {
  state.summary = text;
  text ? localStorage.setItem(SUMMARY_KEY, text) : localStorage.removeItem(SUMMARY_KEY);
}
// Where a summary note points, as a GitHub link at the PR's head.
const whereMd = (x) => `[\`${shortName(x.file)}${x.lines ? `:${x.lines}` : ''}\`](https://github.com/${owner}/${name}/blob/${state.pr.headSha}/${x.file}${x.lines ? `#L${String(x.lines).replace('-', '-L')}` : ''})`;

// Everyone's comments on the PR. They only add to the page, so a failure just leaves them out.
const loadGh = () => fetch(`/api/comments?url=${encodeURIComponent(url)}`).then((r) => (r.ok ? r.json() : null)).then((g) => g?.lines && ((state.gh = g), render())).catch(() => {});

function saveComments() {
  localStorage.setItem(COMMENTS_KEY, JSON.stringify(state.comments));
}

// The + that opens a comment box on one side of one line.
const cmtBtn = (path, side, line, code, label = '+') =>
  line ? `<button class="cmt" type="button" tabindex="-1" data-path="${esc(path)}" data-side="${side}" data-line="${line}" data-code="${esc(code)}" title="Comment on line ${line}">${label}</button>` : '<span></span>';

function commentsAt(path, side, line) {
  if (!line) return '';
  let html = ghThreads(path, side, line) + state.comments
    .filter((c) => c.path === path && c.side === side && c.line === line && c.id !== state.draft?.editId)
    .map((c) => `<div class="ucmt" data-cid="${c.id}"><span class="uh"><b>You</b><span>pending · goes to GitHub when you submit</span><span class="ua"><button class="link" type="button" data-edit="${c.id}">Edit</button><button class="link" type="button" data-del="${c.id}">Delete</button></span></span><div class="ut">${esc(c.text)}</div></div>`)
    .join('');
  const d = state.draft;
  if (d && d.path === path && d.side === side && d.line === line)
    html += `<div class="draft"><textarea id="draft" rows="3" placeholder="Comment on line ${line}">${esc(d.text)}</textarea><span class="da"><button class="btn primary" type="button" id="draft-save">${d.editId ? 'Save' : 'Add to review'}<kbd>⌘⏎</kbd></button><button class="btn" type="button" id="draft-cancel">Cancel</button><button class="link" type="button" id="draft-ask">Ask Claude about this line</button></span></div>`;
  return html;
}

function openDraft(path, side, line, code, text = '', editId = null, from = null) {
  state.draft = { path, side, line, code, text, editId, from };
  render();
}

// ——— Callouts into your review ———

// What a callout becomes as a line comment: the note, the failure it describes, and the prior art it cites.
// It opens with [AI finding, triaged by @you], then says what kind of note it is: Verify: for a spot to check, Untested: for a behavior no test covers, Taste: for a question, Fix: for a suggested change; a bug is just the bug.
const me = () => state.queue?.viewer || state.mineList?.viewer || '';
const aiHead = () => (me() ? `**[AI finding, triaged by @${me()}]**` : '**[AI finding]**');
const NOTE_PREFIX = { important: '', nit: 'Nit: ', 'pre-existing': 'Pre-existing: ', check: 'Verify: ', 'test-gap': 'Untested: ', taste: 'Taste: ', fix: 'Fix: ', finding: '' };
const noteText = (x, path) => [aiHead(), `${NOTE_PREFIX[x.kind] ?? ''}${x.note}`, x.scenario, exampleMd(x.example, path ?? x.file), x.art?.url ? `Prior art: ${x.art.url}` : ''].filter(Boolean).join('\n\n');
const firstLine = (text) => text.replace(/^\*\*\[AI finding[^\]]*\]\*\*\s*/, 'AI: ').split('\n')[0];
const noteKey = (x) => `${x.kind}:${x.note}`;
const fromNote = (path, line, key) => state.comments.find((c) => c.path === path && c.line === line && c.from === key);

// A Taste or Check callout under a diff line can become a pending comment on that line, which you edit before it goes in.
function noteBtn(path, line, x) {
  const sent = posted({ ...x, file: path });
  if (sent) return postedBtn(sent);
  const added = fromNote(path, line, noteKey(x));
  if (added) return `<button class="link nadd" type="button" data-jump="${added.id}" title="Already a pending comment on line ${line}">In your review ✓</button>`;
  // Add puts the note in your review as written; Comment opens it on the line for you to edit first.
  const at = `data-note-path="${esc(path)}" data-note-line="${line}" data-note-key="${esc(noteKey(x))}"`;
  return `<span class="nacts"><button class="btn sm" type="button" data-note-add ${at} title="Adds it to your pending review on line ${line} as written">Add</button><button class="link nadd" type="button" ${at} data-note-text="${esc(noteText(x, path))}" title="Opens a comment on line ${line} with this text, for you to edit and add">Comment</button></span>`;
}

// Useful or noise on each Check and Taste note, kept locally so /calibration can show each lens's hit rate.
const rateSource = (x) => (isSev(x) ? 'relay' : x.kind === 'finding' ? 'check' : x.kind === 'taste' ? 'taste' : null);
function rateBtns(x) {
  if (!rateSource(x)) return '';
  const k = noteKey(x);
  const on = state.ratings[k];
  const b = (r, word) => `<button class="link rate ${on === r ? 'on' : ''}" type="button" data-rate="${r}" data-key="${esc(k)}" title="${on === r ? 'Clear' : `Count this note as ${r}`} (feeds /calibration)">${word}</button>`;
  return `<span class="rates">${b('useful', 'Useful')}${b('noise', 'Noise')}</span>`;
}

async function rate(x, rating) {
  const k = noteKey(x);
  if (rating) state.ratings[k] = rating;
  else delete state.ratings[k];
  render();
  const res = await post('/api/rate', { url, key: k, source: rateSource(x), category: x.kind === 'finding' || isSev(x) ? x.category : x.lens, rating });
  if (res?.error) status(`Couldn't save the rating: ${res.error}`);
}

function draftFromNote(btn) {
  const path = btn.dataset.notePath;
  const line = Number(btn.dataset.noteLine);
  const code = state.diff?.[path]?.hunks.flatMap((h) => h.lines).find((l) => l[0] !== '-' && l[2] === line)?.[3] ?? '';
  openDraft(path, 'RIGHT', line, code, btn.dataset.noteText, null, btn.dataset.noteKey);
  // Taking a note into your review is the strongest sign it was worth it.
  const x = allNotes(Object.fromEntries((shownRun()?.steps ?? []).map((s) => [s.key, s]))).find((n) => noteKey(n) === btn.dataset.noteKey);
  if (x && !state.ratings[noteKey(x)]) rate(x, 'useful');
}

function saveDraft() {
  const d = state.draft;
  if (!d) return;
  const text = d.text.trim();
  state.draft = null;
  const from = d.from ?? state.comments.find((c) => c.id === d.editId)?.from;
  if (d.editId) state.comments = state.comments.filter((c) => c.id !== d.editId);
  if (text) state.comments.push({ id: d.editId ?? Date.now(), path: d.path, side: d.side, line: d.line, code: d.code, text, sha: state.pr.headSha, ...(from ? { from } : {}) });
  saveComments();
  status(text ? `Comment added to your pending review · ${plural(state.comments.length, 'pending comment')}` : 'Comment dropped');
  render();
}

function removeComment(id) {
  state.comments = state.comments.filter((c) => c.id !== id);
  saveComments();
  status(`Comment deleted · ${plural(state.comments.length, 'pending comment')}`);
  render();
}

// Opens the comment's file and scrolls to it, once the diff is there to scroll to.
function jumpToComment(id) {
  const c = state.comments.find((x) => x.id === id);
  if (!c) return;
  state.jump = id;
  open(c.path);
}

// The brief's buttons: approve, ask the author the decision's question, or open the code it points at.
// Approve and ask only fill in the review form; nothing goes to GitHub until you press its button.
function decideFromBrief(kind, i) {
  const d = doneOutput(model().steps, 'brief')?.decisions?.[i];
  if (kind === 'read') {
    const path = (d?.where ?? '').split(':')[0];
    return state.pr.files.some((f) => f.path === path) ? open(path) : markCurrent();
  }
  state.verdict = kind === 'approve' ? 'APPROVE' : 'COMMENT';
  if (kind === 'ask' && d) setSummary([state.summary.trim(), `${d.question}${d.stake ? `\n\n${d.stake}` : ''}`].filter(Boolean).join('\n\n'));
  openSubmit();
}

function openSubmit() {
  if (state.cur !== 'submit') state.back = state.cur;
  state.submitError = null;
  open('submit');
}

const VERDICTS = [['COMMENT', 'Comment'], ['APPROVE', 'Approve'], ['REQUEST_CHANGES', 'Request changes']];
const submitLabel = () => ({ COMMENT: 'Submit comments', APPROVE: 'Approve', REQUEST_CHANGES: 'Request changes' })[state.verdict];
// A pending comment GitHub already has word for word, from a review you sent before.
const alreadyPosted = (c) => (state.gh?.lines ?? []).find((g) => (!me() || g.user === me()) && g.path === c.path && g.body.trim() === c.text.trim());

// One line that says what pressing the button sends.
function sendsLine() {
  const what = [state.comments.length && plural(state.comments.length, 'line comment'), state.summary.trim() && 'your summary'].filter(Boolean).join(' and ');
  const kind = VERDICTS.find(([k]) => k === state.verdict)[1].toLowerCase();
  if (what) return `Sends ${what} to #${number} as one ${kind} review. Nothing goes until you press ${submitLabel()}.`;
  return state.verdict === 'APPROVE' ? `Approves #${number} with no comments when you press Approve.` : 'Nothing to send yet: write a summary or add a line comment.';
}

function submitView() {
  const n = state.comments.length;
  // GitHub doesn't let you approve or request changes on your own PR.
  if (state.pr.mine) state.verdict = 'COMMENT';
  const verdicts = state.pr.mine
    ? '<span class="why">It\'s your PR, so GitHub takes comments only, not an approval.</span>'
    : `<span class="seg3 verdicts">${VERDICTS.map(([k, label]) => `<button type="button" data-verdict="${k}" class="${state.verdict === k ? 'on' : ''}">${label}</button>`).join('')}</span>`;
  const files = [...new Set(state.comments.map((c) => c.path))];
  // The AI marker shows as a tag here; the text that posts still opens with it.
  const shown = (text) => {
    const m = text.match(/^\*\*\[(AI finding[^\]]*)\]\*\*\s*/);
    return `${m ? `<span class="aitag">${esc(m[1])}</span>` : ''}${esc(m ? text.slice(m[0].length) : text)}`;
  };
  const dup = state.comments.filter(alreadyPosted).length;
  const groups = files
    .map((p) => `<div class="pg"><a href="#" class="pgn" data-open="${esc(p)}">${esc(shortName(p))}</a>${state.comments.filter((c) => c.path === p).sort((a, b) => a.line - b.line).map((c) => `<div class="pc${alreadyPosted(c) ? ' dup' : ''}"><span class="pl">${c.side === 'LEFT' ? 'old ' : ''}line ${c.line}</span><span class="pt2">${alreadyPosted(c) ? '<span class="flag">Already posted on GitHub. Delete it, or it posts twice.</span>\n' : ''}${shown(c.text)}</span><span class="pca"><button class="link" type="button" data-edit="${c.id}">Edit</button><button class="link" type="button" data-del="${c.id}">Delete</button></span></div>`).join('')}</div>`)
    .join('');
  const label = submitLabel();
  const moved = n && state.comments.some((c) => c.sha && c.sha !== state.pr.headSha) ? `<p class="flag">Some comments were written on an older version of this PR. GitHub may reject lines that moved.</p>` : '';
  return `<div class="submit"><div class="head"><h1>Submit review</h1><span class="why" id="sends">${esc(sendsLine())}</span>${state.pr.mine ? verdicts : ''}</div>
    ${state.pr.mine ? '' : verdicts}
    <textarea id="summary" rows="4" placeholder="Summary for the author${state.verdict === 'REQUEST_CHANGES' ? ' (needed to request changes)' : ' (optional)'}">${esc(state.summary)}</textarea>
    <div class="plist"><span class="kicker">${n ? plural(n, 'line comment') : 'No line comments'}${dup ? ` · ${dup} already posted` : ''}</span>${groups || '<p class="why">No line comments yet. Click + next to any diff line to add one.</p>'}</div>
    ${moved}${state.submitError ? `<p class="flag">${esc(state.submitError)}</p>` : ''}
    <span class="sacts"><button class="btn primary" type="button" id="submit-review" ${state.submitting ? 'disabled' : ''}>${state.submitting ? 'Posting…' : esc(label)}<kbd>⌘⏎</kbd></button><button class="btn" type="button" id="sub-back">Keep reviewing</button></span></div>`;
}

async function submitReview() {
  if (state.submitting) return;
  const body = state.summary.trim();
  if (state.verdict === 'REQUEST_CHANGES' && !body) return (state.submitError = 'Requesting changes needs a summary for the author.'), render();
  if (state.verdict === 'COMMENT' && !body && !state.comments.length) return (state.submitError = 'Add a summary or at least one line comment.'), render();
  state.submitting = true;
  state.submitError = null;
  render();
  const comments = state.comments.map(({ path, line, side, text }) => ({ path, line, side, body: text }));
  const res = await fetch('/api/submit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, event: state.verdict, body, comments, commitId: state.pr.headSha }) })
    .then(async (r) => (r.status === 404 ? { error: "this server can't submit reviews yet, so your comments are still saved here" } : r.json()))
    .catch((e) => ({ error: e.message }));
  state.submitting = false;
  if (res.error) return (state.submitError = `GitHub didn't take it: ${res.error}`), render();
  const word = VERDICTS.find(([k]) => k === state.verdict)[1];
  status(`Posted your review to GitHub · ${word} · ${plural(comments.length, 'line comment')}`);
  // Until GitHub's copy comes back, what was just sent counts as posted, so its notes don't offer Add to review again.
  const link = res.url ?? url;
  if (state.gh) state.gh = { ...state.gh, lines: [...state.gh.lines, ...comments.map((c) => ({ ...c, user: me(), url: link, replyTo: null }))], reviews: body ? [...state.gh.reviews, { user: me(), body, url: link }] : state.gh.reviews };
  loadGh();
  state.comments = [];
  setSummary('');
  saveComments();
  // Someone else's PR is finished with once you've reviewed it, so go back to the list on the next one.
  if (!state.pr.mine) return backToList(`Posted your review of #${number} · ${word}`);
  open(state.back === 'submit' ? 'brief' : state.back);
}

// A new or deleted file: every line on one side, so side by side would leave half the width empty.
const oneSided = (f) => f.hunks.every((h) => h.lines.every((l) => l[0] === '+')) || f.hunks.every((h) => h.lines.every((l) => l[0] === '-'));

// Side by side like GitHub: context on both sides, and each run of removals paired with the additions after it.
function splitRows(lines, noteAt, path) {
  const out = [];
  // Unchanged lines take comments on the new side, like GitHub's own split view.
  const key = (side, l) => (side === 'L' && l[0] === '-' ? ['LEFT', l[1]] : ['RIGHT', l[2]]);
  const cell = (side, l) => {
    if (!l) return '<span class="o e"></span><span class="c e"></span>';
    const [sd, ln] = key(side, l);
    return `<span class="o">${cmtBtn(path, sd, ln, l[3], side === 'L' ? l[1] : l[2])}</span><span class="c ${l[0] === '-' ? 'd' : l[0] === '+' ? 'a' : ''}">${l[4]}</span>`;
  };
  const after = (l, r) => (l && l[0] === '-' ? commentsAt(path, 'LEFT', l[1]) : '') + (r ? commentsAt(path, 'RIGHT', r[2]) : '');
  for (let i = 0; i < lines.length; ) {
    if (lines[i][0] === ' ') {
      out.push(`<div class="sl">${cell('L', lines[i])}${cell('R', lines[i])}</div>${noteAt(lines[i][2])}${after(null, lines[i])}`);
      i++;
      continue;
    }
    const del = [];
    const add = [];
    while (i < lines.length && lines[i][0] === '-') del.push(lines[i++]);
    while (i < lines.length && lines[i][0] === '+') add.push(lines[i++]);
    for (let k = 0; k < Math.max(del.length, add.length); k++) out.push(`<div class="sl">${cell('L', del[k])}${cell('R', add[k])}</div>${add[k] ? noteAt(add[k][2]) : ''}${after(del[k], add[k])}`);
  }
  return out.join('');
}

// ——— Markdown files, rendered ———

const isMd = (path) => /\.(md|mdx|markdown)$/i.test(path);

async function loadFile(path) {
  if (state.files[path] !== undefined) return;
  state.files[path] = null;
  try {
    const res = await fetch(`/api/file?url=${encodeURIComponent(url)}&path=${encodeURIComponent(path)}&sha=${state.pr.headSha}`);
    const text = await res.text();
    if (!res.ok) throw new Error(res.status === 404 ? "this server can't read files yet, so restart it" : (() => { try { return JSON.parse(text).error; } catch { return text; } })());
    state.files[path] = { text };
  } catch (e) {
    state.files[path] = { error: e.message };
  }
  if (state.cur === path) render();
}

// The file split into blocks the way markdown reads it: paragraphs, headings, lists, tables and fenced code.
function mdBlocks(lines) {
  const out = [];
  let cur = null;
  let fence = false;
  const end = (i) => cur && (out.push({ ...cur, end: i }), (cur = null));
  lines.forEach((l, k) => {
    const i = k + 1;
    if (fence) {
      if (/^\s*```/.test(l)) (fence = false), end(i);
      return;
    }
    if (/^\s*```/.test(l)) return end(i - 1), (cur = { start: i }), (fence = true);
    if (!l.trim()) return end(i - 1);
    if (/^#{1,6}\s/.test(l)) return end(i - 1), (cur = { start: i }), end(i);
    if (!cur) cur = { start: i };
  });
  end(lines.length);
  return out;
}

// The new file rendered, with a bar on blocks that have added lines and removed text folded where it was.
function mdPreview(path, notes) {
  const got = state.files[path];
  if (!got) return loadFile(path), `<p class="nodiff">Loading the file…</p>`;
  if (got.error) return `<p class="nodiff">Couldn't load the file: ${esc(got.error)}. Here is the diff instead.</p>${diffHtml(path, notes)}`;
  const added = new Set();
  const removed = [];
  for (const h of state.diff?.[path]?.hunks ?? []) {
    for (let i = 0; i < h.lines.length; i++) {
      if (h.lines[i][0] === '+') added.add(h.lines[i][2]);
      if (h.lines[i][0] !== '-') continue;
      const run = [];
      while (i < h.lines.length && h.lines[i][0] === '-') run.push(h.lines[i++][3]);
      // A removal sits just before the next line that's still in the file.
      const next = h.lines.slice(i).find((l) => l[0] !== '-');
      const last = [...h.lines.slice(0, i)].reverse().find((l) => l[0] !== '-');
      removed.push({ at: next ? next[2] : (last?.[2] ?? 0) + 1, text: run.join('\n') });
      i--;
    }
  }
  const lines = got.text.replace(/\r/g, '').split('\n');
  const gone = (r) => `<details class="mdrm"><summary>${plural(r.text.split('\n').length, 'line')} removed</summary><pre>${esc(r.text)}</pre></details>`;
  let html = '';
  let k = 0;
  removed.sort((a, b) => a.at - b.at);
  for (const b of mdBlocks(lines)) {
    while (k < removed.length && removed[k].at <= b.start) html += gone(removed[k++]);
    let n = 0;
    for (let i = b.start; i <= b.end; i++) if (added.has(i)) n++;
    const cls = !n ? '' : n === b.end - b.start + 1 ? 'add' : 'chg';
    html += `<div class="mdb ${cls}">${markdown(lines.slice(b.start - 1, b.end).join('\n'))}</div>`;
  }
  while (k < removed.length) html += gone(removed[k++]);
  return `<p class="mdkey">Rendered at the PR head. <i class="add"></i>added <i class="chg"></i>changed <i class="rm"></i>removed · <kbd>m</kbd> for the diff, where you can comment.</p><div class="md mdview">${html}</div>`;
}

function diffHtml(path, notes) {
  if (state.diffError) return `<p class="nodiff">Couldn't load the diff: ${esc(state.diffError)}. <a href="${esc(fileUrl(path))}" target="_blank" rel="noreferrer">Open it on GitHub</a>.</p>`;
  if (!state.diff) return `<p class="nodiff">Loading the diff…</p>`;
  const f = state.diff[path];
  if (!f) return `<p class="nodiff">No diff for this file here. <a href="${esc(fileUrl(path))}" target="_blank" rel="noreferrer">Open it on GitHub</a>.</p>`;
  if (f.binary || !f.hunks.length) return `<p class="nodiff">${f.binary ? 'Binary file.' : 'Nothing to show, likely a rename or mode change.'}</p>`;
  // Each note sits under the first line of its range, so it reads next to the code it's about.
  const at = new Map();
  for (const x of notes) {
    const line = Number(String(x.lines ?? '').split('-')[0]);
    if (line) at.set(line, [...(at.get(line) ?? []), x]);
  }
  const noteAt = (n) => {
    const here = n && at.get(n);
    if (!here) return '';
    at.delete(n);
    // Each note is a card under its line: its kind as a badge, where it came from, and why when there's more to say.
    return here
      .map((x) => {
        const word = x.kind === 'taste' && LENS[x.lens] ? `Taste · ${LENS[x.lens]}` : FB_CHIP[x.kind] ?? x.kind;
        const why = isSev(x) && x.scenario ? ` · <details class="fwhy"><summary>Why this was flagged</summary><p>${t(x.scenario)}</p></details>` : '';
        const src = isSev(x) ? 'relay review' : FA_SRC[x.kind] ?? '';
        return `<div class="inote k-${esc(x.kind)}"><span class="badge b-${esc(x.kind)}">${esc(word)}</span><div class="nt"><p>${t(x.note)}</p><span class="fl">${esc(src)}${why}${rateBtns(x)}</span>${!isSev(x) && x.scenario ? `<p class="why">${t(x.scenario)}</p>` : ''}${exampleHtml(x.example, path)}</div>${noteBtn(path, n, x)}</div>`;
      })
      .join('');
  };
  // Plain text until Shiki has colored the file, then once more with colors.
  const lang = shikiLang(path);
  if (lang && f.lang !== lang) {
    f.lang = lang;
    highlightFile(f, lang).then(() => state.cur === path && render(), () => {});
  }
  let shown = 0;
  const one = oneSided(f);
  const split = state.split && !one;
  // A new file has no old line numbers and a deleted one no new ones, so that column goes.
  const side = one ? (f.hunks[0].lines[0][0] === '+' ? 'added' : 'deleted') : '';
  const parts = f.hunks.map((h, i) => {
    if (shown >= MAX_LINES) return '';
    const lines = h.lines.slice(0, MAX_LINES - shown).map((l, k) => [...l.slice(0, 4), h.html?.[k] ?? esc(l[3])]);
    shown += lines.length;
    const rows = split ? splitRows(lines, noteAt, path) : lines
      .map(([s, o, n, code, html]) => {
        const cls = s === '+' ? 'a' : s === '-' ? 'd' : '';
        const [side, ln] = s === '-' ? ['LEFT', o] : ['RIGHT', n];
        return `<div class="dl ${cls}">${cmtBtn(path, side, ln, code)}<span class="o">${o}</span><span class="nn">${n}</span><span class="s">${s === ' ' ? '' : s === '-' ? '−' : '+'}</span><span class="c">${html}</span></div>${s !== '-' ? noteAt(n) : ''}${commentsAt(path, side, ln)}`;
      })
      .join('');
    return `<div class="diff ${split ? 'split' : side}"><div class="hh"><span>${esc(h.head)} ${esc(h.ctx)}</span><span>${i + 1} of ${plural(f.hunks.length, 'hunk')}</span></div>${rows}</div>`;
  });
  const total = f.hunks.reduce((a, h) => a + h.lines.length, 0);
  const more = total > MAX_LINES ? `<p class="nodiff">Showing the first ${num(MAX_LINES)} of ${num(total)} lines. <a href="${esc(fileUrl(path))}" target="_blank" rel="noreferrer">The rest is on GitHub</a>.</p>` : '';
  return parts.join('') + more;
}

// The new-side line numbers the diff shows for a file, so a note there can sit inline.
function shownLines(path) {
  const out = new Set();
  let left = MAX_LINES;
  for (const h of state.diff?.[path]?.hunks ?? []) {
    for (const l of h.lines.slice(0, left)) if (l[0] !== '-') out.add(Number(l[2]));
    left -= Math.min(left, h.lines.length);
  }
  return out;
}

function fileView(m, path) {
  const f = m.files.find((x) => x.file === path) ?? m.lists?.routine.find((x) => x.file === path) ?? { file: path, color: null, note: '', add: 0, del: 0 };
  const sizes = state.pr.files.find((x) => x.path === path);
  const add = sizes?.additions ?? f.add;
  const del = sizes?.deletions ?? f.del;
  const mine = m.notes.filter((n) => n.file === path);
  const twins = new Set(twinFixes(mine).values());
  const notes = mine.filter((n) => !twins.has(n));
  const done = state.reviewed.has(path);
  const level = f.routine ? 'routine' : LEVEL[f.color] ?? '';
  const levelCls = f.routine ? '' : f.color === 'red' ? 'c-red' : f.color ? 'c-yellow' : '';
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
  // The link under the name is plain so it can be dragged or opened in a split pane.
  let html = `<div class="fview"><div class="fhead"><span class="names"><span class="dir">${esc(dir)}</span><span class="line"><span class="base">${esc(base(path))}</span><span class="n"><span class="add">+${add}</span> <span class="del">−${del}</span></span><span class="lvl ${levelCls}">${esc(level)}</span></span><a class="rawlink" href="${esc(fileUrl(path))}" target="_blank" rel="noreferrer" title="This file in the PR on GitHub">${esc(fileUrl(path).replace(/^https:\/\//, ''))}</a></span>`;
  html += `<span class="acts">${isMd(path) ? `<button class="btn ${state.mdRendered ? 'on' : ''}" type="button" id="f-md" title="Rendered markdown or the diff (m)">${state.mdRendered ? 'Diff' : 'Rendered'} <kbd>m</kbd></button>` : ''}${state.diff?.[path] && oneSided(state.diff[path]) ? '' : `<button class="btn" type="button" id="f-split" title="Side by side or one column (s)">${state.split ? 'Unified' : 'Split'} <kbd>s</kbd></button>`}<button class="btn ${$('#chat').hidden ? '' : 'on'}" type="button" id="f-ask">Ask Claude <kbd>c</kbd></button><button class="btn" type="button" id="f-gh">GitHub <kbd>o</kbd></button><button class="btn ${done ? '' : 'primary'}" type="button" id="f-mark">${done ? 'Reviewed ✓' : 'Mark reviewed'}<kbd>space</kbd></button></span></div>`;
  // A note whose line is in the diff reads there, on its line; only the rest are listed up here.
  const rendered = isMd(path) && state.mdRendered;
  const onDiff = rendered ? new Set() : shownLines(path);
  const noteLines = notes.filter((n) => !onDiff.has(Number(String(n.lines ?? '').split('-')[0]))).map((n) => {
    const line = n.lines ? `<span class="at">line ${esc(String(n.lines))}</span>` : '';
    const scenario = n.scenario ? ` <span class="why">${t(n.scenario)}</span>` : '';
    const art = n.art ? ` <a class="ref-l" href="${safe(n.art.url)}" target="_blank" rel="noreferrer">prior art</a>` : '';
    return `<p><b>${NOTE_WORD[n.kind] ?? ''}</b> ${t(n.note)}${scenario} ${line}${art}${rateBtns(n)}</p>`;
  });
  // Threads whose lines moved away can't sit in the diff, so they're listed here.
  const stale = (state.gh?.lines ?? []).filter((c) => !c.replyTo && c.path === path && c.line === null);
  if (stale.length) noteLines.push(`<p><b>Outdated ${stale.length === 1 ? 'thread' : 'threads'}.</b> ${stale.map((c) => `<a class="ref-l" href="${safe(c.url)}" target="_blank" rel="noreferrer">@${esc(c.user)}: ${esc(c.body.replace(/\s+/g, ' ').slice(0, 70))}${c.body.length > 70 ? '…' : ''}</a>`).join(' · ')}</p>`);
  // The File summaries step explains the change; the guide's one-liner is the fallback until it has run.
  const sum = doneOutput(m.steps, 'files')?.files?.find((x) => x.file === path)?.summary;
  const lead = sum ? `<p class="fsum">${t(sum)}</p>` : pendingBody(m.steps.files) || (f.note ? `<p>${t(f.note)}</p>` : '');
  const listen = filePlayer(m, path);
  // How many notes wait further down on their own lines, so you know to scroll.
  const below = notes.length - notes.filter((n) => !onDiff.has(Number(String(n.lines ?? '').split('-')[0]))).length;
  const count = below ? `<p class="fcount">${plural(below, 'finding')} below, on ${below === 1 ? 'its line' : 'their lines'}</p>` : '';
  if (lead || noteLines.length || listen || count) html += `<div class="fnotes">${lead}${noteLines.join('')}${count}${listen}</div>`;
  html += isMd(path) && state.mdRendered && state.diff?.[path]?.hunks.some((h) => h.lines.some((l) => l[0] !== '-')) ? mdPreview(path, notes) : diffHtml(path, notes);
  const nx = nextOpen(m.order, path);
  html += `<div class="fnext"><span>${nx === 'done' ? 'Last file on the list' : `Next up: ${nx === 'brief' ? 'the brief' : esc(shortName(nx))}`}</span><span class="r"><span><kbd>k</kbd>previous</span><span><kbd>j</kbd>next</span></span></div>`;
  return html + `</div>`;
}

function doneView(m) {
  const n = m.groups.filter((g) => g.key !== 'routine').flatMap((g) => g.files).length;
  const spots = m.notes.filter(isCheck).length;
  const g = gate();
  const ci = row()?.ci === 'failure';
  const note = [`You went through every file on the list.`, spots ? `The run flagged ${plural(spots, 'spot')} to check.` : '', ci ? 'CI is still failing.' : '', g.sendBack ? 'The author has not run a bug pass, so sending it back is the usual next step.' : ''].filter(Boolean).join(' ');
  const btn = (id, label, key) => `<button class="btn" type="button" id="${id}">${label}<kbd>${key}</kbd></button>`;
  return `<div class="alldone"><h1>All ${plural(n, 'file')} reviewed</h1><p>${note}</p><span class="acts">${btn('d-submit', state.comments.length ? `Submit review (${plural(state.comments.length, 'comment')})` : 'Submit review', '⇧S')}${btn('d-gh', 'Open on GitHub', 'o')}${state.pr.mine ? '' : btn('d-done', 'Mark done', 'e')}${btn('d-ask', 'Ask Claude', 'c')}${btn('d-brief', 'Back to the brief', 'b')}</span></div>`;
}

// ——— Drawing ———

function render() {
  const { pr, error } = state;
  if (error) return ($('#page').innerHTML = `<div class="empty"><b>Couldn't load this PR</b><pre>${esc(error)}</pre></div>`);
  if (!pr) return;
  document.title = `${name}#${number} ${pr.title}`;
  $('#htitle').textContent = pr.title;
  const list = order();
  const i = list.indexOf(url);
  $('#pos').textContent = i === -1 ? '' : `PR ${i + 1} of ${list.length}`;
  const m = model();
  if (!['brief', 'done', 'submit'].includes(state.cur) && !pr.files.some((f) => f.path === state.cur)) state.cur = 'brief';
  drawRun();
  const side = $('#side');
  const sideTop = side.scrollTop;
  side.innerHTML = sidebar(m);
  side.scrollTop = sideTop;
  const page = $('#page');
  const view = state.cur === 'brief' ? brief(m) : state.cur === 'done' ? doneView(m) : state.cur === 'submit' ? submitView() : fileView(m, state.cur);
  // A redraw while you type keeps the box you were typing in focused, with the cursor where it was.
  const active = document.activeElement?.id;
  const sel = active && ['draft', 'summary'].includes(active) ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  // Redraws while a run is going keep your place; a new view starts at the top.
  const top = page.dataset.view === state.cur ? page.scrollTop : 0;
  page.innerHTML = view;
  page.dataset.view = state.cur;
  page.scrollTop = top;
  const box = sel ? $(`#${active}`) : state.draft && !$('#draft')?.dataset.seen ? $('#draft') : null;
  if (box) {
    box.dataset.seen = '1';
    box.focus({ preventScroll: !!sel });
    const at = sel ?? [box.value.length, box.value.length];
    box.setSelectionRange(at[0], at[1]);
  }
  const target = state.jump && $(`[data-cid="${state.jump}"]`);
  if (target) {
    state.jump = null;
    target.scrollIntoView({ block: 'center' });
    target.classList.add('flash');
  }
  const body = $('#desc-body');
  if (body) $('#desc-more').hidden = !state.descOpen && body.scrollHeight <= body.clientHeight + 4;
  if (side.dataset.cur !== state.cur && state.cur !== 'brief') side.querySelector('.it.cur')?.scrollIntoView({ block: 'nearest' });
  side.dataset.cur = state.cur;
}

function open(id) {
  state.cur = id;
  if (id !== 'brief' && id !== 'done' && id !== 'submit') loadDiff();
  render();
}

function saveReviewed() {
  localStorage.setItem(REVIEWED_KEY, JSON.stringify([...state.reviewed]));
}

function tick(id) {
  const on = !state.reviewed.has(id);
  on ? state.reviewed.add(id) : state.reviewed.delete(id);
  saveReviewed();
  status(on ? `${id === 'brief' ? 'Brief' : shortName(id)} reviewed` : `${id === 'brief' ? 'Brief' : shortName(id)} back on the list`);
  return on;
}

// Space: tick what you're on and move to the next thing you haven't read.
function markCurrent() {
  const id = state.cur;
  if (id === 'done') return;
  if (id === 'brief' && state.reviewed.has('brief')) return open(nextOpen(model().order, 'brief'));
  if (tick(id)) open(nextOpen(model().order, id));
  else render();
}

function step(d) {
  const o = [...model().order, 'done'];
  const i = o.indexOf(state.cur);
  open(o[Math.max(0, Math.min(o.length - 1, (i < 0 ? 0 : i) + d))]);
}

let diffLoading = false;
async function loadDiff() {
  if (state.diff || diffLoading) return;
  diffLoading = true;
  try {
    const res = await fetch(`/api/diff?url=${encodeURIComponent(url)}`);
    const text = await res.text();
    // A 404 here means the server is older than this page and needs a restart.
    if (res.status === 404) throw new Error('the server has no diff endpoint yet, so restart it with bun start');
    if (!res.ok) {
      let msg = text;
      try {
        msg = JSON.parse(text).error ?? text;
      } catch {}
      throw new Error(msg);
    }
    state.diff = parseDiff(text);
  } catch (e) {
    state.diffError = e.message;
  }
  diffLoading = false;
  render();
}

async function loadReviews() {
  const res = await fetch(`/api/reviews?url=${encodeURIComponent(url)}`).then((r) => r.json()).catch(() => null);
  if (!res?.reviews) return;
  // When a run you were waiting on finishes, it swaps in and the footer says so.
  const was = liveRun();
  const now = was && res.reviews.find((x) => x.id === was.id);
  if (now && now.status !== 'running') {
    if (state.shown && state.shown !== now.id) state.shown = null;
    status(now.error === STOPPED ? `Run ${now.id} stopped${shownRunAfter(res.reviews) ? ` · still showing run ${shownRunAfter(res.reviews).id}` : ''}` : `Run ${now.id} ${now.status === 'failed' ? 'finished with a failed step' : 'finished'} · showing it now`);
  }
  state.reviews = res.reviews;
  state.typical = res.typical ?? state.typical;
  state.optional = res.optional;
  state.checks = (res.checks ?? state.checks)?.filter((c) => !(state.pr?.mine && c.skipOnMine));
  state.override = res.override;
}

async function load() {
  // The queue only adds context, so a failed fetch leaves it out rather than breaking the page.
  const queue = fetch('/api/queue?cached=1').then((r) => r.json()).then((q) => (state.queue = q.prs ? q : null)).catch(() => null);
  const mine = fetch('/api/mine?cached=1').then((r) => r.json()).then((q) => (state.mineList = q.prs ? q : null)).catch(() => null);
  const [res] = await Promise.all([fetch(`/api/pr?url=${encodeURIComponent(url)}`).then((r) => r.json()), loadReviews(), queue, mine]);
  if (res.error) state.error = res.error;
  else (state.pr = res), (state.diffIds = await diffIds(res.files));
  if (state.pr?.mine && state.checks) state.checks = state.checks.filter((c) => !c.skipOnMine);
  if (BACK_NAMES[home()]) {
    const name = BACK_NAMES[home()];
    ($('#back').href = home()), ($('#back').textContent = `← ${name}`), ($('#back').title = `Back to ${name} (esc)`);
  }
  render();
  loadGh();
  fetch(`/api/ratings?url=${encodeURIComponent(url)}`).then((r) => (r.ok ? r.json() : null)).then((x) => x && !x.error && ((state.ratings = x), render())).catch(() => {});
  // The diff is usually wanted a few seconds later, so fetch it now.
  if (state.pr) loadDiff();
}

// Stops the whole run, or one step, and kills its Claude processes. The worktree is cleaned up as usual.
async function stopRun(key) {
  const live = liveRun();
  if (!live) return;
  if (!key && !confirm(`Stop run ${live.id}? Every step still going stops, and the run before it stays on screen.`)) return;
  const res = await post('/api/review/stop', { url, key });
  if (!res.stopped) return status(res.error ? `Couldn't stop: ${res.error}` : 'This run started before the server could stop runs. Restart the server once it finishes.');
  status(key ? `Stopped ${live.steps.find((s) => s.key === key)?.label ?? key}` : `Stopping run ${live.id}…`);
  await loadReviews();
  render();
}

// With `only`, just those steps run and the rest is kept from the run on screen.
async function runReview(only = []) {
  if (state.starting || liveRun()) return;
  state.starting = true;
  render();
  const res = await post('/api/review', { url, extras: [...state.extras], only, from: shownRun()?.id });
  state.starting = false;
  if (res.error) status(`Couldn't start: ${res.error}`);
  else {
    const what = only.length ? `Rerunning ${only.map((k) => state.checks?.find((c) => c.key === k)?.label ?? k).join(', ')}` : 'Run started';
    if (only.length) state.extras.clear();
    status(shownRun() ? `${what} · keep reading, the results swap in when it's done` : what);
  }
  await loadReviews();
  render();
}

// Only redraw while something is running, so reading and scrolling aren't disturbed.
setInterval(async () => {
  if (!state.reviews.some((r) => r.status === 'running')) return;
  await loadReviews();
  render();
}, 3000);

// The clocks tick every second without redrawing the page, so nothing you're reading moves.
setInterval(() => {
  const live = liveRun();
  if (!live) return;
  const shown = shownRun();
  // Only the clocks and bars change, so a box you're ticking isn't redrawn under your click.
  $('#runbtn').innerHTML = runButtonHtml();
  const left = $('#rd-left');
  if (left) left.textContent = runLeftLabel(live);
  for (const s of live.steps) {
    const row = document.querySelector(`#rd-live .rstep[data-key="${CSS.escape(s.key)}"]`);
    if (!row) continue;
    if (!row.classList.contains(s.status)) {
      $('#rd-live').innerHTML = drawerRun();
      break;
    }
    row.querySelector('.rt').textContent = stepTime(s);
    row.querySelector('.rb i').style.width = `${Math.round(stepLeft(s).frac * 100)}%`;
  }
  document.querySelectorAll('.pending[data-step]').forEach((el) => {
    const st = shown?.steps.find((x) => x.key === el.dataset.step);
    const html = st && pendingBody(st);
    if (html) el.outerHTML = html;
  });
}, 1000);

// What just happened goes in the footer's status line.
function status(msg) {
  $('#status').textContent = msg;
}
const toast = status;

// The queue saves the order it drew when you opened this page, so [ and ] walk the same list.
const order = () => JSON.parse(sessionStorage.getItem('order') ?? '[]');

function go(delta) {
  const list = order();
  const i = list.indexOf(url);
  const next = i === -1 ? null : list[i + delta];
  if (!next) return toast(i === -1 ? "This PR isn't in the queue you opened it from" : delta > 0 ? 'This is the last PR in the queue' : 'This is the first PR in the queue');
  sessionStorage.setItem('selected', next);
  location.href = pagePath(next);
}

// After done or set aside, drop this PR from the saved order and open the next one.
function leave(kind, msg) {
  const list = order();
  const i = list.indexOf(url);
  sessionStorage.setItem('undo', JSON.stringify({ kind, url, at: i }));
  sessionStorage.setItem('order', JSON.stringify(list.filter((u) => u !== url)));
  sessionStorage.setItem('toast', msg);
  const next = i === -1 ? null : list[i + 1];
  if (next) return sessionStorage.setItem('selected', next), (location.href = pagePath(next));
  location.href = home();
}

// Back to the list you came from, with the PR after this one selected (the one before it when this was last).
function backToList(msg) {
  const list = order();
  const i = list.indexOf(url);
  const next = i === -1 ? null : list[i + 1] ?? list[i - 1];
  sessionStorage.setItem('order', JSON.stringify(list.filter((u) => u !== url)));
  sessionStorage.setItem('toast', msg);
  if (next) sessionStorage.setItem('selected', next);
  else sessionStorage.removeItem('selected');
  location.href = home();
}

async function markDone() {
  if (state.pr?.mine) return toast('Your own PRs leave My PRs when they merge or close. x sets one aside until it changes.');
  const d = doneEntry();
  if (d && d.reason !== 'marked') return toast(`You ${d.reason} #${number} on GitHub, so it stays in Done`);
  if (d) {
    await post('/api/done', { url, done: false });
    state.queue.done = state.queue.done.filter((x) => x !== d);
    render();
    return toast(`#${number} is back in the queue`);
  }
  await post('/api/done', { url, done: true });
  leave('done', `#${number} is done · u to undo`);
}

async function setAside() {
  const p = row();
  if (!p) return toast('Only PRs in the queue can be set aside');
  // x on a PR that's already aside brings it back, the same as on the lists.
  const asideMap = state.pr?.mine ? state.mineList?.aside : state.queue?.skipped;
  if (asideMap?.[url] && asideMap[url] >= p.updatedAt) {
    delete asideMap[url];
    await post(state.pr?.mine ? '/api/mine/aside' : '/api/skip', { url, updatedAt: null });
    return toast(`#${number} is back in the list`);
  }
  if (state.pr?.mine) {
    await post('/api/mine/aside', { url, updatedAt: p.updatedAt });
    return leave('mine-aside', `Set aside #${number} until it changes · u to undo`);
  }
  await post('/api/skip', { url, updatedAt: p.updatedAt });
  leave('skip', `Set aside #${number} until it changes · u to undo`);
}

async function undo() {
  const last = JSON.parse(sessionStorage.getItem('undo') ?? 'null');
  if (!last) return toast('Nothing to undo');
  sessionStorage.removeItem('undo');
  const path = { done: '/api/done', 'mine-aside': '/api/mine/aside' }[last.kind] ?? '/api/skip';
  await post(path, last.kind === 'done' ? { url: last.url, done: false } : { url: last.url, updatedAt: null });
  const list = order();
  if (last.at >= 0 && !list.includes(last.url)) list.splice(last.at, 0, last.url), sessionStorage.setItem('order', JSON.stringify(list));
  sessionStorage.setItem('selected', last.url);
  location.href = pagePath(last.url);
}

// Pressing the color you already set clears it, so the run's color shows again.
async function setColor(color) {
  const next = state.override === color ? null : color;
  await post('/api/override', { url, color: next });
  state.override = next;
  render();
  toast(next ? `Marked #${number} ${next}` : `Back to the run's color for #${number}`);
}

// o opens the file you're on, or the PR from anywhere else.
const openGitHub = () => openLink(state.cur === 'brief' || state.cur === 'done' ? url : fileUrl(state.cur));
const askHere = () => (state.cur !== 'brief' && state.cur !== 'done' && !window.getSelection()?.toString().trim() ? chat.open(`About ${state.cur}: `) : chat.open());

function toggleMd() {
  state.mdRendered = !state.mdRendered;
  localStorage.setItem('mdRendered', state.mdRendered ? '1' : '');
  status(state.mdRendered ? 'Markdown rendered' : 'Markdown as a diff');
  render();
}

function toggleSplit() {
  state.split = !state.split;
  localStorage.setItem('diffSplit', state.split ? '1' : '');
  status(state.split ? 'Diff side by side' : 'Diff in one column');
  render();
}

function setTheme(next) {
  document.documentElement.dataset.theme = next;
  localStorage.setItem('prTheme', next);
  drawTheme();
}
const isDark = () => (document.documentElement.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';
const drawTheme = () => ($('#theme').textContent = isDark() ? 'Dark' : 'Light');
const toggleTheme = () => setTheme(isDark() ? 'light' : 'dark');

// Reading faces for prose. Bookerly is Amazon's and can't be served from here, so it shows only if it's installed and falls back to Literata.
const FONTS = [['plex', 'Plex Sans'], ['serif', 'Source Serif'], ['garamond', 'Garamond'], ['bookerly', 'Bookerly'], ['noto', 'Noto Sans'], ['mono', 'JetBrains Mono']];
const fontNow = () => FONTS.find(([k]) => k === document.documentElement.dataset.font) ?? FONTS[0];
const drawFont = () => ($('#font').textContent = fontNow()[1]);
function nextFont() {
  const [key, name] = FONTS[(FONTS.indexOf(fontNow()) + 1) % FONTS.length];
  if (key === 'plex') delete document.documentElement.dataset.font;
  else document.documentElement.dataset.font = key;
  try { key === 'plex' ? localStorage.removeItem('prFont') : localStorage.setItem('prFont', key); } catch {}
  drawFont();
  status(`Reading font: ${name}`);
}

const KEYS = [
  [['j', '↓'], 'Next file'],
  [['k', '↑'], 'Previous file'],
  [['space', '⏎'], 'Mark reviewed and open the next unread file'],
  [['n'], 'Next unread file'],
  [['b'], 'Back to the brief'],
  [['p'], 'Play or pause the narration: the whole PR on the brief, one file on a file page'],
  [[']'], 'Next PR in the queue'],
  [['['], 'Previous PR in the queue'],
  [['e'], 'Mark done and open the next PR'],
  [['x'], 'Set aside until it changes and open the next PR, or bring back one that is aside'],
  [['u'], 'Undo the last done or set aside'],
  [['1–9'], 'Jump to a section of the brief'],
  [['o'], 'Open the PR, or the file you are on, on GitHub'],
  [['⇧R'], 'Run review, or run everything again'],
  [['⇧D'], 'Show or hide the review run: steps, Run selected, Cancel and past runs'],
  [['g', 'y', 'r'], 'Set the color to green, yellow or red (again to clear)'],
  [['c'], 'Ask Claude about this PR or file, quoting any text you selected'],
  [['⇧C'], 'Show or hide the chat'],
  [['s'], 'Show the diff side by side or in one column'],
  [['m'], 'Show a markdown file rendered, or as a diff'],
  [['⇧S'], 'Submit your review: line comments, a summary, and comment, approve or request changes'],
  [['t'], 'Switch between dark and light'],
  [['f'], 'Switch the reading font: Source Serif, Garamond, Bookerly, Noto Sans, JetBrains Mono'],
  [['esc'], 'Back to the queue'],
  [['?'], 'Show or hide this list'],
];

function renderHelp() {
  let el = $('#help');
  if (!state.help) return el?.remove();
  if (!el) {
    document.body.insertAdjacentHTML('beforeend', '<div id="help" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts"></div>');
    el = $('#help');
    el.addEventListener('mousedown', (e) => e.target === el && ((state.help = false), renderHelp()));
  }
  const kbds = (ks) => ks.map((k) => `<kbd>${esc(k)}</kbd>`).join('<span class="or">or</span>');
  el.innerHTML = `<div class="panel"><h2>Keyboard shortcuts</h2><dl>${KEYS.map(([k, what]) => `<dt>${kbds(k)}</dt><dd>${esc(what)}</dd>`).join('')}</dl></div>`;
}

function jumpTo(el) {
  el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

document.addEventListener('keydown', (e) => {
  const cmdEnter = (e.metaKey || e.ctrlKey) && e.key === 'Enter';
  if (e.target.id === 'draft') {
    if (cmdEnter) return e.preventDefault(), saveDraft();
    if (e.key === 'Escape') return e.preventDefault(), (state.draft = null), render();
    return;
  }
  if (e.target.id === 'fu-title' || e.target.id === 'fu-body') {
    if (cmdEnter) return e.preventDefault(), fileFollowUp();
    if (e.key === 'Escape') return e.preventDefault(), (state.fu = null), render();
    return;
  }
  if (state.cur === 'submit' && cmdEnter) return e.preventDefault(), submitReview();
  if (e.shiftKey && e.key.toLowerCase() === 'd' && !e.metaKey && !e.ctrlKey && !e.target.closest('input, textarea, select')) return e.preventDefault(), toggleDrawer();
  if (e.shiftKey && e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey && !e.target.closest('input, textarea, select')) return e.preventDefault(), openSubmit();
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input, textarea, select')) return;
  if (state.help) {
    if (e.key === 'Escape' || e.key === '?') (state.help = false), renderHelp();
    return;
  }
  if (/^[1-9]$/.test(e.key)) {
    if (state.cur !== 'brief') open('brief');
    const secs = [...document.querySelectorAll('.bsec')];
    return jumpTo(secs[e.key - 1]);
  }
  // Buttons keep their own Enter and space; everywhere else they move through the review.
  if ((e.key === ' ' || e.key === 'Enter') && e.target.closest('button, a')) return;
  const fn = {
    Escape: () => (location.href = home()),
    o: openGitHub,
    R: () => runReview(),
    S: openSubmit,
    s: () => state.cur !== 'brief' && state.cur !== 'done' && toggleSplit(),
    m: () => isMd(state.cur) && toggleMd(),
    c: askHere,
    C: () => chat.toggle(),
    j: () => step(1),
    ArrowDown: () => step(1),
    k: () => step(-1),
    ArrowUp: () => step(-1),
    ' ': markCurrent,
    Enter: markCurrent,
    n: () => open(nextOpen(model().order, state.cur)),
    p: () => togglePlayer(),
    b: () => open('brief'),
    ']': () => go(1),
    '[': () => go(-1),
    e: () => markDone(),
    g: () => setColor('green'),
    y: () => setColor('yellow'),
    r: () => setColor('red'),
    x: () => setAside(),
    u: () => undo(),
    t: toggleTheme,
    f: nextFont,
    '?': () => ((state.help = true), renderHelp()),
  }[e.key];
  if (fn) (e.preventDefault(), fn());
});
const pending = sessionStorage.getItem('toast');
status(pending ?? 'Read the brief first, then work down the list');
if (pending) sessionStorage.removeItem('toast');
$('#github').addEventListener('click', (e) => (e.preventDefault(), openLink(url)));
routeGitHubLinks(document);
$('#theme').addEventListener('click', toggleTheme);
drawTheme();
$('#font').addEventListener('click', nextFont);
drawFont();

$('#side').addEventListener('click', (e) => {
  if (e.target.id === 'show-routine') return (state.showRoutine = true), render();
  if (e.target.closest('#open-submit, [data-open-submit]')) return openSubmit();
  if (e.target.closest('#side-submit')) return submitReview();
  const jump = e.target.closest('[data-jump]');
  if (jump) return jumpToComment(Number(jump.dataset.jump));
  const box = e.target.closest('[data-tick]');
  if (box) return tick(box.dataset.tick), render();
  const it = e.target.closest('[data-go]');
  if (it) open(it.dataset.go);
});

$('#page').addEventListener('click', (e) => {
  const id = e.target.closest('button')?.id;
  if (id === 'run') return runReview();
  const decide = e.target.closest('[data-decide]');
  if (decide) return decideFromBrief(decide.dataset.decide, Number(decide.dataset.i));
  const shape = e.target.closest('.shape[data-go]');
  if (shape) return open(shape.dataset.go);
  if (id === 'narr-write') return writeNarration();
  const play = e.target.closest('.narr-play');
  if (play) return togglePlayer(play.dataset.scope);
  const skip = e.target.closest('.narr-skip');
  if (skip) return player.skip(Number(skip.dataset.d));
  if (e.target.closest('.narr-stop')) return player.stop();
  const at = e.target.closest('.narr-at');
  if (at) return player.play('all', narrList('all'), Number(at.dataset.at));
  const again = e.target.closest('.rerun-sec');
  if (again) return e.preventDefault(), runReview(again.dataset.only.split(','));
  if (id === 'desc-more') return (state.descOpen = !state.descOpen), render();
  if (id === 'brief-done' || id === 'f-mark') return markCurrent();
  if (id === 'f-ask' || id === 'd-ask') return $('#chat').hidden ? askHere() : chat.toggle();
  if (id === 'f-gh' || id === 'd-gh') return openGitHub();
  if (id === 'f-split') return toggleSplit();
  if (id === 'f-md') return toggleMd();
  if (id === 'd-submit' || e.target.closest('[data-open-submit]')) return openSubmit();
  if (id === 'draft-save') return saveDraft();
  if (id === 'draft-cancel') return (state.draft = null), render();
  if (id === 'draft-ask') {
    const d = state.draft;
    state.draft = null;
    render();
    return chat.open(`About ${d.path} line ${d.line} (\`${d.code.trim()}\`): `);
  }
  if (id === 'submit-review') return submitReview();
  if (id === 'fu-file') return fileFollowUp();
  if (id === 'fu-cancel') return (state.fu = null), render();
  const fu = e.target.closest('[data-fu]');
  if (fu) return openFollowUp(Number(fu.dataset.fu));
  if (id === 'bh-post') return postFindings(e.target.closest('button').dataset.bhk);
  const bhAll = id === 'bh-all' && state.bh[e.target.closest('button').dataset.bhk];
  if (bhAll?.run) {
    const all = bhAll.run.findings.map((f) => f.id);
    bhAll.picked = bhAll.picked.size === all.length ? new Set() : new Set(all);
    return render();
  }
  if (id === 'sub-back') return open(state.back === 'submit' ? 'brief' : state.back);
  const rb = e.target.closest('[data-rate]');
  if (rb) {
    const x = allNotes(Object.fromEntries((shownRun()?.steps ?? []).map((s) => [s.key, s]))).find((n) => noteKey(n) === rb.dataset.key);
    return x && rate(x, state.ratings[rb.dataset.key] === rb.dataset.rate ? null : rb.dataset.rate);
  }
  const na = e.target.closest('[data-note-add]');
  if (na) {
    const x = allNotes(Object.fromEntries((shownRun()?.steps ?? []).map((s) => [s.key, s]))).find((n) => noteKey(n) === na.dataset.noteKey);
    return x && addNote({ ...x, file: na.dataset.notePath, lines: na.dataset.noteLine });
  }
  const nadd = e.target.closest('[data-note-text]');
  if (nadd) return draftFromNote(nadd);
  const fb = e.target.closest('[data-fb]');
  if (fb) return addNote(feedbackItems(model())[Number(fb.dataset.fb)]);
  const fk = e.target.closest('[data-fb-kind]');
  if (fk) return (state.fbKind = fk.dataset.fbKind || null), render();
  const fa = e.target.closest('[data-fb-all]');
  if (fa) {
    const items = feedbackItems(model());
    const g = sameIssue(items).get(items[Number(fa.dataset.fbAll)]);
    return g?.notes.filter((x) => !inEither(x) && diffLine(x.file, lineOf(x))).forEach((x) => addNote(x));
  }
  const nj = e.target.closest('.nadd[data-jump]');
  if (nj) return jumpToComment(Number(nj.dataset.jump));
  const cmt = e.target.closest('.cmt');
  if (cmt) return openDraft(cmt.dataset.path, cmt.dataset.side, Number(cmt.dataset.line), cmt.dataset.code);
  const del = e.target.closest('[data-del]');
  if (del) return removeComment(Number(del.dataset.del));
  const edit = e.target.closest('[data-edit]');
  if (edit) {
    const c = state.comments.find((x) => x.id === Number(edit.dataset.edit));
    if (!c) return;
    // From the submit step, the box opens on the comment's own line in its file.
    if (state.cur !== c.path) (state.cur = c.path), loadDiff();
    return openDraft(c.path, c.side, c.line, c.code, c.text, c.id);
  }
  const verdict = e.target.closest('[data-verdict]');
  if (verdict) return (state.verdict = verdict.dataset.verdict), (state.submitError = null), render();
  if (id === 'd-done') return markDone();
  if (id === 'd-brief') return open('brief');
  const color = e.target.closest('[data-color]');
  if (color) return setColor(color.dataset.color);
  const opener = e.target.closest('[data-open]');
  if (opener) return e.preventDefault(), open(opener.dataset.open);
  const ask = e.target.closest('.ask-md');
  if (ask) return e.preventDefault(), chat.open(`About the ${ask.closest('.bsec').querySelector('h2').textContent} section: `);
  const copy = e.target.closest('.copy-md');
  if (copy) return e.preventDefault(), copySection(copy);
  // Stat links jump without leaving a #fragment that would fight the scroll restore on redraw.
  const a = e.target.closest('a[href^="#c-"]');
  if (a) (e.preventDefault(), jumpTo(document.getElementById(a.getAttribute('href').slice(1))));
  const seg = e.target.closest('.seg[data-file]');
  if (seg) open(seg.dataset.file);
});

// Copies to the clipboard only. Posting stays on GitHub, where you paste it.
async function copySection(btn) {
  const sec = btn.closest('.bsec');
  const title = sec.querySelector('h2').textContent;
  const text = `### ${title}\n\n${toMarkdown(sec.querySelector('.sec-body'))}\n`;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Some browsers deny the async clipboard; the old copy command still works from a click.
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) return toast("Couldn't copy to the clipboard");
  }
  btn.textContent = 'Copied';
  btn.classList.add('done');
  setTimeout(() => ((btn.textContent = 'Copy'), btn.classList.remove('done')), 1500);
}

// Hovering a segment of the map names its file in the caption.
$('#page').addEventListener('mouseover', (e) => {
  const seg = e.target.closest('.seg');
  const cap = document.querySelector('.map .cap');
  if (!cap) return;
  document.querySelectorAll('.seg.hot').forEach((el) => el.classList.remove('hot'));
  seg?.classList.add('hot');
  cap.textContent = seg?.dataset.cap ?? cap.dataset.default;
  document.querySelector('.map .mapbar')?.classList.toggle('hovering', !!seg);
});

$('#page').addEventListener('input', (e) => {
  if (e.target.id === 'draft' && state.draft) state.draft.text = e.target.value;
  if (e.target.id === 'summary') (setSummary(e.target.value), $('#sends') && ($('#sends').textContent = sendsLine()));
  if (e.target.id === 'fu-title' && state.fu) state.fu.title = e.target.value;
  if (e.target.id === 'fu-body' && state.fu) state.fu.body = e.target.value;
});

// The run drawer and its button in the bottom bar.
$('#runbtn').addEventListener('click', () => toggleDrawer());
$('#rundrawer').addEventListener('click', (e) => {
  const id = e.target.closest('button')?.id;
  if (id === 'rd-close') return toggleDrawer(false);
  if (id === 'run') return runReview();
  if (id === 'run-sel') return runReview([...state.extras]);
  if (id === 'stop-run') return stopRun();
  const sx = e.target.closest('[data-stop]');
  if (sx) return stopRun(sx.dataset.stop);
  const go = e.target.closest('[data-sec-go]');
  if (go) {
    if (state.cur !== 'brief') open('brief');
    return requestAnimationFrame(() => document.getElementById(`c-${go.dataset.secGo}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }
  const color = e.target.closest('[data-color]');
  if (color) return setColor(color.dataset.color);
});
$('#rundrawer').addEventListener('change', (e) => {
  if (e.target.dataset.extra) (e.target.checked ? state.extras.add(e.target.dataset.extra) : state.extras.delete(e.target.dataset.extra)), drawRun();
  if (e.target.id === 'fb-hide') {
    try {
      localStorage.setItem('fbHide', e.target.checked ? '1' : '');
    } catch {}
    return render();
  }
  if (e.target.id === 'pick') (state.shown = Number(e.target.value)), render();
});

$('#page').addEventListener('change', (e) => {
  if (e.target.classList.contains('narr-rate')) return player.setRate(Number(e.target.value));
  if (e.target.classList.contains('narr-voice')) return player.setVoice(e.target.value);
  if (e.target.classList.contains('narr-follow-box')) return player.setFollow(e.target.checked);
  const bh = e.target.dataset.bh && state.bh[e.target.dataset.bh];
  if (bh) {
    const id = Number(e.target.dataset.id);
    e.target.checked ? bh.picked.add(id) : bh.picked.delete(id);
    return render();
  }
  if (e.target.dataset.extra) (e.target.checked ? state.extras.add(e.target.dataset.extra) : state.extras.delete(e.target.dataset.extra)), render();
  if (e.target.id === 'pick') (state.shown = Number(e.target.value)), render();
});

// highlight.js loads from a CDN; if it lands after the first draw, draw again with colors.
if (!window.hljs) window.addEventListener('load', () => window.hljs && state.cur !== 'brief' && state.cur !== 'done' && render());

// Drag the edge of the file list or the chat to resize it. Widths are remembered; double-click a handle to reset.
function grip(handle, panel, key, min, max, fromRight) {
  const apply = (w) => (panel.style.width = w ? `${Math.max(min, Math.min(max, w))}px` : '');
  apply(Number(localStorage.getItem(key)) || 0);
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const start = e.clientX;
    const width = panel.getBoundingClientRect().width;
    document.body.classList.add('resizing');
    const move = (ev) => apply(width + (fromRight ? start - ev.clientX : ev.clientX - start));
    const up = () => {
      handle.removeEventListener('pointermove', move);
      document.body.classList.remove('resizing');
      localStorage.setItem(key, String(Math.round(panel.getBoundingClientRect().width)));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up, { once: true });
  });
  handle.addEventListener('dblclick', () => (localStorage.removeItem(key), apply(0)));
}
grip($('#grip-side'), $('#side'), 'sideWidth', 200, 640, false);
grip($('#grip-chat'), $('#chat'), 'chatWidth', 260, 900, true);
grip($('#grip-run'), $('#rundrawer'), 'runWidth', 260, 700, true);

const chat = initChat(url);
load();

// Review-request notifications reach you from this page too, not only from the queue.
watchQueue();
