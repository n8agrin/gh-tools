// The PR page's relay bar: where relay's pipeline is on this PR, polled while the page is open.
// Hidden when relay has never run on the PR from gh-review and relay watch has no run going on it.
import { relayBar, relayRunOf } from './relay.js';

const [, , owner, repo, number] = location.pathname.split('/');
const url = `https://github.com/${owner}/${repo}/pull/${number}`;
const bar = document.querySelector('#relaybar');

let timer;
let latest = 0;
async function poll() {
  clearTimeout(timer);
  // A slower, older answer mustn't draw over a newer one.
  const n = ++latest;
  const [runs, watch] = await Promise.all([fetch('/api/runs').then((r) => (r.ok ? r.json() : [])).catch(() => []), fetch('/api/relay/watch').then((r) => (r.ok ? r.json() : null)).catch(() => null)]);
  if (n !== latest) return;
  // A run relay watch has going on this PR comes first: it's the one moving the PR now.
  const w = watch?.runs?.[url];
  const run = w ? { label: 'relay watch', status: 'running', startedAt: w.started, progress: w.progress } : relayRunOf(runs, url);
  bar.hidden = !run;
  if (run) bar.innerHTML = relayBar(run);
  timer = setTimeout(poll, run?.status === 'running' ? 3000 : 15000);
}

// The run's output, under the bar, fetched again each time it opens. It sits outside the bar so a poll
// doesn't redraw it away.
const logBox = document.querySelector('#relaylog');
async function toggleLog() {
  if (!logBox.hidden) return void (logBox.hidden = true);
  logBox.hidden = false;
  const pre = logBox.querySelector('pre');
  pre.textContent = 'Loading…';
  const res = await fetch(`/api/runs/log?url=${encodeURIComponent(url)}&action=relay`)
    .then((r) => r.json())
    .catch((err) => ({ error: err.message }));
  logBox.querySelector('.rl-logpath').textContent = res.log ?? '';
  pre.textContent = res.error ? `Couldn't read the log: ${res.error}` : res.text || '(no output)';
  pre.scrollTop = pre.scrollHeight;
}
logBox.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) logBox.hidden = true;
});
bar.addEventListener('click', (e) => {
  if (e.target.closest('[data-log]')) toggleLog();
});

// A click on a stage runs just that stage again. relay posts to the PR, so it only starts on a click.
bar.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-rerun]');
  if (!b) return;
  b.disabled = true;
  const res = await fetch('/api/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, stage: b.dataset.rerun }) })
    .then((r) => r.json())
    .catch((err) => ({ error: err.message }));
  if (!res.error) return poll();
  // Say why on the bar itself; it stays until the next poll redraws the bar.
  b.disabled = false;
  bar.querySelector('.rl-err')?.remove();
  bar.insertAdjacentHTML('beforeend', '<span class="rl-err"></span>');
  bar.querySelector('.rl-err').textContent = res.error;
});
poll();
