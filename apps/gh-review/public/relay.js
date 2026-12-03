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

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The PR page's bar: one pill per stage, done, going, failed or still to come, and how the run ended. */
export function relayBar(run) {
  const p = run.progress;
  const going = run.status === 'running';
  const head = `<b>${esc(run.label)}</b><span class="rl-when">${going ? 'running' : run.status === 'done' ? 'finished' : 'failed'} · started ${new Date(run.startedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>`;
  // An older relay writes no progress: say it's running and leave the stages out.
  if (!p) return `${head}${going ? '' : `<span class="rl-note">${esc(run.tail ?? '')}</span>`}`;
  const pills = p.stages
    .map((s) => {
      // A stage that was going when the run died (killed, no end line) failed with it.
      const st = p.failedStage === s ? 'fail' : p.finished.includes(s) ? 'done' : p.current === s ? (going ? 'now' : 'fail') : 'todo';
      const mark = { fail: '✕', done: '✓', now: '<i class="spin"></i>', todo: '' }[st];
      return `<span class="rl-pill ${st}">${mark}${esc(name(s))}</span>`;
    })
    .join('<span class="rl-sep">›</span>');
  const end = p.end === 'stop' ? `Stopped: ${p.why ?? ''}` : p.end === 'fail' ? `Failed: ${p.error ?? ''}` : p.end === 'done' ? 'Done' : !going && run.status === 'failed' ? `Ended: ${(run.tail ?? '').split('\n').pop()}` : '';
  return `${head}<span class="rl-pills">${pills}</span>${end ? `<span class="rl-note" title="${esc(end)}">${esc(end)}</span>` : ''}`;
}
