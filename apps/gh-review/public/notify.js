// Desktop notifications for new review requests, from any gh-review page that's open, not only the queue.
// The queue's Notify me button turns them on; the choice and what's been seen are shared through localStorage.

const stored = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const store = (k, v) => {
  try {
    localStorage.setItem(k, v);
  } catch {}
};

// Each request is keyed by when it was made, so being asked again on the same PR counts as new.
const requestKey = (p) => `${p.url} ${p.requestedAt}`;

const EVERY = 2 * 60_000;

/** Whether notifications are on: you asked for them and the browser lets this page show them. */
export const notifying = () => stored('notify') === '1' && typeof Notification !== 'undefined' && Notification.permission === 'granted';

/**
 * Review requests in a queue response that weren't in `seen` (null on the very first look, which only takes note).
 * Set aside and done PRs are left out, the way the queue hides them.
 */
export function freshRequests(res, seen) {
  const asked = res.prs.filter((p) => !p.imported);
  if (!seen) return { keys: asked.map(requestKey), fresh: [] };
  const old = new Set(seen);
  const skipped = res.skipped ?? {};
  const done = res.done ?? [];
  const hidden = (p) => (skipped[p.url] && skipped[p.url] >= p.updatedAt) || done.some((d) => d.pr.url === p.url && d.doneAt >= p.requestedAt);
  return { keys: asked.map(requestKey), fresh: asked.filter((p) => !old.has(requestKey(p)) && !hidden(p)) };
}

/** Takes note of a fresh queue response and shows one notification for anything new since the last one. */
export function noteQueue(res) {
  if (!res?.prs || res.error) return;
  store('notifyCheckedAt', String(Date.now()));
  const seen = stored('seenRequests');
  const { keys, fresh } = freshRequests(res, seen ? JSON.parse(seen) : null);
  store('seenRequests', JSON.stringify(keys));
  if (!fresh.length || !notifying()) return;
  const one = fresh.length === 1 ? fresh[0] : null;
  const n = new Notification(one ? `@${one.author} asked for your review` : `${fresh.length} new review requests`, {
    body: one ? `${one.repo.split('/')[1]}#${one.number} ${one.title}` : fresh.map((p) => `#${p.number} ${p.title}`).join('\n'),
    tag: 'gh-review',
    icon: '/favicon.svg',
  });
  n.onclick = () => {
    window.focus();
    location.href = `/pr/${fresh[0].repo}/${fresh[0].number}`;
    n.close();
  };
}

/**
 * Checks the queue every couple of minutes while notifications are on. With several gh-review tabs open, whichever
 * looked last counts for all of them, so GitHub is asked about as often as with one tab.
 */
export function watchQueue() {
  setInterval(async () => {
    if (!notifying() || Date.now() - Number(stored('notifyCheckedAt') ?? 0) < EVERY - 10_000) return;
    store('notifyCheckedAt', String(Date.now()));
    noteQueue(await fetch('/api/queue').then((r) => r.json()).catch(() => null));
  }, EVERY);
}
