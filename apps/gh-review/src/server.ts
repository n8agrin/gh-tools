// A small local server: serves the page, returns the queue, and does the two things a browser
// page can't do on its own, which are opening your browser and running Claude (actions and reviews).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { listRuns, loadActions, resumeRuns, runLog, startAction } from './actions';
import { askRelay, relayAsks, watchStatus, relayAutoLimits, relayPick, relayProgress, relayRuns, startRelay } from './relay';
import { ask, chatState, reset, stop } from './chat';
import { addImported, cachedMentions, saveMentions, getMeta, setMeta, cachePR, cachedMine, cachedPR, cachedQueue, patchQueuedPR, getMineAside, getMineDone, getOverrides, getSkipped, listDone, listImported, markDone, recordOutcome, calibration, agrees, rateFinding, findingRatings, findingStats, reviewSummaries, saveMine, saveQueue, setMineAside, setMineDone, typicalStepSeconds, liveReviews, markInterrupted, HOME, reviewHeads, saveReviewed, setOverride, setSkipped, unmarkDone, viewer } from './db';
import { findingsReview, loadFindings, saveFindings } from './findings';
import { createIssue, fetchComments, fetchDiff, fetchFile, fetchImported, fetchMerged, fetchMine, fetchPR, fetchPulse, fetchViewer, fetchMentions, fetchLabelsAndComment, markThreadRead, setLabel, reviewPayload, submitReview, fetchQueue, parsePRRef, type Merged, type MyPR } from './github';
import { CONFIG, configFile, EXAMPLE, expand, loadConfig, noCheckout, pageConfig } from './config';
import { allChecks, listReviews, optionalChecks, reviewRunning, run, startReview, stopReview } from './review';
import { sweepWorktrees } from './worktrees';
import { autoLimits, autoPick, headKey, noteHeads, startedOn } from './auto';
import { stagesFor } from './stage';
import { buildToday } from './today';
import { refuseForeign, refusePost } from './origin';
import { mergedFrom, unionMerged, Watcher } from './watch';
import { localSlot, releaseSlot, slotBlockers, takeSlot } from './local';
import { openCommand, sessionState, startTunnel, stopTunnel, tunnelRunning } from './session';

const PORT = Number(process.env.PORT ?? 4790);
/** A lane earns bulk approval at this agreement over at least this many PRs. Tune it to taste. */
const GATE = { agreement: 0.95, prs: 50 };
const PUBLIC = join(import.meta.dir, '..', 'public');

async function openInBrowser(url: string) {
  const { browser } = await loadConfig();
  const open = process.platform === 'darwin' ? 'open' : 'xdg-open';
  // If the browser from your config isn't there, the default browser is a fine fallback.
  if (browser && process.platform === 'darwin' && (await Bun.spawn(['open', '-a', browser, url]).exited) === 0) return;
  await Bun.spawn([open, url]).exited;
}

/** A findings run for a PR's review step, or null. The URL must be a PR link. */
function findingsRun(url: string, review: number, key: string) {
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(url) || !key) return null;
  const run = loadFindings(review, key);
  return run && listReviews(url).some((r) => r.id === review) ? run : null;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
/** Your login, from the last fetch of either list or, before any fetch, from GitHub. */
const me = async () => viewer() ?? (await fetchViewer());

/** The review queue, fresh from GitHub and saved, or the last good copy with the error when GitHub fails. */
async function freshQueue() {
  try {
    // The last fetch, less what you cleared since, so PRs that left your requests stay until you clear them.
    const doneAt = new Map(listDone().map((d) => [d.pr.url, d.doneAt]));
    const previous = (cachedQueue()?.prs ?? []).filter((p) => (doneAt.get(p.url) ?? '') < p.requestedAt);
    const q = await fetchQueue(listImported(), previous);
    saveQueue(q);
    saveReviewed(q.reviewed);
    return q;
  } catch (e) {
    const cached = cachedQueue();
    if (!cached) throw e;
    return { ...cached, error: (e as Error).message };
  }
}

