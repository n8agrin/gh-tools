// "Run review": a local, read-only review of one PR. It checks out the PR head in a throwaway git
// worktree of your own clone, runs each check in your config through `claude -p` there, and saves
// every step to SQLite as it goes. Nothing here writes to GitHub, and the readonly gh and git
// wrappers in bin/readonly make sure nothing the checks start can either.
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, cachedPR, createReview, finishReview, listReviews, saveStep, viewer, type Review, type ReviewStep } from './db';
import { fetchComments, fetchDiff, fetchPR, type PRDetail } from './github';
import { findingsNote, parseFindings, saveFindings } from './findings';
import { appPath, DANGER, expand, loadConfig, noCheckout, ROOT, type Check } from './config';
import { keepFindings, pathFloor, touches, type RedPath } from './signal';
import { verifyTaste } from './taste';
import { verifyGuideNotes } from './guidenotes';
import { decideLane } from './lane';
import { saidLines, VERDICTS, verifyHunt } from './hunt';
import { laneFindings, parseRelayReview } from './relayreview';
import { serial } from './worktrees';

export const READONLY_BIN = join(ROOT, 'bin', 'readonly');

export { expand, loadConfig, type Check, type Config as ReviewConfig } from './config';

/** Why an optional check can't run on this machine, or null when it can. */
function unavailable(check: Check): string | null {
  if (check.needs && !existsSync(expand(check.needs))) return `${check.label} needs ${check.needs}, which isn't on this machine.`;
  return null;
}

export async function optionalChecks() {
  return (await loadConfig()).checks.filter((c) => c.optional).map((c) => ({ key: c.key, label: c.label, hint: c.hint, unavailable: unavailable(c) }));
}

/** Every check, so the page can offer to rerun any one of them on its own. */
export async function allChecks() {
  return (await loadConfig()).checks.map((c) => ({ key: c.key, label: c.label, optional: !!c.optional, hint: c.hint, unavailable: c.optional ? unavailable(c) : null, skipOnMine: !!c.skipOnMine, findings: !!c.findings }));
}

// Belt and braces on top of the wrappers: the claude runs never get these tools at all.
export const DENY = [
  'Bash(gh pr edit:*)', 'Bash(gh pr review:*)', 'Bash(gh pr comment:*)', 'Bash(gh pr merge:*)', 'Bash(gh pr close:*)',
  'Bash(gh pr ready:*)', 'Bash(gh issue comment:*)', 'Bash(gh issue edit:*)', 'Bash(gh label:*)', 'Bash(gh api -X:*)',
  'Bash(gh api --method:*)', 'Bash(git push:*)', 'Bash(*/bin/gh *)', 'Bash(*/bin/git *)',
];
// The core checks only read, so they don't get file edits either.
export const DENY_EDITS = ['Edit', 'Write', 'NotebookEdit'];

type Proc = ReturnType<typeof Bun.spawn>;

/** Runs a command. Pass `procs` to keep hold of it while it runs, so Stop can kill it, and `onErr` to hear its stderr as it comes. */
export async function run(cmd: string[], cwd: string, env?: Record<string, string | undefined>, timeoutMs = 0, procs?: Set<Proc>, onErr?: (soFar: string) => void) {
  const proc = Bun.spawn(cmd, { cwd, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  procs?.add(proc);
  const timer = timeoutMs ? setTimeout(() => proc.kill(), timeoutMs) : null;
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), readErr(proc.stderr as ReadableStream<Uint8Array>, onErr), proc.exited]);
  procs?.delete(proc);
  if (timer) clearTimeout(timer);
  return { out, err, code, timedOut: proc.signalCode === 'SIGTERM' };
}

async function readErr(stream: ReadableStream<Uint8Array>, onErr?: (soFar: string) => void) {
  if (!onErr) return new Response(stream).text();
  const dec = new TextDecoder();
  let all = '';
  for await (const chunk of stream) {
    all += dec.decode(chunk, { stream: true });
    onErr(all);
  }
  return all + dec.decode();
}

/** The last non-empty line a command wrote, to show where it got to. */
export function lastLine(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 240);
}

