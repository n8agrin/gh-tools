// The PR page's relay bar: where relay's pipeline is on this PR, polled while the page is open.
// Hidden when relay has never run on the PR from gh-review.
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
  const runs = await fetch('/api/runs').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  if (n !== latest) return;
  const run = relayRunOf(runs, url);
  bar.hidden = !run;
  if (run) bar.innerHTML = relayBar(run);
  timer = setTimeout(poll, run?.status === 'running' ? 3000 : 15000);
}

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