/** The test-box settings for a PR's repo, or null when your config has none. */
async function sessionConfig(url: string) {
  const m = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/);
  return m ? ((await loadConfig()).sessions?.[m[1]] ?? null) : null;
}

/** A PR's test box, read fresh from GitHub: the label and the bot's newest comment. */
async function sessionInfo(url: string) {
  const cfg = await sessionConfig(url);
  if (!cfg) return { state: 'none', sandbox: null, appUrl: null, endsAt: null, tunnel: false };
  const { labels, comment } = await fetchLabelsAndComment(url, [cfg.up, cfg.ended]);
  const s = sessionState(cfg, labels.includes(cfg.label), comment);
  // A box that went away takes its tunnel with it.
  if (s.state !== 'ready') stopTunnel(url);
  return { ...s, tunnel: tunnelRunning(url, s.sandbox) };
}

/** Notifications that want you. A failure keeps the last good list, with the error. */
async function freshMentions() {
  try {
    const list = await fetchMentions();
    saveMentions(list);
    return { list, error: null };
  } catch (e) {
    return { list: cachedMentions(), error: `Notifications: ${(e as Error).message}` };
  }
}

// Your merged PRs for the board's Done lane: the last good answer (null until there is one), and why the latest fetch failed.
let merged: Merged[] | null = null;
let mergedError: string | null = null;
// Merges the board watcher saw before the merged search did.
let seenMerged: Merged[] = [];
async function freshMerged() {
  try {
    merged = unionMerged(await fetchMerged(), seenMerged);
    mergedError = null;
  } catch (e) {
    mergedError = (e as Error).message;
  }
}

/** Your own open PRs, the same way. */
// Why the latest fetch failed, so a page reading the cache after the watcher's refetch still sees it's stale.
let mineError: string | null = null;
async function freshMine() {
  try {
    const q = await fetchMine();
    saveMine(q);
    mineError = null;
    return q;
  } catch (e) {
    mineError = (e as Error).message;
    const cached = cachedMine();
    if (!cached) throw e;
    return { ...cached, error: mineError };
  }
}

// While a board is open: a cheap look every few seconds, and on any change a fresh My PRs for the pages to read from the cache.
const watcher = new Watcher(fetchPulse, async (_changed, pulse) => {
  seenMerged = unionMerged(mergedFrom(pulse.prs), seenMerged);
  if (merged) merged = unionMerged(merged, seenMerged);
  await freshMine();
});
const encoder = new TextEncoder();