export async function git(cwd: string, args: string[]) {
  const r = await run(['git', ...args], cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.err.trim() || `exited ${r.code}`}`);
  return r.out.trim();
}

/** The PR's stack from GitHub's own stack data, as the queue last saw it. */
function stackLines(pr: PRDetail): string {
  const stack = cachedPR(pr.url)?.stack;
  if (!stack) return 'Not in a GitHub stack that gh-review knows of. The description may still list related PRs.';
  return [...stack.entries]
    .sort((a, b) => a.position - b.position)
    .map((e) => `${e.position}. #${e.number} ${e.title}${e.number === pr.number ? '  <- this PR' : ''} (${e.state.toLowerCase()})`)
    .join('\n');
}

function linkedLines(pr: PRDetail): string {
  if (!pr.linkedIssues?.length) return 'None.';
  return pr.linkedIssues.map((i) => `${i.repo}#${i.number} ${i.title} (${i.url})\n<<<\n${i.body.trim() || '(empty)'}\n>>>`).join('\n\n');
}

export function context(pr: PRDetail): string {
  const base = `https://github.com/${pr.repo}/blob/${pr.baseSha}`;
  const head = `https://github.com/${pr.repo}/blob/${pr.headSha}`;
  return `

---
PR: ${pr.url} by @${pr.author}
Title: ${pr.title}
Labels: ${pr.labels.join(', ') || 'none'}
Base: ${pr.baseRef} at ${pr.baseSha}. Head: ${pr.headSha}.

Your working directory is a throwaway git worktree of the PR head. See the change with \`git diff ${pr.baseSha}...HEAD\` (add --stat for an overview).
Link to code on the base branch as ${base}/<path>#L<line> and to the PR's own code as ${head}/<path>#L<line>.

Stack, bottom first:
${stackLines(pr)}

Changed files:
${pr.files.map((f) => `- ${f.path} (+${f.additions} -${f.deletions})`).join('\n')}

Description:
<<<
${pr.body.trim() || '(empty)'}
>>>

Linked issues (the PR closes these; read them as the spec it answers):
${linkedLines(pr)}

This review is read-only. Never write to GitHub: no comments, reviews, labels, reactions or edits, and never push.`;
}

interface ClaudeOptions {
  cwd: string;
  worktrees: string;
  procs?: Set<Proc>;
  model?: string;
  schema?: string;
  edits?: boolean;
  note?: string;
  minutes: number;
  /** Adds what this call spent (claude -p's total_cost_usd), so a step with a skeptic pass counts both. */
  spent?: Spent;
}

/** A step's running total, in dollars. */
export interface Spent {
  usd: number;
  /** Whether anything reported a cost; a command check that doesn't leaves the step's cost unknown. */
  known: boolean;
}

export const newSpent = (): Spent => ({ usd: 0, known: false });

/** Adds a reported cost to the step's total. Non-numbers are ignored. */
export function addCost(spent: Spent | undefined, usd: unknown) {
  const n = Number(usd);
  if (!spent || usd == null || !Number.isFinite(n)) return;
  spent.usd += n;
  spent.known = true;
}

/** One `claude -p` run with the read-only setup. Returns the parsed --output-format json result. */
async function claude(prompt: string, o: ClaudeOptions): Promise<any> {
  const args = ['claude', '-p', prompt, '--output-format', 'json', '--permission-mode', 'auto', '--strict-mcp-config', '--disallowedTools', ...DENY, ...(o.edits ? [] : DENY_EDITS)];
  if (o.schema) args.push('--json-schema', o.schema);
  if (o.note) args.push('--append-system-prompt', o.note);
  if (o.model) args.push('--model', o.model);
  const env = { ...process.env, PATH: `${READONLY_BIN}:${process.env.PATH}`, GH_REVIEW_WORKTREES: o.worktrees, CLAUDECODE: undefined };
  const r = await run(args, o.cwd, env, o.minutes * 60_000, o.procs);
  if (r.timedOut) throw new Error(`timed out after ${o.minutes} minutes`);
  let res: any;
  try {
    res = JSON.parse(r.out);
  } catch {
    throw new Error((r.err || r.out).trim().slice(-2000) || `claude exited ${r.code}`);
  }
  addCost(o.spent, res.total_cost_usd);
  if (res.is_error) throw new Error(String(res.result ?? res.subtype ?? 'claude reported an error'));
  return res;
}

// Check and Taste run on every PR, so they're told what's already been said there and skip it.
const HEARS_SAID = new Set(['check', 'taste']);

