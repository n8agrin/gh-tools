// The board: your own open PRs as a kanban, one column per pipeline stage. It reads the same
// /api/mine answer as the list, plus the stage the server worked out for each PR. Nothing here
// drags: a stage comes from GitHub and the bug-hunt runs, so the button on a card is how it moves.
import { openLink } from './open.js';
import { watchQueue } from './notify.js';
import { findStacks } from './stacks.js';
import { columnOrder, keepSelection, LOOSE, nearestTo, swimlanes } from './boardnav.js';
import { relayEnd, relayRunOf, relayStep } from './relay.js';
import { mergedToday } from './merged.js';
import { redraw, revealer } from './scroll.js';

// Left to right, the same order as STAGES in src/stage.ts: the lanes that need you first, then Out for review and Ship.
const STAGES = [
  ['hunt', 'Hunt', 'no bug pass on the current head'],
  ['waiting', 'Waiting', 'still on you: nobody asked or assigned, a draft, ready to test, or relay not passed'],
  ['blocked', 'Blocked', 'red CI, a conflict, changes requested, or relay stuck or security open'],
  ['out', 'Out for review', 'ready, someone asked or assigned, relay passed or handed off, CI not red: on others now'],
  ['ship', 'Ship', 'approved, CI green, nothing in the way'],
];
const NEEDS_YOU = ['blocked', 'ship'];
const SHOW = 8;

