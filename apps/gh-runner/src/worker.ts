// One issue, start to finish: a worktree on a fresh branch, one `claude -p` run in it, then the
// result back on GitHub as a label and a comment.
import { existsSync, mkdirSync, openSync, writeSync, closeSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, type Settings } from './config';
import { checkRuns, comment, editBody, markReady, moveLabel, openDraft, postReview, prComment, replyTo, reviewComments, setStatus, type Issue, MARK } from './github';
import { ciPrompt, ciState } from './ci';
import { fixItems, type FixRequest } from './fixreq';
import { diffLines, fixPrompt, matchPosted, where, parseReplies, parseReview, replyText, REVIEW_INSTRUCTIONS, reviewPayload, type Posted } from './review';
import { encodeResult, parseResult, RESULT_INSTRUCTIONS, type Result } from './result';
import { BUG_RULES, kindOf, proofProblem } from './route';
import { loadRun, runDir, runKey, saveRun, type Run } from './runs';

/** Exported for tests: the branch an issue's work goes on. */
export const branchFor = (prefix: string, i: Pick<Issue, 'number' | 'title'>) => {
  const slug = i.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');
  return `${prefix}${i.number}${slug ? `-${slug}` : ''}`;
};

/** Exported for tests: {name} placeholders filled from vars. */
export const fill = (s: string, vars: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

async function run(cmd: string[], cwd: string): Promise<string> {
  const p = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(' ')}: ${(err || out).trim().slice(-500) || `exit ${code}`}`);
  return out;
}

// Git locks the clone while it fetches or adds a worktree, so worktrees for one clone are made one at a time.
const queue = new Map<string, Promise<unknown>>();
function makeWorktree(s: Settings, issue: Issue, branch: string, path: string, from?: string): Promise<void> {
  const key = s.repos[issue.repo].checkout;
  const next = (queue.get(key) ?? Promise.resolve()).catch(() => {}).then(() => addWorktree(s, issue, branch, path, from));
  queue.set(key, next);
  return next;
}

/** Exported for tests. A failed setup (the repo's own worktree script can stop after `git worktree add`, before
 * installing) leaves nothing behind: a retry skips an existing folder, so it would start in a half-made one. */
export async function addWorktree(s: Pick<Settings, 'repos'>, issue: Pick<Issue, 'repo'>, branch: string, path: string, from?: string) {
  const repo = s.repos[issue.repo];
  if (existsSync(path)) {
    // An existing PR branch catches up with what was pushed since, like your own commits; a diverged one is left alone.
    if (from) await run(['git', 'fetch', 'origin', from], path).then(() => run(['git', 'merge', '--ff-only', `origin/${from}`], path)).catch(() => {});
    return;
  }
  mkdirSync(join(HOME, 'worktrees'), { recursive: true });
  const start = from ?? repo.base;
  await run(['git', 'fetch', 'origin', start], repo.checkout);
  // A branch left from an earlier run (its worktree removed after the PR closed) is checked out again, not made anew.
  const had = await run(['git', 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo.checkout).then(() => true, () => false);
  const cmd = had ? ['git', 'worktree', 'add', path, branch] : repo.worktree ? repo.worktree.map((a) => fill(a, { path, branch, base: start })) : ['git', 'worktree', 'add', '-b', branch, path, `origin/${start}`];
  await run(cmd, repo.checkout).catch(async (e) => {
    await run(['git', 'worktree', 'remove', '--force', path], repo.checkout).catch(() => rmSync(path, { recursive: true, force: true }));
    await run(['git', 'worktree', 'prune'], repo.checkout).catch(() => {});
    // A branch this attempt made goes too, or the retry would take the plain `git worktree add` path and skip the repo's setup.
    if (!had) await run(['git', 'branch', '-D', branch], repo.checkout).catch(() => {});
    throw e;
  });
}

/** Removes a finished run's worktree once its PR has merged or closed. Plain `git worktree remove`
 * refuses a worktree with uncommitted changes, so anything left behind stays. The branch stays too. */
export async function removeWorktree(s: Settings, r: Run): Promise<void> {
  const repo = s.repos[r.repo];
  if (!repo) return;
  await run(['git', 'worktree', 'remove', r.worktree], repo.checkout);
}

/** Moves the issue's Status on its GitHub projects to the one configured for `state`. A failure is logged and
 * never stops the run, since the labels are what the runner itself goes by. */
export async function projectStatus(s: Pick<Settings, 'projectStatus'>, issue: Pick<Issue, 'url' | 'repo' | 'number'>, state: 'working' | 'blocked' | 'done', log: (m: string) => void) {
  const want = s.projectStatus[state];
  if (!want) return;
  await setStatus(issue.url, want).then(
    (moved) => moved.length && log(`${issue.repo}#${issue.number}: ${moved.join(', ')}`),
    (e) => log(`${issue.repo}#${issue.number}: couldn't set project status "${want}", ${(e as Error).message}`),
  );
}