async function runCheck(check: Check, pr: PRDetail, cwd: string, worktrees: string, red: RedPath[], reviewId: number, procs?: Set<Proc>, said = '', onErr?: (soFar: string) => void, spent?: Spent): Promise<string> {
  const floor = check.key === 'brief' ? pathFloor(pr.files.map((f) => f.path), red) : [];
  const fill = (s: string) => s.replace(/\{url\}/g, pr.url).replace(/\{repo\}/g, pr.repo).replace(/\{number\}/g, String(pr.number));
  const minutes = check.minutes ?? (check.optional ? 45 : 20);
  // The findings file sits in the worktree, the one place a read-only check is allowed to write.
  const findingsFile = check.findings ? join(cwd, '.gh-review-findings.json') : '';
  if (check.command) {
    // A command that posts its own review needs the real gh and git; every other check gets the read-only wrappers.
    const path = check.posts ? process.env.PATH : `${READONLY_BIN}:${process.env.PATH}`;
    const env = { ...process.env, PATH: path, GH_REVIEW_WORKTREES: worktrees, GH_REVIEW_FINDINGS: findingsFile || undefined, CLAUDECODE: undefined };
    const r = await run(check.command.map(fill).map(expand), cwd, env, minutes * 60_000, procs, onErr);
    if (r.timedOut) throw new Error(`timed out after ${minutes} minutes${lastLine(r.err) ? `; last it said: ${lastLine(r.err)}` : ''}`);
    if (r.code !== 0) throw new Error((r.err || r.out).trim().slice(-2000) || `${check.command[0]} exited ${r.code}`);
    // relay prints its receipt; the page reads the findings from it.
    if (check.key === 'relay') {
      const rv = parseRelayReview(r.out);
      if (!rv.skipped) addCost(spent, rv.costUsd);
      return JSON.stringify(rv);
    }
    return r.out.trim() + (await saveToolFindings(check, pr, findingsFile, reviewId));
  }
  if (!check.prompt) throw new Error(`${check.label} has neither a prompt nor a command in your config.`);
  const isFile = !check.prompt.startsWith('/');
  // Prompt files can name {{danger}}, the areas your config says need a careful read.
  const danger = ((await loadConfig()).danger ?? DANGER).join(', ');
  const heard = HEARS_SAID.has(check.key) && said ? `\n\nAlready said on this PR, by people and other AI reviewers (read only; don't repeat it):\n${said}` : '';
  const prompt = isFile ? (await Bun.file(appPath(check.prompt)).text()).replace(/\{\{danger\}\}/g, danger) + context(pr) + heard : fill(check.prompt);
  const schema = check.schema ? await Bun.file(appPath(check.schema)).text() : undefined;
  const note = [check.note, findingsFile && findingsNote(findingsFile)].filter(Boolean).join('\n\n') || undefined;
  const opts = { cwd, worktrees, procs, schema, edits: check.optional || check.findings, note, model: check.model, minutes, spent };
  const res = await claude(prompt, opts);
  if (check.findings) return String(res.result ?? '') + (await saveToolFindings(check, pr, findingsFile, reviewId));
  if (!schema) return String(res.result ?? '');
  const out = res.structured_output ?? JSON.parse(res.result);
  if (check.key === 'brief') return JSON.stringify({ ...decideLane(out, floor), floor, touches: touches(pr.files, red) });
  if (check.key === 'check') {
    const kept = { verdict: VERDICTS.includes(out.verdict) ? out.verdict : 'careful', verdict_why: String(out.verdict_why ?? ''), already_said: (out.already_said ?? []).filter((x: unknown) => typeof x === 'string' && x.trim()), findings: keepFindings(out.findings, pr.files.map((f) => f.path)) };
    // A second, skeptical pass tries to disprove each finding against the code.
    const verifyPrompt = (await Bun.file(join(ROOT, 'prompts/check-verify.md')).text()).replace(/<base>/g, pr.baseSha);
    const verifySchema = await Bun.file(join(ROOT, 'prompts/check-verify.schema.json')).text();
    const read = async (path: string) => {
      const f = Bun.file(join(cwd, path));
      return (await f.exists()) ? f.text() : null;
    };
    const ask = async (text: string) => {
      const v = await claude(verifyPrompt + text, { cwd, worktrees, procs, spent, schema: verifySchema, minutes: 15 });
      return v.structured_output ?? JSON.parse(v.result);
    };
    try {
      return JSON.stringify(await verifyHunt(kept, { read, ask }));
    } catch (e) {
      return JSON.stringify({ ...kept, verify_error: (e as Error).message });
    }
  }
  if (check.key === 'guide') {
    // A refuter reads each Verify and Untested note against the code and drops the ones that don't hold.
    const verifyPrompt = await Bun.file(join(ROOT, 'prompts/guide-verify.md')).text();
    const verifySchema = await Bun.file(join(ROOT, 'prompts/guide-verify.schema.json')).text();
    const read = async (path: string) => {
      const f = Bun.file(join(cwd, path));
      return (await f.exists()) ? f.text() : null;
    };
    const ask = async (text: string) => {
      const v = await claude(verifyPrompt + text, { cwd, worktrees, procs, spent, schema: verifySchema, model: check.model, minutes: 10 });
      return v.structured_output ?? JSON.parse(v.result);
    };
    try {
      return JSON.stringify(await verifyGuideNotes(out, { read, ask }));
    } catch (e) {
      return JSON.stringify({ ...out, verify_error: (e as Error).message });
    }
  }
  if (check.key !== 'taste') return JSON.stringify(out);

  // A second, skeptical pass drops comparisons where the prior art doesn't do the same job.
  const verifyPrompt = await Bun.file(join(ROOT, 'prompts/taste-verify.md')).text();
  const verifySchema = await Bun.file(join(ROOT, 'prompts/taste-verify.schema.json')).text();
  const read = async (sha: string, path: string) => {
    const r = await run(['git', 'show', `${sha}:${path}`], cwd);
    return r.code === 0 ? r.out : null;
  };
  const ask = async (findings: string) => {
    const v = await claude(verifyPrompt + findings, { cwd, worktrees, procs, spent, schema: verifySchema, minutes: 15 });
    return v.structured_output ?? JSON.parse(v.result);
  };
  try {
    return JSON.stringify(await verifyTaste(out, { read, ask }));
  } catch (e) {
    return JSON.stringify({ ...out, verify_error: (e as Error).message });
  }
}