function stored(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

const state = {
  prs: [],
  stages: {},
  merged: null,
  watching: false,
  pausedUntil: null,
  mergedError: null,
  // Remembered per browser; it's only how the lane looks.
  doneOpen: (() => {
    try {
      return localStorage.getItem('boardDone') !== 'folded';
    } catch {
      return true;
    }
  })(),
  // Grouped by stack: one row per stack across the lanes. Which rows are folded or hidden is remembered by stack.
  group: stored('boardGroup', false),
  hideDrafts: stored('boardHideDrafts', false),
  folded: new Set(stored('boardFolded', [])),
  hidden: new Set(stored('boardHidden', [])),
  aside: {},
  actions: [],
  runs: [],
  live: {},
  reviewing: new Set(),
  reviewedLabel: null,
  boardReview: [],
  relay: false,
  relayWatch: false,
  relayAsks: {},
  // What relay watch has going, from its page (/api/relay/watch): runs by PR url.
  watch: { runs: {}, paused: false },
  watchAt: 0,
  fetchedAt: null,
  error: null,
  loading: true,
  filter: '',
  expanded: new Set(),
  selected: sessionStorage.getItem('mineSelected'),
  // Where the selection sat at the last redraw ({ col, i }), so a card that leaves hands it to its neighbour.
  place: null,
  history: [],
  status: '',
  help: false,
  theme: document.documentElement.dataset.theme ?? 'dark',
};

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const mins = (s) => (s < 60 ? `${Math.round(s)}s` : `${Math.round(s / 60)}m`);

function age(iso) {
  const m = (Date.now() - Date.parse(iso)) / 60000;
  if (m < 60) return `${Math.max(1, Math.floor(m))}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  if (m < 20160) return `${Math.floor(m / 1440)}d`;
  return `${Math.floor(m / 10080)}w`;
}

const isAside = (p) => state.aside[p.url] && state.aside[p.url] >= p.updatedAt;
/** Drafts leave every lane while Hide drafts is on; a stack's pips still show them. */
const isShown = (p) => !isAside(p) && !(state.hideDrafts && p.isDraft);
const stageOf = (p) => state.stages[p.url] ?? { key: 'hunt', why: '', next: 'hunt', findings: 0, stalePass: false, relayRan: false, blockers: [] };
/** Badge text and title for each reason a card is Blocked (`blockers` from src/stage.ts). */
const BLOCKER = {
  ci: ['CI', 'CI is failing'],
  conflict: ['Conflict', 'It conflicts with its base'],
  changes: ['Changes requested', 'A reviewer requested changes'],
  security: ['Security', 'relay found a security problem'],
  stuck: ['Relay stuck', 'relay review stopped at its round cap'],
};
const badge = (b) => `<span class="bb b-${esc(b)}">${esc(BLOCKER[b]?.[0] ?? b)}</span>`;
/** Top right of a Blocked card: the most urgent reason, with the others stacked behind it and listed on hover, so the card never grows. */
const blockers = (bs) =>
  bs.length
    ? `<span class="blk${bs.length > 1 ? ` n${Math.min(bs.length, 3)}` : ''}" aria-label="${esc(bs.map((b) => BLOCKER[b]?.[0] ?? b).join(', '))}">${badge(bs[0])}<span class="pop">${bs.map((b) => `<span title="${esc(BLOCKER[b]?.[1] ?? b)}">${badge(b)}</span>`).join('')}</span></span>`
    : '';
const blockerLabels = (p) => (stageOf(p).blockers ?? []).map((b) => BLOCKER[b]?.[0] ?? b);
/** The run relay watch has going on this PR, shaped like a run here so relayStep reads it, if any. */
function watchRun(p) {
  const w = state.relayWatch && state.watch.runs[p.url];
  return w ? { label: 'relay watch', status: 'running', startedAt: w.started, progress: w.progress, prHead: p.headSha } : null;
}

/** The newest relay run started from here on this PR, if any. */
const relayRun = (p) => relayRunOf(state.runs, p.url);
/** relay has run once its labels are on the PR, or a run started here finished before GitHub caught up. */
const relayRan = (p) => stageOf(p).relayRan || relayRun(p)?.status === 'done';

const matches = (p) => {
  const q = state.filter.trim().toLowerCase();
  return !q || [p.title, p.repo, `#${p.number}`, stageOf(p).key, ...blockerLabels(p), ...(p.autoMerge ? ['auto-merge'] : []), ...p.labels, ...p.waitingOn].some((s) => s.toLowerCase().includes(q));
};

/** The columns, each with its cards in order, and the flat order the keys walk. */
function visible() {
  const open = state.prs.filter((p) => isShown(p) && matches(p));
  const stacks = findStacks(state.prs);
  if (state.group) return grouped(open, stacks);
  const cols = STAGES.map(([key, label, rule]) => {
    // Newest activity first; a card from a stack sits with the rest of its stack when three or more land here.
    const cards = open.filter((p) => stageOf(p).key === key).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const ordered = columnOrder(cards, stacks);
    // rows is the draw order, which is the order j and k walk; cards keeps the newest-first sort.
    const rows = ordered.filter((it) => !it.ladder);
    const shown = state.expanded.has(key) ? cards.length : SHOW;
    return { key, label, rule, cards, ordered, rows, shown };
  });
  const all = cols.flatMap((c) => c.rows);
  return { cols, all, stacks, open };
}

/**
 * Grouped by stack: the same columns, cut into one row per stack plus one for the rest. A column's
 * rows run down the lanes in order, skipping folded and hidden ones, so j and k walk what's drawn.
 */
function grouped(open, stacks) {
  const newest = [...open].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const lanes = swimlanes(newest, stacks, (p) => stageOf(p).key);
  const shownLanes = lanes.filter((l) => !state.hidden.has(l.id));
  const cols = STAGES.map(([key, label, rule]) => {
    const cards = shownLanes.flatMap((l) => l.cells[key] ?? []);
    const rows = shownLanes.filter((l) => !state.folded.has(l.id)).flatMap((l) => l.cells[key] ?? []);
    return { key, label, rule, cards, ordered: rows, rows, shown: Infinity };
  });
  return { cols, all: cols.flatMap((c) => c.rows), stacks, open, lanes };
}

/** One pip per layer of a stack, coloured by its stage; layers not on the board stay hollow. */
function pips(s, stacks) {
  const byIndex = new Map(state.prs.filter((p) => stacks.get(p.url)?.id === s.id).map((p) => [stacks.get(p.url).index, p]));
  return Array.from({ length: s.size }, (_, i) => {
    const p = byIndex.get(i);
    return `<i class="pip s-${p ? stageOf(p).key : 'hunt'}${p ? ' full' : ''}" title="${p ? esc(`${i + 1}/${s.size} ${STAGES.find(([k]) => k === stageOf(p).key)?.[1] ?? ''}: #${p.number} ${p.title}`) : `${i + 1}/${s.size} not on the board`}"></i>`;
  }).join('');
}

/** A lane's name: the repo and the numbers of its PRs on the board, and the bottom one's title. */
function laneName(l) {
  if (!l.stack) return { short: 'Unstacked', title: 'PRs in no stack' };
  const repo = l.cards[0].repo.split('/')[1];
  const nums = l.cards.map((p) => p.number);
  const short = `${repo} #${nums.length > 2 ? `${nums[0]}…#${nums.at(-1)}` : nums.join(', #')}`;
  return { short, title: l.cards[0].title };
}

/** Pick which stacks show: a chip per lane, on or off. */
function laneBar(lanes, stacks) {
  const chips = lanes
    .map((l) => {
      const n = laneName(l);
      const on = !state.hidden.has(l.id);
      return `<button class="chip${on ? ' on' : ''}" data-lane-show="${esc(l.id)}" aria-pressed="${on}" title="${esc(`${on ? 'Hide' : 'Show'} ${n.short}: ${n.title}`)}">${l.stack ? `<span class="pips">${pips(l.stack, stacks)}</span>` : ''}${esc(n.short)}<span class="n">${l.cards.length}</span></button>`;
    })
    .join('');
  const some = lanes.some((l) => state.hidden.has(l.id));
  return `<div class="lanebar"><span class="lbl">Stacks</span>${chips}${some ? '<button class="ghost all" data-lanes-all>Show all</button>' : ''}</div>`;
}
function renderGrouped(v) {
  const heads = v.cols.map((c) => `<div class="col s-${c.key} gh"><div class="colh"><div class="t"><i></i>${esc(c.label)}<span class="n">${c.cards.length}</span></div><div class="d" title="${esc(c.rule)}">${esc(c.rule)}</div></div></div>`).join('');
  const lanes = v.lanes
    .filter((l) => !state.hidden.has(l.id))
    .map((l) => {
      const n = laneName(l);
      const folded = state.folded.has(l.id);
      const head = `<div class="laneh${folded ? ' folded' : ''}" data-lane="${esc(l.id)}">
        <button class="fold" data-lane-fold="${esc(l.id)}" aria-expanded="${!folded}" title="${folded ? 'Unfold' : 'Fold'} this row (c)"><i class="chev"></i><b>${esc(n.short)}</b><span class="n">${l.cards.length}</span></button>
        ${l.stack ? `<span class="pips" title="stack of ${l.stack.size}, bottom first">${pips(l.stack, v.stacks)}</span>` : ''}
        <span class="lt" title="${esc(n.title)}">${l.stack ? esc(n.title) : ''}</span>
        <button class="ghost hide" data-lane-show="${esc(l.id)}" title="Hide this row; Stacks above brings it back">Hide</button>
      </div>`;
      if (folded) return head;
      const cells = v.cols.map((c) => `<div class="cell s-${c.key}" data-col="${c.key}">${(l.cells[c.key] ?? []).map((p) => card(p, v.stacks.get(p.url))).join('')}</div>`).join('');
      return head + cells;
    })
    .join('');
  const none = v.lanes.length ? '' : '<div class="empty">nothing here</div>';
  return `<div class="cols grouped" style="--lanes:${v.cols.length}"><div class="swim-wrap">${laneBar(v.lanes, v.stacks)}<div class="swim">${heads}${lanes}</div>${none}</div>${doneCol()}</div>`;
}

function toggleGroup() {
  state.group = !state.group;
  store('boardGroup', state.group);
  say(state.group ? 'Grouped by stack · c folds the selected row · g to ungroup' : 'Ungrouped');
}

function toggleDrafts() {
  state.hideDrafts = !state.hideDrafts;
  store('boardHideDrafts', state.hideDrafts);
  // The footer counts the hidden drafts, so clear any older message off it.
  say('');
}

function toggleSet(set, key, id) {
  set.has(id) ? set.delete(id) : set.add(id);
  store(key, [...set]);
  render();
}

/** Fold or unfold the row the selected card sits in. */
function foldCurrent() {
  if (!state.group) return say('c folds a stack row; press g to group by stack first');
  const p = current();
  const stacks = findStacks(state.prs);
  const id = p ? (stacks.get(p.url)?.id ?? LOOSE) : null;
  if (!id) return;
  toggleSet(state.folded, 'boardFolded', id);
}

/** The one-line status under a title: a run in flight, else the stage's short reason. */
function note(p) {
  const run = state.runs.find((r) => r.prUrl === p.url && r.status === 'running');
  const live = state.live[p.url];
  if (live) return { busy: true, text: `review ${live.done}/${live.total}${live.left > 5 ? ` · ~${mins(live.left)} left` : ''}` };
  if (state.reviewing.has(p.url)) return { busy: true, text: 'review starting' };
  if (run) return { busy: true, text: run.action === 'relay' && relayStep(run) ? `${run.label} · ${relayStep(run)}` : `${run.label.replace(/\?$/, '').toLowerCase()} running` };
  const wr = watchRun(p);
  if (wr) return { busy: true, text: `relay watch · ${relayStep(wr) || 'running'}` };
  const s = stageOf(p);
  const bits = [];
  // Blocked cards name their reasons in a badge at the top right, so the note says nothing about them.
  if (s.key === 'hunt') bits.push(s.stalePass ? 'pass on an older head' : 'no bug pass');
  else if (s.key === 'out') bits.push(`on ${p.waitingOn.join(', ')}`, ...(p.ci === 'pending' ? ['CI running'] : []));
  // Asked but still on you: say what's holding it, so it doesn't read like Out for review.
  else if (s.key === 'waiting') bits.push(p.isDraft ? 'draft' : !p.waitingOn.length ? 'nobody asked' : p.labels.includes('relay:needs-human') ? 'ready to test' : 'relay not passed');
  else if (s.key === 'ship') bits.push('approved');
  if (s.findings) bits.push(plural(s.findings, 'finding'));
  if (s.risk) bits.push(`${s.risk} risk`);
  if (relayRun(p)?.status === 'failed') bits.push('relay failed');
  return { busy: false, text: bits.join(' · ') };
}

const PRIMARY = {
  merge: ['Merge on GitHub', 'o', () => openGitHub()],
  unblock: ['Open on GitHub', 'o', () => openGitHub()],
  hunt: ['Run review', '⇧R', () => review()],
  nudge: ['Ask on GitHub', 'o', () => openGitHub()],
  await: ['Open on GitHub', 'o', () => openGitHub()],
};

function card(p, stack) {
  const s = stageOf(p);
  const n = note(p);
  const selected = p.url === state.selected;
  const primary = PRIMARY[s.next] ?? PRIMARY.nudge;
  const rr = relayRun(p);
  const ask = state.relayWatch && state.relayAsks[p.url];
  const wr = watchRun(p);
  const paused = state.watch.paused ? ' relay watch is paused, so it waits for a resume.' : '';
  const relay = !state.relay
    ? ''
    : wr
      ? `<button data-do="relay" class="relay" disabled title="${esc(`relay watch has been running since ${new Date(wr.startedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`)}"><span><i class="spin"></i>relay watch · ${esc(relayStep(wr) || 'running')}</span></button>`
    : ask
      ? ask.pending
        ? `<button data-do="relay" class="relay" disabled title="${esc(`Posted at ${new Date(ask.pending.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. relay watch starts it at its next look.${paused}`)}"><span>Asked: ${esc(ask.pending.body)}</span></button>`
        : `<button data-do="relay" class="relay" title="${esc(`Posts "${ask.next}" on the PR for relay watch: ${ask.next === 'relay continue' ? 'it goes on from where it stopped' : 'its whole pipeline, from the review loop'}.${paused}`)}">${ask.next === 'relay continue' ? 'Ask relay to go on' : 'Ask relay to run'}<kbd>⇧L</kbd></button>`
    : rr?.status === 'running'
      ? `<button data-do="relay" class="relay" disabled><span><i class="spin"></i>${esc(rr.label)} · ${esc(relayStep(rr) || 'running')}</span></button>`
      : `<button data-do="relay" class="relay" title="${esc(relayEnd(rr).text || "relay's whole pipeline: review loop, security, e2e, describe, status")}">${relayRan(p) ? 'Run relay again' : 'Relay ready'}<kbd>⇧L</kbd></button>`;
  const open = selected
    ? `<div class="why">${esc(s.why)}</div>
       <div class="acts">
         <button data-do="primary" class="primary">${esc(primary[0])}<kbd>${esc(primary[1])}</kbd></button>
         ${relay}
         <div class="row2"><button data-do="page">PR page <kbd>↵</kbd></button>${s.next !== 'hunt' ? '<button data-do="review">Review <kbd>⇧R</kbd></button>' : ''}<button data-do="aside">Aside <kbd>x</kbd></button>${primary[1] !== 'o' ? '<button data-do="github">GitHub <kbd>o</kbd></button>' : ''}</div>
       </div>`
    : '';
  return `<div class="card${p.isDraft ? ' draft' : ''}${p.autoMerge ? ' auto' : ''}" role="option" data-url="${esc(p.url)}" aria-selected="${selected}">
    <div class="m1">${p.isDraft ? '<span class="tag draft-tag">Draft</span>' : ''}<span class="ref mono">${esc(p.repo.split('/')[1])}#${p.number}</span>${stack ? `<span class="stk mono" title="stack of ${stack.size}, bottom first">${stack.index + 1}/${stack.size}</span>` : ''}${p.autoMerge ? '<span class="auto-tag" title="GitHub auto-merge is on: it merges by itself once checks and reviews allow">auto-merge</span>' : ''}${blockers(s.blockers ?? [])}</div>
    <div class="ttl" title="${esc(p.title)}">${esc(p.title)}</div>
    <div class="m2"><span class="note${n.busy ? ' busy' : ''}">${n.busy ? '<i class="spin"></i>' : ''}${esc(n.text)}</span><i class="ci ${p.ci ?? ''}" title="CI ${p.ci ?? 'none'}"></i><span class="ag" title="updated ${new Date(p.updatedAt).toLocaleString()}">${age(p.updatedAt)}</span></div>
    ${open}
  </div>`;
}

function ladder(s, rows, stacks) {
  return `<div class="ladder"><span>Stack of ${s.size}</span><span class="pips">${pips(s, stacks)}</span><span class="n">${rows.length} here</span></div>`;
}

/** The Done lane, right of Ship: your PRs merged today, newest first. Its cards open on GitHub and sit outside the keys' walk. */
function doneCol() {
  const q = state.filter.trim().toLowerCase();
  const all = state.merged ? mergedToday(state.merged) : [];
  const today = all.filter((m) => !q || [m.title, m.repo, `#${m.number}`, 'done'].some((s) => s.toLowerCase().includes(q)));
  // A failed refresh keeps the last good list, with the error on the header; never a confident 0 before the first answer.
  const stale = state.mergedError ? `Couldn't refresh from GitHub: ${state.mergedError}` : '';
  const n = state.merged ? today.length : '–';
  const head = `<button class="colh fold" data-done-fold title="${esc([state.doneOpen ? 'Fold Done (d)' : 'Show Done (d)', stale].filter(Boolean).join('\n'))}"><span class="t"><i></i>Done<span class="n">${n}${stale ? ' ⚠' : ''}</span></span>${state.doneOpen ? '<span class="d">merged today, clears at midnight</span>' : ''}</button>`;
  if (!state.doneOpen) return `<div class="col s-done folded" data-col="done">${head}</div>`;
  const empty = !state.merged ? (stale ? "couldn't check GitHub" : 'checking GitHub…') : all.length ? 'nothing here' : 'nothing merged yet today';
  const body =
    today
      .map(
        (m) => `<div class="card done-card" data-done-url="${esc(m.url)}" title="Open on GitHub">
    <div class="m1"><span class="ref mono">${esc(m.repo.split('/')[1])}#${m.number}</span></div>
    <div class="ttl">${esc(m.title)}</div>
    <div class="m2"><span class="note">merged</span><span class="ag" title="merged ${new Date(m.mergedAt).toLocaleString()}">${age(m.mergedAt)}</span></div>
  </div>`,
      )
      .join('') || `<div class="empty">${empty}</div>`;
  return `<div class="col s-done" data-col="done">${head}${body}</div>`;
}

function toggleDone() {
  state.doneOpen = !state.doneOpen;
  try {
    localStorage.setItem('boardDone', state.doneOpen ? 'open' : 'folded');
  } catch {}
  render();
}

const reveal = revealer(() => $('#board'));

function renderBoard(v) {
  const main = $('#board');
  if (state.error && !state.prs.length) {
    main.innerHTML = `<div class="empty">Couldn't load your PRs<br><pre>${esc(state.error)}</pre><div>Press <kbd>r</kbd> to try again.</div></div>`;
    return;
  }
  if (state.loading && !state.prs.length) {
    main.innerHTML = `<div class="empty">Loading your PRs…</div>`;
    return;
  }
  $('#group').setAttribute('aria-pressed', state.group);
  $('#drafts').setAttribute('aria-pressed', state.hideDrafts);
  if (state.group) {
    redraw(main, renderGrouped(v), '.card[data-url]');
    return reveal.show();
  }
  redraw(
    main,
    `<div class="cols">${v.cols
    .map((c) => {
      let count = 0;
      const items = [];
      for (const it of c.ordered) {
        if (it.ladder) {
          if (count < c.shown) items.push(ladder(it.ladder, it.rows, v.stacks));
          continue;
        }
        if (count++ >= c.shown) break;
        items.push(card(it, v.stacks.get(it.url)));
      }
      const hidden = c.cards.length - Math.min(c.cards.length, c.shown);
      const more = hidden ? `<button class="more" data-more="${c.key}"><kbd>→</kbd>${hidden} more</button>` : state.expanded.has(c.key) && c.cards.length > SHOW ? `<button class="more" data-more="${c.key}"><kbd>←</kbd>fewer</button>` : '';
      return `<div class="col s-${c.key}" data-col="${c.key}"><div class="colh"><div class="t"><i></i>${esc(c.label)}<span class="n">${c.cards.length}</span></div><div class="d" title="${esc(c.rule)}">${esc(c.rule)}</div></div>${items.join('') || '<div class="empty">nothing here</div>'}${more}</div>`;
    })
    .join('')}${doneCol()}</div>`,
    '.card[data-url]',
  );
  reveal.show();
}

const current = () => visible().all.find((p) => p.url === state.selected);

const KEYS = [
  [['j', '↓'], 'Next card in the column'],
  [['k', '↑'], 'Previous card'],
  [['l', '→'], 'Next column'],
  [['h', '←'], 'Previous column'],
  [['↵'], 'Open the PR page (a click selects, a second click opens)'],
  [['o'], 'Open the PR on GitHub, which is where merging happens'],
  [['⇧R'], 'Run review on the PR'],
  [['⇧L'], "Run relay's whole pipeline on the PR, or with relay.watch ask relay watch to with a comment"],
  [['x'], 'Set the PR aside until it changes'],
  [['u'], 'Undo the last set aside'],
  [['/'], 'Filter by title, repo, #number, stage, label or reviewer (auto-merge finds those set to merge)'],
  [['esc'], 'Clear the filter'],
  [['v', 'm'], 'The same PRs as a list, on My PRs'],
  [['q'], 'Go to the review queue'],
  [['d'], 'Fold or show Done, your PRs merged today'],
  [['g'], 'Group by stack: a row per stack across the lanes, the rest under Unstacked'],
  [['s'], 'Hide or show your drafts'],
  [['c'], "Fold or unfold the selected card's row, when grouped"],
  [['t'], 'Switch between dark and light'],
  [['r'], 'Refresh from GitHub'],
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
  const keys = [...KEYS.slice(0, 7), ...state.actions.map((a) => [[`⇧${a.key.toUpperCase()}`], `${a.label.replace(/\?$/, '')} (runs ${a.command[0]} on the PR)`]), ...KEYS.slice(7)];
  el.innerHTML = `<div class="panel"><h2>Keyboard shortcuts</h2><dl>${keys.map(([k, what]) => `<dt>${k.map((x) => `<kbd>${esc(x)}</kbd>`).join('<span class="or">or</span>')}</dt><dd>${esc(what)}</dd>`).join('')}</dl></div>`;
}

function render() {
  let v = visible();
  state.selected = keepSelection(v.cols, state.selected, state.place);
  const at = where(v);
  // A refresh can push the selected card below the fold; open the column so it stays in view.
  if (at.found && at.i >= v.cols[at.c].shown) state.expanded.add(v.cols[at.c].key), (v = visible());
  state.place = at.found ? { col: v.cols[at.c].key, i: at.i } : null;
  const open = state.prs.filter((p) => !isAside(p));
  $('#count').textContent = state.loading && !state.prs.length ? '–' : open.length;
  document.title = open.length ? `(${open.length}) Board` : 'Board';
  const when = state.fetchedAt ? new Date(state.fetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  const stale = state.error && state.prs.length;
  $('#fetched').textContent = state.loading ? 'Refreshing…' : stale ? `Couldn't refresh, showing ${when}` : when ? `${state.watching ? 'Live, updated' : 'Updated'} ${when}` : '';
  $('#fetched').title = stale ? state.error : state.watching ? 'Watching GitHub every 15 seconds' : state.pausedUntil ? `GitHub is slow or low on points, so the next look is at ${new Date(state.pausedUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '';
  $('#fetched').classList.toggle('stale', !!stale);
  $('#theme').textContent = state.theme === 'dark' ? 'Light' : 'Dark';
  // These sit above the lanes, so they count the cards the lanes can show.
  const shown = open.filter(isShown);
  const needs = shown.filter((p) => NEEDS_YOU.includes(stageOf(p).key)).length;
  $('#needs').innerHTML = `<span><b>${needs}</b>need you</span>${v.cols.filter((c) => NEEDS_YOU.includes(c.key)).map((c) => `<span class="s-${c.key}" title="${esc(c.label)}"><i></i><b>${shown.filter((p) => stageOf(p).key === c.key).length}</b></span>`).join('')}`;
  renderBoard(v);
  const drafts = open.filter((p) => p.isDraft).length;
  $('#status').textContent = state.status || (state.prs.length ? `${plural(open.length, 'open PR')}${drafts ? (state.hideDrafts ? `, ${plural(drafts, 'draft')} hidden` : `, ${drafts} of them ${drafts === 1 ? 'a draft' : 'drafts'}`) : ''} · cards don't drag, GitHub sets the stage` : '');
  const footer = [['h j k l', 'move'], ['↵', 'open'], ['o', 'github'], ['⇧R', 'review'], ['x', 'aside'], ['/', 'filter'], ['g', 'stacks'], ['s', 'drafts'], ['v', 'list'], ['?', 'keys']];
  $('#keys').innerHTML = footer.map(([k, t]) => `<span><kbd>${esc(k)}</kbd>${esc(t)}</span>`).join('');
  renderHelp();
}

const say = (msg) => ((state.status = msg), render());

const apply = (res) => Object.assign(state, { prs: res.prs, stages: res.stages ?? {}, merged: res.merged ?? state.merged, mergedError: res.mergedError ?? null, aside: res.aside ?? {}, actions: res.actions ?? [], reviewedLabel: res.reviewedLabel ?? null, boardReview: res.boardReview ?? [], relay: !!res.relay, relayWatch: !!res.relayWatch, relayAsks: res.relayAsks ?? {}, live: res.live ?? state.live, fetchedAt: res.fetchedAt, error: res.error ?? null });

async function load() {
  state.loading = true;
  render();
  try {
    if (!state.prs.length) apply(await fetch('/api/mine?cached=1').then((r) => r.json())), render();
    const res = await fetch('/api/mine?merged=1').then((r) => r.json());
    if (res.prs) apply(res);
    else state.error = res.error;
  } catch (e) {
    state.error = e.message;
  }
  state.loading = false;
  render();
}

// The server looks at GitHub every few seconds while this page is open and visible, and says when one of your PRs changed.
// It has already refetched by then, so the page reads the cache. A hidden tab lets go, so it holds no connection and costs no points.
let events = null;
function watchMine() {
  if (events || document.hidden) return;
  events = new EventSource('/api/mine/events');
  let opened = false;
  // Changes while the line was down (a restart, a hidden tab) sent nothing, so a reconnect catches up first.
  events.onopen = () => (opened ? load() : (opened = true));
  events.onerror = () => ((state.watching = false), render());
  const live = (on, until = null) => ((state.watching = on), (state.pausedUntil = until), render());
  events.addEventListener('live', () => live(true));
  events.addEventListener('paused', (e) => live(false, JSON.parse(e.data).until));
  events.addEventListener('mine', async () => {
    const res = await fetch('/api/mine?cached=1').then((r) => r.json()).catch(() => null);
    if (res?.prs) apply(res), live(true);
  });
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return watchMine(), state.fetchedAt && Date.now() - Date.parse(state.fetchedAt) > 15_000 && load();
  events?.close();
  events = null;
  state.watching = false;
});

async function pollRuns() {
  const had = state.runs.some((r) => r.status === 'running') || state.reviewing.size || Object.keys(state.live).length;
  const wasRunning = new Set(state.runs.filter((r) => r.status === 'running').map((r) => `${r.prUrl} ${r.action}`));
  state.runs = await fetch('/api/runs').then((r) => r.json()).catch(() => state.runs);
  // relay labels the PR as it goes, so a relay run that just ended means the stages need asking again.
  if (state.runs.some((r) => r.action === 'relay' && r.status !== 'running' && wasRunning.has(`${r.prUrl} relay`))) return load();
  // relay watch's runs, every 10 seconds: one that just ended has labelled the PR, so ask for the stages again.
  if (state.relayWatch && Date.now() - state.watchAt > 10_000) {
    state.watchAt = Date.now();
    const before = Object.keys(state.watch.runs);
    state.watch = await fetch('/api/relay/watch').then((r) => (r.ok ? r.json() : state.watch)).catch(() => state.watch);
    if (before.some((u) => !state.watch.runs[u])) return load();
    if (before.length || Object.keys(state.watch.runs).length) render();
  }
  const live = await fetch('/api/live').then((r) => (r.ok ? r.json() : {})).catch(() => state.live);
  // A review that just finished may have moved its PR to another column, so ask for the stages again.
  const finished = Object.keys(state.live).some((u) => !live[u]);
  state.live = live;
  for (const u of Object.keys(state.live)) state.reviewing.delete(u);
  if (finished) return load();
  if (had || state.runs.some((r) => r.status === 'running') || Object.keys(state.live).length) render();
}

/** Where the selected card is: its column and index in it. */
function where(v) {
  for (let c = 0; c < v.cols.length; c++) {
    const i = v.cols[c].rows.findIndex((p) => p.url === state.selected);
    if (i >= 0) return { c, i, found: true };
  }
  return { c: 0, i: 0, found: false };
}

function moveRow(delta) {
  const v = visible();
  const { c, i } = where(v);
  const rows = v.cols[c].rows;
  const n = Math.max(0, Math.min(rows.length - 1, i + delta));
  const next = rows[n];
  if (!next) return;
  if (n >= v.cols[c].shown) state.expanded.add(v.cols[c].key);
  state.selected = next.url;
  render();
}

function moveCol(delta) {
  const v = visible();
  const { c, i } = where(v);
  // Skip empty columns and land on the card level with this one on screen; cards differ in height
  // and an open card is taller, so the same index can sit far above or below.
  const box = $('#board .card[aria-selected="true"]')?.getBoundingClientRect();
  for (let n = c + delta; n >= 0 && n < v.cols.length; n += delta) {
    const rows = v.cols[n].rows;
    if (!rows.length) continue;
    const drawn = [...document.querySelectorAll(`#board [data-col="${v.cols[n].key}"] .card[data-url]`)];
    const k = box ? nearestTo((box.top + box.bottom) / 2, drawn.map((el) => [el.getBoundingClientRect().top, el.getBoundingClientRect().bottom])) : -1;
    state.selected = k >= 0 ? drawn[k].dataset.url : rows[Math.min(i, rows.length - 1, v.cols[n].shown - 1)].url;
    return render();
  }
}

function openPage(p = current()) {
  if (!p) return;
  sessionStorage.setItem('mineSelected', p.url);
  sessionStorage.setItem('order', JSON.stringify(visible().all.map((x) => x.url)));
  sessionStorage.setItem('back', '/board');
  location.href = `/pr/${p.repo}/${p.number}`;
}

function openGitHub(p = current()) {
  if (!p) return;
  openLink(p.url);
  say(`Opened #${p.number} on GitHub`);
}

async function setAside(p = current()) {
  if (!p) return;
  const { all } = visible();
  const i = all.indexOf(p);
  state.aside[p.url] = p.updatedAt;
  state.history.push(p);
  state.selected = all[i + 1]?.url ?? all[i - 1]?.url ?? null;
  say(`Set aside #${p.number} until it changes · u to undo · it's on the list under h`);
  await post('/api/mine/aside', { url: p.url, updatedAt: p.updatedAt });
}

async function undo() {
  const p = state.history.pop();
  if (!p) return say('Nothing to undo');
  delete state.aside[p.url];
  state.selected = p.url;
  say(`#${p.number} is back on the board`);
  await post('/api/mine/aside', { url: p.url, updatedAt: null });
}

async function runAction(a, p = current()) {
  if (!p) return;
  const res = await post('/api/action', { key: a.key, url: p.url });
  say(res.error ?? `${a.label.replace(/\?$/, '')} started on #${p.number} · runs in the background`);
  pollRuns();
}

async function relay(p = current()) {
  if (!p || !state.relay) return;
  if (state.relayWatch) {
    if (state.relayAsks[p.url]?.pending) return;
    const res = await post('/api/relay', { url: p.url });
    if (res.asked) state.relayAsks[p.url] = { ...state.relayAsks[p.url], pending: res.asked };
    return say(res.error ?? `Posted "${res.asked.body}" on #${p.number} · relay watch starts it at its next look`);
  }
  if (relayRun(p)?.status === 'running') return;
  const again = relayRan(p);
  const res = await post('/api/relay', { url: p.url });
  say(res.error ?? `relay ${again ? 'started again' : 'started'} on #${p.number} · it pushes fixes and comments on the PR as it goes`);
  pollRuns();
}

async function review(p = current()) {
  if (!p) return;
  state.reviewing.add(p.url);
  say(`Review started on #${p.number} · runs in the background`);
  // Your config's boardReview, like your bug hunt, runs on its own; without it this is the usual review.
  const res = await post('/api/review', { url: p.url, only: state.boardReview });
  if (res.error) state.reviewing.delete(p.url), say(res.error);
}

function setTheme(theme) {
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem('theme', theme);
  } catch {}
  render();
}

function onKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (state.help) {
    if (e.key === 'Escape' || e.key === '?') (e.preventDefault(), (state.help = false), renderHelp());
    return;
  }
  const search = $('#search');
  if (document.activeElement === search) {
    if (e.key === 'Escape') (search.value = ''), (state.filter = ''), search.blur(), render();
    if (e.key === 'Enter' || e.key === 'ArrowDown') search.blur();
    return;
  }
  if (document.activeElement?.tagName === 'BUTTON' && (e.key === 'Enter' || e.key === ' ')) document.activeElement.blur();
  const action = state.actions.find((a) => a.key.toUpperCase() === e.key);
  if (action) return e.preventDefault(), runAction(action);
  const fn = {
    j: () => moveRow(1),
    ArrowDown: () => moveRow(1),
    k: () => moveRow(-1),
    ArrowUp: () => moveRow(-1),
    l: () => moveCol(1),
    ArrowRight: () => moveCol(1),
    h: () => moveCol(-1),
    ArrowLeft: () => moveCol(-1),
    Enter: () => openPage(),
    o: () => openGitHub(),
    R: () => review(),
    L: () => relay(),
    x: () => setAside(),
    u: () => undo(),
    r: () => load(),
    v: () => (location.href = '/mine'),
    m: () => (location.href = '/mine'),
    q: () => (location.href = '/queue'),
    d: () => toggleDone(),
    g: () => toggleGroup(),
    s: () => toggleDrafts(),
    c: () => foldCurrent(),
    t: () => setTheme(state.theme === 'dark' ? 'light' : 'dark'),
    Escape: () => state.filter && ((search.value = ''), (state.filter = ''), render()),
    '/': () => search.focus(),
    '?': () => ((state.help = true), renderHelp()),
  }[e.key];
  if (fn) (e.preventDefault(), fn());
}

document.addEventListener('keydown', (e) => reveal.by(() => onKey(e)));

$('#search').addEventListener('input', (e) => reveal.by(() => ((state.filter = e.target.value), render())));
$('#group').addEventListener('click', (e) => (e.currentTarget.blur(), toggleGroup()));
$('#drafts').addEventListener('click', (e) => (e.currentTarget.blur(), toggleDrafts()));
$('#theme').addEventListener('click', () => setTheme(state.theme === 'dark' ? 'light' : 'dark'));
$('#board').addEventListener('click', (e) => {
  const more = e.target.closest('[data-more]');
  if (more) {
    const key = more.dataset.more;
    state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key);
    return render();
  }
  if (e.target.closest('[data-done-fold]')) return toggleDone();
  const fold = e.target.closest('[data-lane-fold]');
  if (fold) return toggleSet(state.folded, 'boardFolded', fold.dataset.laneFold);
  const show = e.target.closest('[data-lane-show]');
  if (show) return toggleSet(state.hidden, 'boardHidden', show.dataset.laneShow);
  if (e.target.closest('[data-lanes-all]')) return state.hidden.clear(), store('boardHidden', []), render();
  const done = e.target.closest('[data-done-url]');
  if (done) return openLink(done.dataset.doneUrl);
  const c = e.target.closest('.card');
  if (!c) return;
  const p = state.prs.find((x) => x.url === c.dataset.url);
  const b = e.target.closest('[data-do]');
  if (b) {
    const s = stageOf(p);
    const run = { primary: () => (PRIMARY[s.next] ?? PRIMARY.nudge)[2](), page: () => openPage(p), review: () => review(p), relay: () => relay(p), aside: () => setAside(p), github: () => openGitHub(p) }[b.dataset.do];
    state.selected = p.url;
    return run?.();
  }
  // First click selects and opens the card up; a second click on it goes to the PR page.
  if (state.selected === p.url) return openPage(p);
  state.selected = p.url;
  render();
});

window.addEventListener('focus', () => state.fetchedAt && Date.now() - Date.parse(state.fetchedAt) > 60_000 && load());
setInterval(() => !state.loading && state.fetchedAt && Date.now() - Date.parse(state.fetchedAt) > 5 * 60_000 && load(), 60_000);
// Done is today's merges, so it empties at local midnight even if nothing else redraws the page.
let day = new Date().toDateString();
setInterval(() => day !== new Date().toDateString() && ((day = new Date().toDateString()), render()), 60_000);
setInterval(pollRuns, 3000);
const pending = sessionStorage.getItem('toast');
if (pending) sessionStorage.removeItem('toast'), (state.status = pending);
load();
pollRuns();
watchMine();

// Review-request notifications reach you from this page too, not only from the queue.
watchQueue();