/** The claude command for a run, with the runner's own guard rails: it never pushes or opens PRs itself. */
export function claudeArgs(s: Settings, prompt: string, sessionId: string, resume = false, deny: string[] = []): string[] {
  return [
    'claude', '-p', prompt,
    resume ? '--resume' : '--session-id', sessionId,
    ...(s.model ? ['--model', s.model] : []),
    '--permission-mode', s.permissionMode,
    '--output-format', 'stream-json', '--verbose',
    '--disallowedTools', 'Bash(git push:*)', 'Bash(gh pr create:*)', 'Bash(gh pr merge:*)', ...deny,
  ];
}

/** Runs claude, copying its output to the transcript and stopping it after `silenceMinutes` with no output. */
async function runClaude(s: Settings, args: string[], cwd: string, dir: string, onStart: (pid: number) => void): Promise<{ code: number; quiet: boolean }> {
  const result = join(dir, 'result.json');
  rmSync(result, { force: true });
  const proc = Bun.spawn(args, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: Bun.file(join(dir, 'stderr.log')), env: { ...process.env, GH_RUNNER_RESULT: result } });
  onStart(proc.pid);
  const out = openSync(join(dir, 'transcript.jsonl'), 'a');
  let last = Date.now();
  let quiet = false;
  const watch = setInterval(() => {
    if (Date.now() - last > s.silenceMinutes * 60_000) {
      quiet = true;
      proc.kill();
    }
  }, 30_000);
  try {
    for await (const chunk of proc.stdout) {
      last = Date.now();
      writeSync(out, chunk);
    }
    return { code: await proc.exited, quiet };
  } finally {
    clearInterval(watch);
    closeSync(out);
  }
}

/** What a done run left for you: its assumptions, the review findings it skipped, and what it couldn't verify. */
function leftovers(r: Result): string[] {
  const lines: string[] = [];
  const v = r.review;
  const ci = r.ci;
  if (ci) lines.push('', `**CI:** ${{ pass: 'green', none: 'no checks ran', fail: 'still red', timeout: 'still running when the runner stopped waiting', stopped: 'stopped' }[ci.state]}${ci.rounds ? ` after ${ci.rounds} fix${ci.rounds === 1 ? '' : 'es'}` : ''}${ci.note ? `. ${ci.note}` : ''}.`);
  if (v) lines.push('', `**Review:** ${v.rounds ? `${v.rounds} round${v.rounds === 1 ? '' : 's'}, ${v.found} found, ${v.fixed} fixed, ${v.declined} declined` : 'clean on the first pass'}${v.stopped ? `. Stopped early: ${v.stopped}` : ''}.`);
  const section = (title: string, items: string[] | undefined) => items?.length && lines.push('', `**${title}**`, ...items.map((x) => `- ${x}`));
  section('Assumptions', r.assumptions);
  section('Findings left', r.skipped?.map((f) => `${f.finding}: ${f.reason}`));
  section('Not verified', r.unverified);
  return lines;
}

/** The comment for a finished run. The first line is what Today shows. */
export function resultComment(r: Result, branch: string, pr: string | null): string {
  const where = pr ? `PR: ${pr}` : `Branch: \`${branch}\``;
  if (r.status === 'blocked') return `**Question:** ${r.question}\n\n${r.summary}\n\nReply here to answer. ${where}`;
  return [pr ? `Done. ${where}` : 'Done, with nothing to commit.', '', r.summary, ...leftovers(r)].join('\n');
}

/** The comment when a fix request is done. */
export const fixComment = (r: Result) => [`Done with your fix request: ${r.review?.fixed ?? 0} fixed, ${r.review?.declined ?? 0} declined. Each answer is on its thread.`, '', r.summary, ...leftovers({ ...r, review: undefined })].join('\n');

