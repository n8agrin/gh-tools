// relay's progress, as the server reads it from a run's progress file (src/relay.ts). Shared by the
// board's cards and the PR page's relay bar.
export const STAGE = { loop: 'Review loop', security: 'Security', e2e: 'E2E', describe: 'Describe', status: 'Status' };
const name = (s) => STAGE[s] ?? s;

/** The newest relay run on a PR, from /api/runs. */
export const relayRunOf = (runs, url) => runs.find((r) => r.prUrl === url && r.action === 'relay');

/** A few words on where a running relay is, like "Security 2/5", or '' before relay says. */
export function relayStep(run) {
  const p = run?.progress;
  if (!p?.current) return '';
  const i = p.stages.indexOf(p.current);
  return i < 0 ? name(p.current) : `${name(p.current)} ${i + 1}/${p.stages.length}`;
}

const short = (sha) => String(sha ?? '').slice(0, 7);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// How a stage came out, from the receipt it left: clean is green, findings or stuck yellow, error red.
const OUTCOME = { clean: 'done', findings: 'warn', stuck: 'warn', error: 'fail', skipped: 'skip' };
const OUTCOME_WORD = { clean: 'clean', findings: 'found problems', stuck: 'stuck', error: "couldn't run", skipped: 'skipped' };

/**
 * The PR page's bar: one pill per stage, colored by how it came out, the one going, or still to come,
 * and how the run ended. With no run going, each pill is a button that runs that stage again.
 */
export function relayBar(run) {
  const p = run.progress;
  const going = run.status === 'running';
  const head = `<b>${esc(run.label)}</b><span class="rl-when">${going ? 'running' : run.status === 'done' ? 'finished' : 'failed'} · started ${new Date(run.startedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>`;
  // An older relay writes no progress: say it's running and leave the stages out.
  if (!p) return `${head}${going ? '' : `<span class="rl-note">${esc(run.tail ?? '')}</span>`}`;
  // A relay that reports each stage's outcome also has `relay run --only`; an older one would run everything.
  const rerun = !going && p.stages.length > 0;
  // A finished stage whose outcome is at a commit the PR has moved past (relay names it; older relays don't).
  const old = (s) => !!(p.finished.includes(s) && p.heads?.[s] && run.prHead && p.heads[s] !== run.prHead);
  const pills = p.stages
    .map((s) => {
      const outcome = p.outcomes?.[s];
      // A stage that was going when the run died (killed, no end line) failed with it.
      const st = p.failedStage === s ? 'fail' : p.finished.includes(s) ? OUTCOME[outcome] ?? 'done' : p.current === s ? (going ? 'now' : 'fail') : 'todo';
      const mark = { fail: '✕', warn: '!', done: '✓', skip: '–', now: '<i class="spin"></i>', todo: '' }[st];
      const said = st === 'fail' && !outcome ? 'failed' : OUTCOME_WORD[outcome] ?? (st === 'done' ? 'finished' : st === 'now' ? 'running' : 'not run yet');
      const at = old(s) ? ` at ${short(p.heads[s])}, not the head ${short(run.prHead)}` : '';
      const tip = `${name(s)}: ${said}${at}${rerun ? ` · click to run ${name(s)} again` : ''}`;
      const inner = `${mark}${esc(name(s))}`;
      const cls = `rl-pill ${st}${at ? ' old' : ''}`;
      return !rerun ? `<span class="${cls}" title="${esc(tip)}">${inner}</span>` : `<button type="button" class="${cls}" data-rerun="${esc(s)}" title="${esc(tip)}">${inner}</button>`;
    })
    .join('<span class="rl-sep">›</span>');
  // Status reads the other stages' receipts at the head, so once the head moves it can't go green
  // until they run again there.
  const moved = !going && p.stages.some(old) ? `Head moved to ${short(run.prHead)}: run the out-of-date stages, or relay again` : '';
  const end = moved || (p.end === 'stop' ? `Stopped: ${p.why ?? ''}` : p.end === 'fail' ? `Failed: ${p.error ?? ''}` : p.end === 'done' ? 'Done' : !going && run.status === 'failed' ? `Ended: ${(run.tail ?? '').split('\n').pop()}` : '');
  return `${head}<span class="rl-pills">${pills}</span>${end ? `<span class="rl-note" title="${esc(end)}">${esc(end)}</span>` : ''}`;
}