/** Saves what a findings check wrote, so the page can offer it after the worktree is gone. Returns a line for the output when that fails. */
async function saveToolFindings(check: Check, pr: PRDetail, path: string, reviewId: number): Promise<string> {
  if (!check.findings) return '';
  if (!existsSync(path)) return `\n\n_${check.label} wrote no findings file, so there's nothing to post from here._`;
  try {
    const findings = parseFindings(JSON.parse(await Bun.file(path).text()), await fetchDiff(pr.url));
    // A check that posted its own review already put every finding on the PR, so the page doesn't offer them again.
    const posted = check.posts && findings.length ? [{ url: null, at: new Date().toISOString(), ids: findings.map((f) => f.id) }] : [];
    saveFindings({ reviewId, key: check.key, headSha: pr.headSha, findings, posted });
    return '';
  } catch (e) {
    return `\n\n_Couldn't read ${check.label}'s findings file: ${(e as Error).message}_`;
  }
}

// Runs going on in this server, so Stop can reach their Claude processes.
interface Live {
  stopped: boolean;
  /** `said` is the last line a command step wrote to stderr, kept so a stopped step shows where it was. */
  steps: Map<string, { stopped: boolean; procs: Set<Proc>; said?: string }>;
  mark: (key: string) => void;
}
const live = new Map<number, Live>();

/** Whether this server is running review `id` now. */
export const reviewRunning = (id: number) => live.has(id);
export const STOPPED = 'Stopped by you';
/** A stopped step's output: STOPPED, then where it had got to when it has said. */
export const stoppedOutput = (said?: string) => (said ? `${STOPPED}. Last it said: ${said}` : STOPPED);

/** Stops a running review, or just one of its steps. Kills the step's Claude processes; the worktree is cleaned up as usual. */
export function stopReview(url: string, key?: string): boolean {
  const r = listReviews(url).find((x) => x.status === 'running');
  const ctl = r && live.get(r.id);
  if (!ctl) return false;
  if (!key) ctl.stopped = true;
  for (const [k, sc] of ctl.steps) {
    if (key && k !== key) continue;
    sc.stopped = true;
    for (const p of sc.procs) p.kill();
    ctl.mark(k);
  }
  return true;
}

/**
 * The steps a partial run starts from: the ones it redoes go back to queued; the rest keep their result,
 * without a cost (this run didn't spend it), and say which commit they read when that isn't `headSha`.
 * A check the config no longer has (the merge call the brief replaced) isn't carried forward.
 */