/** A page's line to the watcher: an event each time your open PRs change, and a ping that keeps proxies from closing it. */
function mineEvents(req: Request) {
  let off = () => {};
  let ping: Timer | undefined;
  const close = () => (off(), clearInterval(ping));
  req.signal.addEventListener('abort', close);
  const stream = new ReadableStream({
    start(c) {
      const send = (s: string) => {
        try {
          c.enqueue(encoder.encode(s));
        } catch {
          close();
        }
      };
      send('retry: 5000\n\n');
      off = watcher.subscribe(({ type, ...data }) => send(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
      ping = setInterval(() => send(': ping\n\n'), 25_000);
    },
    cancel: close,
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
}

markInterrupted();
await resumeRuns();
// In the background: removing a big worktree takes a while, and the queue shouldn't wait on it.
loadConfig()
  .then((c) => sweepWorktrees(Object.values(c.checkouts ?? {}).map(expand).filter((d) => existsSync(d)), join(HOME, 'worktrees'), reviewRunning, (args, cwd) => run(args, cwd)))
  .catch((e) => console.error(`worktree sweep: ${(e as Error).message}`));

const server = Bun.serve({
  port: PORT,
  hostname: '127.0.0.1',
  idleTimeout: 60,
  async fetch(req, srv) {
    const { pathname } = new URL(req.url);
    try {
      if (pathname === '/api/mine/events') {
        // Another website could otherwise keep the watcher looking. The demo's fixture never changes, so it gets no stream.
        const refused = refuseForeign(req.headers);
        if (refused) return json({ error: refused }, 403);
        if (process.env.GH_REVIEW_MINE_FIXTURE) return new Response(null, { status: 204 });
        srv.timeout(req, 0);
        return mineEvents(req);
      }
      if (pathname === '/api/queue') {
        // ?cached=1 answers from the local copy so the page draws before GitHub replies.
        const extra = () => ({ skipped: getSkipped(), actions: loadedActions, done: listDone(), reviews: reviewSummaries(), live: liveReviews(), ...page });
        const [loadedActions, page] = await Promise.all([loadActions(), pageConfig()]);
        if (new URL(req.url).searchParams.has('cached')) return json({ ...(cachedQueue() ?? { prs: [], viewer: '', fetchedAt: null }), ...extra() });
        // GitHub failed (rate limit, expired login): freshQueue shows the last good list and says why it's stale.
        return json({ ...(await freshQueue()), ...extra() });
      }
      if (pathname === '/api/mine') {
        // Your own PRs, on their own page with their own cache and set-aside list. The board reads the same answer, plus a stage per PR.
        const extra = async (prs: MyPR[]) => {
          const page = await pageConfig();
          return { merged, mergedError, aside: getMineAside(), done: getMineDone(), actions: await loadActions(), reviews: reviewSummaries(), live: liveReviews(), stages: await stagesFor(prs), ...page, ...(page.relayWatch ? { relayAsks: relayAsks(prs) } : {}) };
        };
        if (new URL(req.url).searchParams.has('cached')) {
          const cached = cachedMine() ?? { prs: [], viewer: '', fetchedAt: null };
          return json({ ...cached, ...(mineError ? { error: mineError } : {}), ...(await extra(cached.prs)) });
        }
        // Only the board shows merged PRs, so only it pays for the search.
        const [q] = await Promise.all([freshMine(), new URL(req.url).searchParams.has('merged') ? freshMerged() : null]);
        return json({ ...q, ...(await extra(q.prs)) });
      }
      if (pathname === '/api/today') {
        // Both lists at once. ?cached=1 draws from the local copies before GitHub answers.
        const cached = new URL(req.url).searchParams.has('cached');
        const [queue, mine, mentions] = cached
          ? [cachedQueue() ?? { prs: [], viewer: '', fetchedAt: null }, cachedMine() ?? { prs: [], viewer: '', fetchedAt: null }, { list: cachedMentions(), error: null }]
          : await Promise.all([freshQueue(), freshMine(), freshMentions()]);
        const today = buildToday({
          viewer: queue.viewer || mine.viewer,
          // PRs that moved on without you wait in the queue for you to clear, not on Today.
          queue: queue.prs.filter((p) => !p.left),
          done: new Set(listDone().map((d) => d.pr.url)),
          skipped: getSkipped(),
          summaries: reviewSummaries(),
          mine: mine.prs,
          stages: await stagesFor(mine.prs),
          mineAside: getMineAside(),
          mineDone: getMineDone(),
          mentions: mentions.list,
        });
        const error = ('error' in queue && queue.error) || ('error' in mine && mine.error) || null;
        const times = [queue.fetchedAt, mine.fetchedAt].filter((t): t is string => !!t).sort();
        // Notifications failing (say, a gh login without the notifications scope) shouldn't make the PRs look stale.
        const { sessions = {}, local = {} } = await loadConfig();
        // Which repos get Test on Depot buttons, by the name and label your config gives them.
        const boxes = Object.fromEntries(Object.entries(sessions).map(([repo, c]) => [repo, { name: c.name ?? null, label: c.label }]));
        return json({ ...today, fetchedAt: times[0] ?? null, error, mentionsError: mentions.error, sessions: boxes, local: { repos: Object.keys(local), slot: localSlot() } });
      }
      if (pathname === '/api/session') {
        const url = new URL(req.url).searchParams.get('url') ?? '';
        return json(await sessionInfo(url));
      }
      if (pathname === '/api/findings') {
        const q = new URL(req.url).searchParams;
        const run = findingsRun(q.get('url') ?? '', Number(q.get('review')), q.get('key') ?? '');
        return json({ run });
      }
      if (pathname === '/api/calibration') {
        const rows = calibration().map((r) => ({ ...r, agrees: agrees(r.lane, r.outcome) }));
        return json({ rows, gate: GATE, findings: findingStats() });
      }
      if (pathname === '/api/ratings') return json(findingRatings(new URL(req.url).searchParams.get('url') ?? ''));
      // Progress only for each PR's relay run, which is the one the pages show; there's one row per PR and action.
      // A relay run also gets the PR's head as last fetched, so a stage done at an older commit shows as out of date.
      if (pathname === '/api/runs')
        return json(await Promise.all(listRuns().map(async (r) => (r.action === 'relay' ? { ...r, progress: await relayProgress(r), prHead: cachedPR(r.prUrl)?.headSha } : r))));
      if (pathname === '/api/relay/watch') {
        // The runs relay watch has going, from its own page, so the board can show them. Read only.
        const { relay } = await loadConfig();
        return json(relay?.watch ? await watchStatus(relay.watch) : { paused: false, looked: '', runs: {}, error: 'relay.watch is off' });
      }
      if (pathname === '/api/runs/log') {
        // Looked up by PR and action, never by path, so only a run's own log can be read.
        const q = new URL(req.url).searchParams;
        const run = listRuns().find((r) => r.prUrl === q.get('url') && r.action === (q.get('action') ?? 'relay'));
        return run ? json({ log: run.log, text: await runLog(run) }) : json({ error: 'no such run' }, 404);
      }
      if (pathname === '/api/live') return json(liveReviews());
      if (pathname === '/api/pr') {
        const pr = await fetchPR(new URL(req.url).searchParams.get('url') ?? '');
        // Your own PR gets the My PRs flavor of the page: no approve, and findings you can post.
        return json({ ...pr, mine: pr.author === (await me()), reviewedLabel: (await pageConfig()).reviewedLabel });
      }
      if (pathname === '/api/comments') return json(await fetchComments(new URL(req.url).searchParams.get('url') ?? ''));
      if (pathname === '/api/file') {
        const q = new URL(req.url).searchParams;
        return new Response(await fetchFile(q.get('url') ?? '', q.get('path') ?? '', q.get('sha') ?? ''), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      if (pathname === '/api/diff') return new Response(await fetchDiff(new URL(req.url).searchParams.get('url') ?? ''), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      if (pathname === '/api/reviews') {
        const prUrl = new URL(req.url).searchParams.get('url') ?? '';
        return json({ reviews: listReviews(prUrl), optional: await optionalChecks(), override: getOverrides()[prUrl] ?? null, typical: typicalStepSeconds(), checks: await allChecks() });
      }
      if (pathname === '/api/chat' && req.method === 'GET') return json(chatState(new URL(req.url).searchParams.get('url') ?? ''));
      if (req.method === 'POST') {
        const refused = refusePost(req.headers);
        if (refused) return json({ error: refused }, 403);
        const body = await req.json();
        if (pathname === '/api/done') {
          const pr = cachedQueue()?.prs.find((p) => p.url === body.url) ?? listDone().find((d) => d.pr.url === body.url)?.pr;
          if (body.done && !pr) return json({ error: 'unknown PR' }, 400);
          if (body.done) markDone(pr!);
          else unmarkDone(body.url);
          return json({ ok: true, done: listDone() });
        }
        if (pathname === '/api/import') {
          // Pulls in a PR nobody asked you on, like one that merged before you got to it.
          const url = parsePRRef(String(body.ref ?? ''), (await pageConfig()).defaultRepo);
          if (!url) return json({ error: 'Type a GitHub PR link, owner/repo#123, or a PR number once your config has a repo' }, 400);
          const at = new Date().toISOString();
          const viewer = cachedQueue()?.viewer ?? '';
          const [pr] = await fetchImported([{ url, at }], viewer);
          if (!pr) return json({ error: `Couldn't find ${url}` }, 404);
          addImported(url, at);
          cachePR(pr);
          return json({ pr });
        }
        if (pathname === '/api/session') {
          // Test boxes: start adds the PR's label, stop removes it, open reaches a box that's up.
          // Each one only after a click on Today.
          const url = String(body.url ?? '');
          const cfg = await sessionConfig(url);
          if (!cfg) return json({ error: 'No test box is set up for this repo. Add it under "sessions" in your config.' }, 400);
          if (body.do === 'start') await setLabel(url, cfg.label, true);
          else if (body.do === 'stop') stopTunnel(url), await setLabel(url, cfg.label, false);
          else if (body.do === 'open') {
            const info = await sessionInfo(url);
            if (info.state !== 'ready') return json({ error: "The box isn't up yet." }, 409);
            const checkout = (await loadConfig()).checkouts?.[url.split('/').slice(3, 5).join('/')];
            const cmd = info.sandbox ? openCommand(cfg, Number(url.split('/').at(-1)), info.sandbox) : null;
            if (cmd && !checkout) return json({ error: noCheckout(url.split('/').slice(3, 5).join('/')) }, 400);
            if (cmd && !tunnelRunning(url, info.sandbox)) {
              startTunnel(url, cmd, info.sandbox!, checkout!);
              // Give the tunnel a moment to bind before the browser asks for the page.
              await Bun.sleep(4000);
            }
            if (info.appUrl && /^https?:\/\//.test(info.appUrl)) await openInBrowser(info.appUrl);
          } else return json({ error: 'unknown session action' }, 400);
          return json(await sessionInfo(url));
        }
        if (pathname === '/api/local') {
          // Run locally: one PR at a time in the clone your config names. Only after a click on Today.
          if (body.do === 'release') return releaseSlot(), json({ slot: null });
          const m = String(body.url ?? '').match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/);
          const cfg = m && (await loadConfig()).local?.[m[1]];
          if (!m || !cfg) return json({ error: 'Run locally is not set up for this repo. Add it under "local" in your config.' }, 400);
          const { holder } = await slotBlockers(body.url, cfg);
          // Moving the slot stops another PR's server, so the page asks first.
          if (holder && !body.confirmed) return json({ confirm: `Move the local slot from ${holder.repo}#${holder.number}? Its server will stop.` });
          try {
            return json({ slot: { ...(await takeSlot({ url: body.url, repo: m[1], number: Number(m[2]) }, cfg)), running: true } });
          } catch (e) {
            return json({ error: (e as Error).message }, 400);
          }
        }
        if (pathname === '/api/mentions/read') {
          // Marks a notification read on GitHub, only after you open it or set it aside on Today. The page opens it.
          const m = cachedMentions().find((x) => x.id === String(body.id ?? ''));
          if (!m) return json({ error: 'unknown notification' }, 400);
          await markThreadRead(m.id);
          saveMentions(cachedMentions().filter((x) => x.id !== m.id));
          return json({ ok: true });
        }
        if (pathname === '/api/mine/aside') {
          setMineAside(body.url, body.updatedAt ?? null);
          return json({ ok: true });
        }
        if (pathname === '/api/mine/done') {
          // Local only: clears your own PR off My PRs until a new commit lands. Nothing goes to GitHub.
          setMineDone(String(body.url ?? ''), typeof body.headSha === 'string' ? body.headSha : null);
          return json({ ok: true });
        }
        if (pathname === '/api/findings/post') {
          // Posts only the findings you ticked, and only on your own PR. Nothing else here writes findings to GitHub.
          const ids: number[] = Array.isArray(body.ids) ? body.ids.map(Number) : [];
          if (!ids.length || ids.some((i) => !Number.isInteger(i))) return json({ error: 'Pick at least one finding to post.' }, 400);
          const run = findingsRun(String(body.url ?? ''), Number(body.review), String(body.key ?? ''));
          if (!run) return json({ error: "Couldn't find that run's findings." }, 404);
          const pr = await fetchPR(body.url);
          if (pr.author !== (await me())) return json({ error: 'Posting findings is only for your own PRs for now.' }, 403);
          const unknown = ids.filter((i) => !run.findings.some((f) => f.id === i));
          if (unknown.length) return json({ error: `Not in this run: ${unknown.join(', ')}` }, 400);
          const label = (await allChecks()).find((c) => c.key === run.key)?.label ?? run.key;
          const { body: text, comments } = findingsReview(run, ids, label);
          try {
            const res = await submitReview(body.url, reviewPayload('COMMENT', text, comments, run.headSha));
            run.posted.push({ url: res.url, at: new Date().toISOString(), ids });
            saveFindings(run);
          } catch (e) {
            return json({ error: (e as Error).message }, 400);
          }
          return json({ run });
        }
        if (pathname === '/api/followup') {
          // Files a follow-up issue in the PR's repo, only after you confirm the draft on the PR page.
          if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(body.url)) return json({ error: 'not a PR URL' }, 400);
          if (!String(body.title ?? '').trim()) return json({ error: 'Give the issue a title.' }, 400);
          try {
            return json(await createIssue(body.url, String(body.title), String(body.body ?? '')));
          } catch (e) {
            return json({ error: (e as Error).message }, 400);
          }
        }
        if (pathname === '/api/skip') {
          setSkipped(body.url, body.updatedAt ?? null);
          return json({ ok: true });
        }
        if (pathname === '/api/override') {
          if (body.color && !['green', 'yellow', 'red'].includes(body.color)) return json({ error: 'not a color' }, 400);
          setOverride(body.url, body.color ?? null);
          return json({ ok: true });
        }
        if (pathname === '/api/rate') {
          // Local only: your useful-or-noise call on a note, for the hit rates on /calibration.
          if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(body.url)) return json({ error: 'not a PR URL' }, 400);
          const rating = body.rating === 'useful' || body.rating === 'noise' ? body.rating : null;
          if (!body.key || !['check', 'taste', 'relay'].includes(body.source)) return json({ error: 'missing the note' }, 400);
          rateFinding(body.url, String(body.key), body.source, String(body.category || 'other'), rating);
          return json({ ok: true });
        }
        if (pathname === '/api/review/stop') return json({ stopped: stopReview(String(body.url ?? ''), body.key || undefined) });
        if (pathname === '/api/review') {
          if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(body.url)) return json({ error: 'not a PR URL' }, 400);
          return json({ id: await startReview(body.url, body.extras ?? [], body.only ?? [], body.from) });
        }
        if (pathname === '/api/submit') {
          // Your own review, sent only when you press Submit on the PR page.
          if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(body.url)) return json({ error: 'not a PR URL' }, 400);
          let payload;
          try {
            payload = reviewPayload(String(body.event), String(body.body ?? ''), body.comments ?? [], String(body.commitId ?? ''));
          } catch (e) {
            return json({ error: (e as Error).message }, 400);
          }
          const res = await submitReview(body.url, payload);
          recordOutcome(body.url, payload.commit_id, payload.event, payload.comments.length);
          // Move it to Done now instead of waiting for the next fetch to see the review.
          const review = ({ APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED' } as const)[payload.event as 'APPROVE'];
          const pr = cachedPR(body.url);
          const at = new Date().toISOString();
          if (review && pr) saveReviewed([{ pr: { ...pr, myReview: review }, review, at }]);
          // A comment-only review moves it out of the waiting list the same way, until someone asks you again.
          if (payload.event === 'COMMENT') patchQueuedPR(body.url, { myReview: 'COMMENTED', myReviewAt: at, left: 'commented' });
          return json(res);
        }
        if (pathname === '/api/approve') {
          // Bulk approve from the queue's Agent approves lane, only after the key press and a confirm there.
          // Each PR must still be in that lane on the head it was briefed on, or it's left alone.
          const urls: string[] = Array.isArray(body.urls) ? body.urls.map(String) : [];
          if (!urls.length) return json({ error: 'Pick at least one PR.' }, 400);
          const sums = reviewSummaries();
          const done: string[] = [];
          const skipped: { url: string; why: string }[] = [];
          for (const url of urls) {
            const pr = cachedPR(url);
            const s = sums[url];
            if (!pr) skipped.push({ url, why: 'not in the queue' });
            else if (s?.lane !== 'approve') skipped.push({ url, why: 'not in the Agent approves lane' });
            else if (s.headSha !== pr.headSha) skipped.push({ url, why: 'new commits since the brief' });
            else if (pr.author === (await me())) skipped.push({ url, why: 'your own PR' });
            else {
              try {
                await submitReview(url, reviewPayload('APPROVE', '', [], pr.headSha));
                recordOutcome(url, pr.headSha, 'APPROVE', 0);
                saveReviewed([{ pr: { ...pr, myReview: 'APPROVED' }, review: 'APPROVED', at: new Date().toISOString() }]);
                done.push(url);
              } catch (e) {
                skipped.push({ url, why: (e as Error).message });
              }
            }
          }
          return json({ done, skipped });
        }
        if (pathname === '/api/chat') {
          if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(body.url)) return json({ error: 'not a PR URL' }, 400);
          if (body.stop) stop(body.url);
          else if (body.reset) await reset(body.url);
          else if (String(body.text ?? '').trim()) await ask(body.url, String(body.text).trim());
          return json(chatState(body.url));
        }
        if (pathname === '/api/relay') {
          // relay's whole pipeline, or one stage of it, only from a click. It pushes and comments on the PR.
          const pr = cachedPR(body.url);
          if (!pr) return json({ error: 'unknown PR' }, 400);
          const stage = typeof body.stage === 'string' ? body.stage : '';
          try {
            // With relay watch running relay, a run here would race it: ask it with a comment instead. It hears only the author.
            if ((await loadConfig()).relay?.watch) {
              if (pr.author !== (await me())) return json({ error: "relay watch only hears the PR's author." }, 400);
              return json({ asked: await askRelay(pr, stage) });
            }
            return json(await startRelay(pr, false, stage));
          } catch (e) {
            return json({ error: (e as Error).message }, 400);
          }
        }
        if (pathname === '/api/action') {
          const action = (await loadActions()).find((a) => a.key === body.key);
          const pr = cachedPR(body.url);
          if (!action || !pr) return json({ error: 'unknown action or PR' }, 400);
          return json(await startAction(action, pr));
        }
      }
      // /pr/<owner>/<repo>/<number> is the in-app PR page; the page reads the rest from the URL.
      if (pathname === '/today') return Response.redirect('/', 301);
      const page = pathname === '/' ? 'today.html' : pathname === '/queue' ? 'index.html' : pathname === '/mine' ? 'mine.html' : pathname === '/board' ? 'board.html' : pathname === '/calibration' ? 'calibration.html' : /^\/pr\/[^/]+\/[^/]+\/\d+$/.test(pathname) ? 'pr.html' : pathname.replace(/^\/+/, '');
      const file = Bun.file(join(PUBLIC, page));
      if (!file.name!.startsWith(PUBLIC) || !(await file.exists())) return new Response('not found', { status: 404 });
      return new Response(file);
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  },
});

console.log(`gh-review on http://localhost:${server.port}`);

/** One look for review requests that have no run on their current head, when your config turns `auto` on. */
async function autoReview() {
  const { auto, checkouts, checks } = await loadConfig();
  if (!auto) return;
  const limits = autoLimits(auto);
  const q = await freshQueue();
  // A stale list could name PRs that have since merged or moved on, so a failed fetch waits for the next look.
  if ('error' in q) return;
  const day = new Date().toLocaleDateString('en-CA');
  let n = startedOn(day, getMeta('autoStarted'));
  const { heads, running } = reviewHeads();
  // Hidden the way the queue page hides them: set aside until the PR changes, done until you're asked again.
  const skipped = getSkipped();
  const doneAt = new Map(listDone().map((d) => [d.pr.url, d.doneAt]));
  const hidden = new Set(q.prs.filter((p) => (skipped[p.url] ?? '') >= p.updatedAt || (doneAt.get(p.url) ?? '') >= p.requestedAt).map((p) => p.url));
  const since = noteHeads(getMeta('autoHeads'), q.prs, new Date().toISOString());
  setMeta('autoHeads', JSON.stringify(since));
  const state = { repos: new Set(Object.keys(checkouts ?? {})), seen: new Set(heads.map((h) => headKey(h.url, h.headSha))), hidden, running, startedToday: n, reviewed: new Set(heads.map((h) => h.url)), since };
  // A re-run never picks a check that posts to GitHub or that you only run by ticking it.
  const rerun = limits.rerun.filter((k) => checks.some((c) => c.key === k && !c.posts && !c.optional));
  for (const pr of autoPick(q.prs.filter((p) => !p.left), state, { ...limits, rerun })) {
    // A PR reviewed before re-runs only `rerun`, carrying the rest from its last run with a brief.
    const base = state.reviewed.has(pr.url) ? listReviews(pr.url).find((r) => r.status !== 'running' && r.steps.some((x) => x.key === 'brief' && x.status === 'done')) : undefined;
    const light = !!base && rerun.length > 0;
    if (light) await startReview(pr.url, [], rerun, base!.id, true);
    else await startReview(pr.url, []);
    setMeta('autoStarted', JSON.stringify({ day, n: ++n }));
    console.log(`auto review ${n} of ${limits.perDay} today: ${pr.repo}#${pr.number}${light ? ` (new commits: ${rerun.join(', ')})` : ''}`);
  }
}

// The config is read on each look, so turning `auto` on or off needs no restart.
(async () => {
  while (true) {
    await autoReview().catch((e) => console.error(`auto review: ${(e as Error).message}`));
    await Bun.sleep(autoLimits((await loadConfig().catch(() => null))?.auto ?? {}).everyMinutes * 60_000);
  }
})();

/** One look for your own PRs relay hasn't run on, when your config has `relay.auto`. It keeps up to `atOnce` relay runs going. */
async function autoRelay() {
  const { relay } = await loadConfig();
  // relay watch starts its own runs; starting more here would race it.
  if (!relay?.auto || relay.watch) return setMeta('relayAutoSince', null);
  // Turning auto on doesn't run relay on every PR you already have open, only on the ones you open from now.
  const since = getMeta('relayAutoSince') ?? (setMeta('relayAutoSince', new Date().toISOString()), getMeta('relayAutoSince')!);
  const q = await freshMine();
  // A stale list could name PRs that have since merged, so a failed fetch waits for the next look.
  if ('error' in q) return;
  const day = new Date().toLocaleDateString('en-CA');
  let n = startedOn(day, getMeta('relayAutoStarted'));
  for (const pr of relayPick(q.prs, relay.auto, { since, startedToday: n, ...relayRuns() })) {
    await startRelay(pr, true);
    setMeta('relayAutoStarted', JSON.stringify({ day, n: ++n }));
    console.log(`auto relay ${n} of ${relayAutoLimits(relay.auto).perDay} today: ${pr.repo}#${pr.number}`);
  }
}

(async () => {
  while (true) {
    await autoRelay().catch((e) => console.error(`auto relay: ${(e as Error).message}`));
    await Bun.sleep(relayAutoLimits((await loadConfig().catch(() => null))?.relay?.auto ?? {}).everyMinutes * 60_000);
  }
})();

if (configFile() === EXAMPLE) console.log(`No ${CONFIG}, so this runs on config.example.json. Copy it there and add your repos.`);
