// Settings live in ~/.gh-runner/config.json, outside the repo. Labels default to the ones gh-review's
// `agent` config uses, so Start agent on Today and this runner agree without saying so twice.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

export const HOME = expand(process.env.GH_RUNNER_HOME ?? '~/.gh-runner');
export const ROOT = join(import.meta.dir, '..');
export const CONFIG = process.env.GH_RUNNER_CONFIG ?? join(HOME, 'config.json');

/** One repo the runner takes issues from. */
export interface Repo {
  /** Your clone of the repo. Worktrees branch from it. */
  checkout: string;
  /** Branch new work starts from. Default main. */
  base?: string;
  /** How to make the worktree, run in `checkout` with {path}, {branch} and {base} filled in, like
   * ["bin/worktree-new.mts", "{path}", "origin/{base}", "-b", "{branch}"]. Default: git worktree add. */
  worktree?: string[];
  /** The prompt file the agent gets, with {url}, {repo} and {number} filled in. Relative paths are
   * from this app's folder. Default prompts/fix.md. */
  prompt?: string;
  /** Labels that mark an issue as a bug, which then has to go red then green. Default ["bug"]. */
  bugLabels?: string[];
  /** The prompt a fresh Claude session reviews a done branch with, before the agent fixes what it finds. Relative
   * paths are from this app's folder. false skips review. Default prompts/review.md. */
  review?: string | false;
}

export interface Config {
  /** Repos to take issues from, like {"owner/repo": {"checkout": "~/src/repo"}}. */
  repos: Record<string, Repo>;
  /** The label that queues an issue. Default agent:ready. */
  ready?: string;
  /** The label while an agent works on it. Default agent:working. */
  working?: string;
  /** The label gh-review puts on your PR with a fix request, for the runner to pick up. Default agent:fix. */
  fix?: string;
  /** The label while the agent waits on you. Default agent:blocked. */
  blocked?: string;
  /** How many issues may be working or blocked at once. Default 5. */
  cap?: number;
  /** Seconds between looks at GitHub. Default 60. */
  pollSeconds?: number;
  /** Prefix for the branches agents work on. Default agent/. */
  branchPrefix?: string;
  /** The Claude model, passed on every run and resume. Default: whatever claude picks. */
  model?: string;
  /** Claude Code's --permission-mode for the agent. Default auto. */
  permissionMode?: string;
  /** Minutes with no output before a run counts as stuck and is stopped. Default 30. */
  silenceMinutes?: number;
  /** The Status to set on each GitHub project the issue is on, by agent state, matched to the project's own option
   * names ignoring case and emoji. A state left out leaves Status alone. Default {"working": "In progress"}. */
  projectStatus?: { working?: string; blocked?: string; done?: string };
  /** How many review-then-fix rounds a done run gets before it's handed to you. Default 3. */
  reviewRounds?: number;
  /** After review, take the PR out of draft and wait for its checks, handing red ones back to the agent. Default true. */
  ci?: boolean;
  /** How many times the agent gets red CI back before it's handed to you. Default 3. */
  ciRounds?: number;
  /** How long to wait for one commit's checks before handing it to you. Default 90. */
  ciMinutes?: number;
}

export type Settings = Required<Omit<Config, 'repos' | 'model' | 'projectStatus'>> & { model: string | null; projectStatus: { working?: string; blocked?: string; done?: string }; repos: Record<string, Required<Omit<Repo, 'worktree' | 'review'>> & { worktree: string[] | null; review: string | null }> };

/** The config with every default filled in and every path expanded. */
export function settle(c: Config): Settings {
  if (!c.repos || !Object.keys(c.repos).length) throw new Error(`No repos in ${CONFIG}. Start from config.example.json.`);
  const repos = Object.fromEntries(
    Object.entries(c.repos).map(([name, r]) => {
      if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error(`"${name}" is not owner/repo.`);
      if (!r?.checkout) throw new Error(`${name} has no checkout.`);
      const prompt = expand(r.prompt ?? 'prompts/fix.md');
      const review = r.review === false ? null : expand(r.review ?? 'prompts/review.md');
      return [name, { checkout: expand(r.checkout), base: r.base ?? 'main', worktree: r.worktree ?? null, prompt: isAbsolute(prompt) ? prompt : join(ROOT, prompt), bugLabels: r.bugLabels ?? ['bug'], review: review && (isAbsolute(review) ? review : join(ROOT, review)) }];
    }),
  );
  return {
    repos,
    ready: c.ready ?? 'agent:ready',
    working: c.working ?? 'agent:working',
    blocked: c.blocked ?? 'agent:blocked',
    fix: c.fix ?? 'agent:fix',
    cap: c.cap ?? 5,
    pollSeconds: c.pollSeconds ?? 60,
    branchPrefix: c.branchPrefix ?? 'agent/',
    model: c.model ?? null,
    permissionMode: c.permissionMode ?? 'auto',
    silenceMinutes: c.silenceMinutes ?? 30,
    projectStatus: c.projectStatus ?? { working: 'In progress' },
    reviewRounds: c.reviewRounds ?? 3,
    ci: c.ci ?? true,
    ciRounds: c.ciRounds ?? 3,
    ciMinutes: c.ciMinutes ?? 90,
  };
}

export async function loadConfig(): Promise<Settings> {
  if (!existsSync(CONFIG)) throw new Error(`No config at ${CONFIG}. Copy config.example.json there and list your repos.`);
  return settle(await Bun.file(CONFIG).json());
}
