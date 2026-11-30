#!/usr/bin/env bun
// Runs the nate-bug-hunt skill on one PR as a gh-review check, the same way the skill runs itself:
// a cold headless session does the hunt (the skill's step 0 flags), then the skill's own hunt.py
// renders and posts the review, so what lands on GitHub is the skill's format, not a copy of it.
// Run from the PR head's worktree: bin/bug-hunt.ts <pr number>. Prints the skill's review.md.
// Set it up as a command check with "posts": true and "findings": true (README, Bug hunt on the board).
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SKILL = process.env.BUG_HUNT_SKILL ?? join(homedir(), '.claude/skills/nate-bug-hunt');
const HUNT = join(SKILL, 'scripts/hunt.py');
const ALLOWED = 'Agent,Read,Write,Glob,Grep,Bash(python3:*),Bash(git:*),Bash(gh:*),Bash(ls:*),Bash(cat:*),Bash(sed:*),Bash(grep:*),Bash(wc:*),Bash(head:*),Bash(tail:*),Bash(sleep:*)';

const fail = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

async function sh(cmd: string[]) {
  const p = Bun.spawn(cmd, { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

const pr = process.argv[2];
if (!/^\d+$/.test(pr ?? '')) fail('usage: bug-hunt.ts <pr number>');
if (!existsSync(HUNT)) fail(`The nate-bug-hunt skill isn't at ${SKILL}.`);

// 1. The hunt, in a fresh session that starts cold. It writes the run dir and labels the PR, and posts nothing.
const started = Date.now();
const hunt = await sh(['claude', '-p', `/nate-bug-hunt ${pr} --inline`, '--model', 'opus', '--permission-mode', 'auto', '--permission-prompts', 'none', '--allowedTools', ALLOWED, '--disallowedTools', 'Edit,NotebookEdit', '--strict-mcp-config', '--name', `nate-bug-hunt ${pr}`, '--output-format', 'json']);
let result: { is_error?: boolean; result?: string; total_cost_usd?: number; duration_ms?: number; permission_denials?: unknown[] } = {};
try {
  result = JSON.parse(hunt.out);
} catch {
  fail((hunt.err || hunt.out).trim().slice(-2000) || `claude exited ${hunt.code}`);
}

// 2. The run dir this hunt wrote: the newest under the worktree's .scratch, made after the session started.
const runs = join(process.cwd(), '.scratch/bug-hunt/runs');
const dir = existsSync(runs)
  ? readdirSync(runs)
      .map((d) => join(runs, d))
      .filter((d) => existsSync(join(d, 'run.json')) && statSync(join(d, 'run.json')).mtimeMs >= started)
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
  : undefined;
const tail = String(result.result ?? '').trim().split('\n').slice(-20).join('\n');
if (!dir || !existsSync(join(dir, 'findings.json'))) {
  if (/nothing to review/i.test(tail)) {
    await Bun.write(process.env.GH_REVIEW_FINDINGS || '/dev/null', JSON.stringify({ findings: [] }));
    console.log('Nothing to review on this PR.');
    process.exit(0);
  }
  fail(`The hunt finished without findings.json.\n\n${tail}`);
}

// 3. The skill renders and posts its own review. A head that moved since setup gets one --rehead retry.
const render = await sh(['python3', HUNT, 'render', '--run-dir', dir!, '--auth', 'comment']);
if (render.code) fail(`hunt.py render failed:\n${render.err || render.out}`);
let posted = await sh(['python3', HUNT, 'post', '--run-dir', dir!, '--auth', 'comment']);
if (posted.code && /head|moved|stale/i.test(posted.err + posted.out)) posted = await sh(['python3', HUNT, 'post', '--run-dir', dir!, '--auth', 'comment', '--rehead']);

// 4. The findings for gh-review, so the board can count them. They're already on the PR.
const { findings = [] } = await Bun.file(join(dir!, 'findings.json')).json();
if (process.env.GH_REVIEW_FINDINGS) {
  const out = findings.map((f: any) => ({ file: f.file, line: f.line, title: f.title, severity: f.severity, body: [f.scenario, f.fix && `Fix: ${f.fix}`].filter(Boolean).join('\n\n') }));
  await Bun.write(process.env.GH_REVIEW_FINDINGS, JSON.stringify({ findings: out }));
}

const cost = result.total_cost_usd ? `, $${result.total_cost_usd.toFixed(2)}` : '';
const mins = result.duration_ms ? `${Math.round(result.duration_ms / 60000)} min` : '';
const denials = result.permission_denials?.length ? `\n\n_The hunt was refused ${result.permission_denials.length} tool call(s), so treat it as suspect._` : '';
const post = posted.code ? `_Posting failed: ${(posted.err || posted.out).trim().slice(-500)}_` : `_${posted.out.trim().split('\n').slice(-3).join(' ')}_`;
console.log(`${await Bun.file(join(dir!, 'review.md')).text()}\n---\n\n${post}\n\n_Hunt took ${mins}${cost}. Run dir: ${dir}_${denials}`);
if (posted.code) process.exit(1);