/** The last lines of a test run as a code block, with any fence in the output defused. */
const output = (text: string) => ['```', ...text.trim().split('\n').slice(-25).map((l) => l.replace(/```/g, "'''")), '```'];

/** A bug's proof for the PR description: the failing run, then the passing one, or why there is no test. */
function proofLines(r: Result): string[] {
  if (r.proof) return ['', '**Red, then green**', `\`${r.proof.test}\`, with \`${r.proof.command}\``, '', 'Before the fix:', ...output(r.proof.red), '', 'After the fix:', ...output(r.proof.green)];
  return r.noTest?.trim() ? ['', `**No failing test:** ${r.noTest.trim()}`] : [];
}

/** Exported for tests: the draft PR's description, with the result hidden at the end once there is one. */
export function prBody(issue: Pick<Issue, 'repo' | 'number'>, r: Result | null): string {
  const head = `Fixes ${issue.repo}#${issue.number}. Opened by gh-runner.`;
  if (!r) return `${head}\n\nThe agent is still working; this PR updates as it commits.`;
  const tests = r.tests?.length ? ['', '**Tests**', ...r.tests.map((t) => `- ${t.passed ? 'passed' : 'FAILED'}: \`${t.command}\``)] : [];
  return [head, '', r.summary, ...proofLines(r), ...tests, ...leftovers(r), '', encodeResult(r)].join('\n');
}

/** Pushes new commits and opens the draft PR on the first one. Returns the PR, if there is one yet. */
async function sync(s: Settings, issue: Issue, r: Run, pushed: { sha: string }): Promise<string | null> {
  const base = s.repos[issue.repo].base;
  const ahead = Number((await run(['git', 'rev-list', '--count', `origin/${base}..HEAD`], r.worktree)).trim());
  if (!ahead) return r.pr;
  const sha = (await run(['git', 'rev-parse', 'HEAD'], r.worktree)).trim();
  if (sha !== pushed.sha) {
    await run(['git', 'push', '--force-with-lease', '-u', 'origin', `HEAD:refs/heads/${r.branch}`], r.worktree);
    pushed.sha = sha;
  }
  return r.pr ?? openDraft(issue.repo, r.branch, base, issue.title, prBody(issue, null));
}

/** How a run begins: fresh from the repo's prompt, or the same Claude session carrying on with a message. */
export type Begin =
  | { resume: false }
  | { resume: true; message: string }
  /** A fix request on a PR: the PR's branch, and whether it's still a draft (CI waits only on a ready PR). */
  | { resume: false; fix: FixRequest; pr: string; branch: string; draft: boolean };

/** The message a resumed session gets: your answer, or a note that the runner restarted. */
export const resumePrompt = (message: string) => `${message.trim()}\n${RESULT_INSTRUCTIONS}`;

/** Exported for tests: whether Claude ever started this session, read off the transcript's init lines. A run that
 * failed before that (a bad worktree, claude not found) has nothing to resume, and `--resume` would fail every time. */
export const sessionStarted = (transcript: string, sessionId: string) =>
  transcript.split('\n').some((l) => l.includes('"subtype":"init"') && l.includes(`"session_id":"${sessionId}"`));

/**
 * Works one issue that the runner has already labeled working. Never throws: a failure becomes a
 * blocked issue with the reason. A fresh start on an issue that ran before keeps its branch,
 * worktree and PR, with a new session.
 */
export async function work(s: Settings, issue: Issue, log: (m: string) => void, begin: Begin = { resume: false }): Promise<Run> {
  const all = [s.ready, s.working, s.blocked];
  const dir = runDir(issue.repo, issue.number);
  mkdirSync(dir, { recursive: true });
  const before = await loadRun(issue.repo, issue.number);
  if (begin.resume && !before) throw new Error(`no run to resume for ${issue.url}`);
  const fix = 'fix' in begin ? begin : null;
  const branch = before?.branch ?? fix?.branch ?? branchFor(s.branchPrefix, issue);
  let r: Run = saveRun({
    url: issue.url, repo: issue.repo, number: issue.number, title: issue.title, state: 'working', branch,
    worktree: before?.worktree ?? join(HOME, 'worktrees', runKey(issue.repo, issue.number)),
    // A fix request goes back to the session that wrote the branch, when there is one.
    sessionId: begin.resume || (fix && before) ? before!.sessionId : crypto.randomUUID(),
    pid: null, pr: before?.pr ?? fix?.pr ?? null, startedAt: before?.startedAt ?? new Date().toISOString(), updatedAt: '',
    kind: before?.kind ?? kindOf(issue.labels, s.repos[issue.repo].bugLabels),
    note: fix ? 'Working on your fix request.' : begin.resume ? 'Picking up again.' : 'Starting.',
  });
  const tag = `${issue.repo}#${issue.number}`;
  try {
    await makeWorktree(s, issue, branch, r.worktree, fix?.branch);
    // With no session to go back to, it starts one with the repo's prompt and your message after it.
    const started = sessionStarted(await Bun.file(join(dir, 'transcript.jsonl')).text().catch(() => ''), r.sessionId);
    const resume = begin.resume && started;
    const fresh = () => Bun.file(s.repos[issue.repo].prompt).text().then((t) => fill(t, { url: issue.url, repo: issue.repo, number: issue.number }));
    const prompt = resume ? resumePrompt(begin.message) : `${await fresh()}${begin.resume ? `\n\n${begin.message.trim()}\n` : ''}${r.kind === 'bug' ? BUG_RULES : ''}${RESULT_INSTRUCTIONS}`;
    if (!fix) log(`${tag}: ${resume ? 'resuming' : 'working'} as a ${r.kind} in ${r.worktree}`);
    // While it works, each new commit goes up, and the first one opens the draft PR, so the work is on GitHub from minute one.
    const pushed = { sha: '' };
    let syncing: Promise<void> = Promise.resolve();
    const push = () =>
      (syncing = syncing.then(async () => {
        const pr = await sync(s, issue, r, pushed);
        if (pr !== r.pr) {
          r = saveRun({ ...r, pr });
          log(`${tag}: draft PR ${pr}`);
        }
      }).catch((e) => log(`${tag}: push failed, ${(e as Error).message}`)));
    /** Fails the run if claude left no result file, and otherwise returns what it wrote. */
    const readOut = async (code: number, quiet: boolean): Promise<unknown> => {
      if (quiet) throw new Error(`no output for ${s.silenceMinutes} minutes, so it was stopped`);
      const file = join(dir, 'result.json');
      if (!existsSync(file)) {
        const err = (await Bun.file(join(dir, 'stderr.log')).text().catch(() => '')).trim().split('\n').pop();
        throw new Error(code === 0 ? 'it finished without writing a result' : `claude exited ${code}${err ? ` (${err.slice(0, 200)})` : ''}`);
      }
      return Bun.file(file).json();
    };
    /**
     * One fix round: the agent works through `posted`, the runner pushes, then answers each thread with what was done.
     * Answers for items with no thread go in one PR comment. `resume` false starts a session on the PR from scratch.
     */
    const fixRound = async (posted: Posted[], lead: number | string, heading: string, fixLabel?: string, resumeIt = true) => {
      const intro = resumeIt ? '' : `You're working on the PR ${r.pr} (branch \`${branch}\`, already checked out here). Read it first with \`gh pr view ${r.pr} --comments\` and its diff.\n\n`;
      const ran = await runClaude(s, claudeArgs(s, `${intro}${fixPrompt(posted, lead, fixLabel)}\n${RESULT_INSTRUCTIONS}`, r.sessionId, resumeIt), r.worktree, dir, (pid) => (r = saveRun({ ...r, pid })));
      await push();
      const raw = await readOut(ran.code, ran.quiet);
      const next = parseResult(raw);
      const tally = { fixed: 0, declined: 0 };
      if (next.status === 'blocked') return { next, ...tally };
      const head = (await run(['git', 'rev-parse', 'HEAD'], r.worktree)).trim();
      const replies = parseReplies(raw, posted.length);
      const elsewhere: string[] = [];
      for (const reply of replies) {
        reply.outcome === 'fixed' ? tally.fixed++ : tally.declined++;
        const f = posted[reply.n - 1];
        if (f.commentId) await replyTo(r.pr!, f.commentId, replyText(reply, head, MARK));
        else elsewhere.push(`- ${where(f)}${f.title}: ${replyText(reply, head, '').trim()}`);
      }
      const unanswered = posted.filter((_, i) => !replies.some((x) => x.n === i + 1));
      if (unanswered.length) elsewhere.push(...unanswered.map((f) => `- ${where(f)}${f.title}: no answer from the agent.`));
      if (elsewhere.length) await prComment(r.pr!, [heading, '', ...elsewhere].join('\n'));
      return { next, ...tally };
    };
    /**
     * The Review and Fix stations: a fresh session reviews the branch, the runner posts what it finds inline, and the
     * agent's own session fixes or declines each finding before the runner answers every thread. Repeats until a review
     * comes back clean or the rounds run out. A failure here stops the loop but never the run: the PR is already up.
     */
    const reviewAndFix = async (done: Result): Promise<Result> => {
      const repo = s.repos[issue.repo];
      const stats = { rounds: 0, found: 0, fixed: 0, declined: 0 } as NonNullable<Result['review']>;
      let out = done;
      try {
        for (let round = 1; round <= s.reviewRounds; round++) {
          r = saveRun({ ...r, note: `Reviewing, round ${round}.` });
          log(`${tag}: reviewing, round ${round}`);
          const vars = { url: issue.url, repo: issue.repo, number: issue.number, pr: r.pr!, branch, base: repo.base };
          const prompt = `${fill(await Bun.file(repo.review!).text(), vars)}${REVIEW_INSTRUCTIONS}`;
          // A reviewer reads; it never changes the branch it reviews.
          const ran = await runClaude(s, claudeArgs(s, prompt, crypto.randomUUID(), false, ['Edit', 'NotebookEdit', 'Bash(git commit:*)', 'Bash(git reset:*)', 'Bash(git checkout:*)', 'Bash(git switch:*)']), r.worktree, dir, () => {});
          const { findings, verdict, reviewId } = parseReview(await readOut(ran.code, ran.quiet));
          await run(['git', 'checkout', '--', '.'], r.worktree).catch(() => {});
          if (!findings.length) {
            log(`${tag}: review round ${round} is clean`);
            break;
          }
          stats.rounds = round;
          stats.found += findings.length;
          let posted: Posted[];
          if (reviewId) {
            posted = matchPosted(findings, await reviewComments(r.pr!, reviewId));
            log(`${tag}: the reviewer posted ${findings.length} finding${findings.length === 1 ? '' : 's'}, fixing`);
          } else {
            const sha = (await run(['git', 'rev-parse', 'HEAD'], r.worktree)).trim();
            const diff = await run(['git', 'diff', `origin/${repo.base}...HEAD`], r.worktree);
            const payload = reviewPayload(findings, diffLines(diff), round, MARK, verdict);
            const ids = await postReview(r.pr!, sha, payload.body, payload.comments);
            posted = [...payload.inline.map((f, i) => ({ ...f, commentId: ids[i] || null })), ...payload.outside.map((f) => ({ ...f, commentId: null }))];
            log(`${tag}: posted ${findings.length} finding${findings.length === 1 ? '' : 's'}, fixing`);
          }

          r = saveRun({ ...r, note: `Fixing review round ${round}.` });
          const { next, fixed, declined } = await fixRound(posted, round, `Answers to review round ${round}:`);
          if (next.status === 'blocked') return { ...next, review: stats };
          stats.fixed += fixed;
          stats.declined += declined;
          // The summary stays the one about the change; a fix round's own summary is in its replies.
          out = { ...out, ...next, summary: out.summary, tests: next.tests ?? out.tests, proof: next.proof ?? out.proof, noTest: next.noTest ?? out.noTest };
        }
      } catch (e) {
        stats.stopped = (e as Error).message;
        log(`${tag}: review stopped, ${stats.stopped}`);
        await push();
      }
      return { ...out, review: stats };
    };
    /** Waits for the checks on `sha` to finish, or for none to show up within five minutes. */
    const waitChecks = async (sha: string) => {
      const start = Date.now();
      while (true) {
        const at = ciState(await checkRuns(issue.repo, sha));
        if (at.state === 'pass' || at.state === 'fail') return at;
        if (at.state === 'none' && Date.now() - start > 5 * 60_000) return at;
        if (Date.now() - start > s.ciMinutes * 60_000) return { state: 'timeout' as const, failed: [] };
        await Bun.sleep(60_000);
      }
    };
    /**
     * The CI station: out of draft, then wait for the head's checks and hand red ones to the agent's own session,
     * up to `ciRounds` times. Like review, a failure here stops the station, never the run.
     */
    const ciAndFix = async (done: Result, ready = true): Promise<Result> => {
      const stats: NonNullable<Result['ci']> = { rounds: 0, state: 'stopped' };
      let out = done;
      try {
        if (ready) {
          await markReady(r.pr!);
          log(`${tag}: marked ${r.pr} ready, waiting for CI`);
        }
        while (true) {
          const sha = (await run(['git', 'rev-parse', 'HEAD'], r.worktree)).trim();
          r = saveRun({ ...r, note: 'Waiting for CI.' });
          const at = await waitChecks(sha);
          if (at.state !== 'fail') {
            stats.state = at.state;
            break;
          }
          if (stats.rounds >= s.ciRounds) {
            stats.state = 'fail';
            stats.note = `${at.failed.map((c) => c.name).join(', ')} failed after ${s.ciRounds} tries`;
            break;
          }
          stats.rounds++;
          log(`${tag}: CI red (${at.failed.map((c) => c.name).join(', ')}), fixing, round ${stats.rounds}`);
          r = saveRun({ ...r, note: `Fixing CI, round ${stats.rounds}.` });
          const fixed = await runClaude(s, claudeArgs(s, `${ciPrompt(at.failed, issue.repo, stats.rounds)}\n${RESULT_INSTRUCTIONS}`, r.sessionId, true), r.worktree, dir, (pid) => (r = saveRun({ ...r, pid })));
          await push();
          const next = parseResult(await readOut(fixed.code, fixed.quiet));
          if (next.status === 'blocked') return { ...next, review: out.review, ci: stats };
          out = { ...out, tests: next.tests ?? out.tests };
          // No new commit means the agent called the failure unrelated; waiting on the same head again changes nothing.
          if ((await run(['git', 'rev-parse', 'HEAD'], r.worktree)).trim() === sha) {
            stats.state = 'fail';
            stats.note = `the agent left it: ${next.summary}`;
            break;
          }
        }
      } catch (e) {
        stats.state = 'stopped';
        stats.note = (e as Error).message;
        log(`${tag}: CI station stopped, ${stats.note}`);
        await push();
      }
      return { ...out, ci: stats };
    };
    let result: Result;
    if (fix) {
      const items = fixItems(fix.fix);
      log(`${tag}: fix request on ${fix.pr}, ${items.length} item${items.length === 1 ? '' : 's'}`);
      const { next, fixed, declined } = await fixRound(items, `You asked for ${items.length} change${items.length === 1 ? '' : 's'} on this PR.`, 'Answers to your fix request:', 'How to do it', !!before && started);
      result = { ...next, review: { rounds: 1, found: items.length, fixed, declined } };
      // CI only runs on a ready PR; a draft you asked fixes on stays a draft.
      if (result.status === 'done' && s.ci && !fix.draft) result = await ciAndFix(result, false);
    } else {
      const timer = setInterval(push, 60_000);
      const { code, quiet } = await runClaude(s, claudeArgs(s, prompt, r.sessionId, resume), r.worktree, dir, (pid) => (r = saveRun({ ...r, pid, note: 'Working.' }))).finally(() => clearInterval(timer));
      await push();
      result = parseResult(await readOut(code, quiet));
      if (r.kind === 'bug' && result.status === 'done') {
        const changed = (await run(['git', 'diff', '--name-only', `origin/${s.repos[issue.repo].base}...HEAD`], r.worktree)).split('\n').filter(Boolean);
        const problem = proofProblem(result, changed);
        if (problem) throw new Error(`it called the bug fixed without showing it: ${problem}`);
      }
      if (r.pr && result.status === 'done' && s.repos[issue.repo].review) result = await reviewAndFix(result);
      if (r.pr && result.status === 'done' && s.ci) result = await ciAndFix(result);
      if (r.pr && result.status === 'done') await editBody(r.pr, prBody(issue, result));
    }
    // A fix request is answered where you asked it, on the PR.
    await comment(fix ? fix.pr : issue.url, fix && result.status === 'done' ? fixComment(result) : resultComment(result, branch, r.pr));
    await moveLabel(issue, s.working, result.status === 'blocked' ? s.blocked : null, all);
    await projectStatus(s, issue, result.status, log);
    r = saveRun({ ...r, pid: null, state: result.status, note: result.status === 'blocked' ? result.question! : result.summary });
    log(`${tag}: ${result.status}`);
  } catch (e) {
    const why = (e as Error).message;
    log(`${tag}: failed, ${why}`);
    r = saveRun({ ...r, pid: null, state: 'failed', note: why });
    // Whatever it committed goes up anyway, so nothing is left only on this machine.
    await sync(s, issue, r, { sha: '' }).then((pr) => (r = saveRun({ ...r, pr }))).catch(() => {});
    // Blocked, so it shows on Today as something to look at rather than vanishing.
    await comment(issue.url, `**The agent stopped:** ${why}.\n\nIts log is in \`${dir}\` on the machine running gh-runner. Reply here to have it pick up where it stopped, or swap \`${s.blocked}\` for \`${s.ready}\` to start over on the same branch.`).catch(() => {});
    await moveLabel(issue, s.working, s.blocked, all).catch(() => {});
    await projectStatus(s, issue, 'blocked', log);
  }
  return r;
}
