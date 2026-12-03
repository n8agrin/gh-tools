// The PR page's relay bar: where relay's pipeline is on this PR, polled while the page is open.
// Hidden when relay has never run on the PR from gh-review.
import { relayBar, relayRunOf } from './relay.js';

const [, , owner, repo, number] = location.pathname.split('/');
const url = `https://github.com/${owner}/${repo}/pull/${number}`;
const bar = document.querySelector('#relaybar');

async function poll() {
  const runs = await fetch('/api/runs').then((r) => (r.ok ? r.json() : [])).catch(() => []);
  const run = relayRunOf(runs, url);
  bar.hidden = !run;
  if (run) bar.innerHTML = relayBar(run);
  setTimeout(poll, run?.status === 'running' ? 3000 : 15000);
}
poll();