export function carrySteps(base: Review, only: string[], checkKeys: string[], headSha: string): ReviewStep[] {
  const read = base.headSha === headSha ? undefined : base.headSha;
  return base.steps
    .filter((x) => x.key !== 'gate' && x.key !== 'worktree' && checkKeys.includes(x.key))
    .map((x) =>
      only.includes(x.key)
        ? { ...x, status: 'queued' as const, output: undefined, startedAt: undefined, endedAt: undefined, costUsd: undefined, headSha: undefined }
        : { ...x, costUsd: undefined, headSha: x.headSha ?? read },
    );
}

/**
 * Start a review in the background and return its id. One review per PR runs at a time.
 * With `only`, just those checks run. Given run `from`, every other step is copied from it, so adding
 * an optional check or redoing one section doesn't redo the rest; without it, the run has only those checks.
 * `acrossHeads` lets `from` be on an older commit (auto's re-runs); its carried steps say which commit they read.
 */
export async function startReview(url: string, extras: string[], only: string[] = [], from?: number, acrossHeads = false): Promise<number> {
  const past = listReviews(url);
  const running = past.find((r) => r.status === 'running');
  if (running) return running.id;
  const [pr, config] = await Promise.all([fetchPR(url), loadConfig()]);
  const base = only.length ? past.find((r) => r.id === from) : undefined;
  if (only.length && from !== undefined && !base) throw new Error('There is no earlier run to keep the other steps from, so run everything instead.');
  // Mixing results from two different heads would hide that some of them are stale, unless each carried
  // step says which commit it read (`headSha`), as auto's light re-runs do.
  const crossing = !!base && base.headSha !== pr.headSha;
  if (crossing && !acrossHeads) throw new Error(`The PR has new commits since run ${base.id}, so run everything instead.`);
  const mine = !!viewer() && pr.author === viewer();
  const wanted = config.checks.filter((c) => !(mine && c.skipOnMine));
  // A check that posts to GitHub runs only when picked by name, never as part of a plain or automatic run.
  const checks = only.length ? wanted.filter((c) => only.includes(c.key)) : wanted.filter((c) => (!c.optional && !c.posts) || extras.includes(c.key));
  if (!checks.length) throw new Error(`None of ${only.join(', ')} is a check in your config.`);
  const fresh = (c: Check): ReviewStep => ({ key: c.key, label: c.label, status: 'queued' });
  const kept = base ? carrySteps(base, only, config.checks.map((c) => c.key), pr.headSha) : [];
  const steps: ReviewStep[] = [
    { key: 'gate', label: 'Bug pass', status: 'queued' },
    { key: 'worktree', label: 'Worktree', status: 'queued' },
    ...(base ? [...kept, ...checks.filter((c) => !kept.some((x) => x.key === c.key)).map(fresh)] : checks.map(fresh)),
  ];
  // What people and other AI reviewers already said, so Check and Taste don't repeat it.
  const said = checks.some((c) => HEARS_SAID.has(c.key)) ? await fetchComments(url).then((c) => saidLines(c)).catch((e) => `Couldn't read the PR's comments: ${(e as Error).message}`) : '';
  const id = createReview(url, pr.headSha, steps);
  const now = () => new Date().toISOString();
  const set = (key: string, patch: Partial<ReviewStep>) => {
    const s = steps.find((x) => x.key === key)!;
    Object.assign(s, patch);
    saveStep(id, s);
  };

  // The gate only needs the label or a Copilot review, so it answers right away. It never stops the rest.
  const labelled = !!config.reviewedLabel && pr.labels.includes(config.reviewedLabel);
  const reviewed = labelled || pr.copilotReviewed;
  const via = labelled ? 'label' : pr.copilotReviewed ? 'copilot' : null;
  set('gate', { status: 'done', startedAt: now(), endedAt: now(), output: JSON.stringify({ reviewed, via, label: config.reviewedLabel ?? null }) });

  // A stopped step shows as skipped straight away, before its process has finished dying.
  const ctl: Live = {
    stopped: false,
    steps: new Map(checks.map((c) => [c.key, { stopped: false, procs: new Set<Proc>() }])),
    mark: (key) => {
      const st = steps.find((x) => x.key === key);
      if (st && (st.status === 'running' || st.status === 'queued')) set(key, { status: 'skipped', endedAt: now(), output: stoppedOutput(ctl.steps.get(key)?.said) });
    },
  };
  live.set(id, ctl);
  const finish = (status: 'done' | 'failed', error?: string) => {
    live.delete(id);
    finishReview(id, ctl.stopped ? 'failed' : status, ctl.stopped ? STOPPED : error);
  };

  (async () => {
    const checkout = config.checkouts[pr.repo] && expand(config.checkouts[pr.repo]);
    if (!checkout || !existsSync(checkout)) {
      const msg = noCheckout(pr.repo);
      for (const s of steps) if (s.status === 'queued') set(s.key, { status: 'failed', output: msg });
      return finish('failed', msg);
    }
    mkdirSync(join(HOME, 'worktrees'), { recursive: true });
    const worktrees = realpathSync(join(HOME, 'worktrees'));
    const dir = join(worktrees, `${pr.repo.replace('/', '-')}-${pr.number}-${id}`);
    try {
      set('worktree', { status: 'running', startedAt: now() });
      // Fetching only moves remote refs; the clone's own checked-out branch and files stay as they are.
      await serial(checkout, async () => {
        await git(checkout, ['fetch', '--quiet', 'origin', `pull/${pr.number}/head`, pr.baseRef]);
        await git(checkout, ['worktree', 'add', '--detach', '--quiet', dir, pr.headSha]);
      });
      set('worktree', { status: 'done', endedAt: now(), output: `${dir} at ${pr.headSha.slice(0, 10)}, from ${checkout}` });
    } catch (e) {
      const msg = (e as Error).message;
      set('worktree', { status: 'failed', endedAt: now(), output: msg });
      for (const s of steps) if (s.status === 'queued') set(s.key, { status: 'skipped', output: 'no worktree' });
      return finish('failed', msg);
    }

    await Promise.all(
      checks.map(async (c) => {
        const why = c.optional ? unavailable(c) : null;
        const sc = ctl.steps.get(c.key)!;
        if (sc.stopped || ctl.stopped) return ctl.mark(c.key);
        if (why) return set(c.key, { status: 'skipped', output: why });
        if (c.needsInPR && !existsSync(join(dir, c.needsInPR)))
          return set(c.key, { status: 'skipped', output: `This PR's branch doesn't have ${c.needsInPR} yet. Rebasing it on its base branch may bring it in.` });
        set(c.key, { status: 'running', startedAt: now() });
        const spent = newSpent();
        const cost = () => (spent.known ? { costUsd: spent.usd } : {});
        try {
          // A command step's latest stderr line shows on the running step, so a long one visibly moves.
          const onErr = (soFar: string) => {
            const line = lastLine(soFar);
            if (!line || line === sc.said || sc.stopped) return;
            sc.said = line;
            set(c.key, { output: line });
          };
          const output = await runCheck(c, pr, dir, worktrees, config.red ?? [], id, sc.procs, said, onErr, spent);
          if (sc.stopped) return ctl.mark(c.key);
          set(c.key, { status: 'done', endedAt: now(), output, ...cost() });
        } catch (e) {
          if (sc.stopped) return ctl.mark(c.key);
          set(c.key, { status: 'failed', endedAt: now(), output: (e as Error).message, ...cost() });
        }
      }),
    );

    // The brief runs beside the bug hunt (relay's reviewer, or Check), so a finding that would break users
    // raises the lane once both are in. It starts again from the AI's own answer, so a rerun that clears
    // the finding lowers it back.
    const br = steps.find((s) => s.key === 'brief');
    const hunt = steps.find((s) => s.key === 'relay') ?? steps.find((s) => s.key === 'check');
    const redid = (k: string) => checks.some((c) => c.key === k);
    if (br?.status === 'done' && hunt?.status === 'done' && (redid('brief') || redid(hunt.key))) {
      const prev = JSON.parse(br.output!);
      const floor = pathFloor(pr.files.map((f) => f.path), config.red ?? []);
      const out = JSON.parse(hunt.output!);
      const findings = hunt.key === 'relay' ? laneFindings(out) : out.findings;
      if (prev.ai) set('brief', { output: JSON.stringify({ ...decideLane(prev.ai, floor, findings), floor, touches: touches(pr.files, config.red ?? []) }) });
    }

    // Throw the worktree away. --force because checks may leave scratch files behind.
    await serial(checkout, async () => {
      await run(['git', 'worktree', 'remove', '--force', dir], checkout);
      rmSync(dir, { recursive: true, force: true });
      await run(['git', 'worktree', 'prune'], checkout);
    });
    finish(steps.some((s) => s.status === 'failed') ? 'failed' : 'done');
  })().catch((e) => finish('failed', (e as Error).message));

  return id;
}

export { listReviews, type Review };
