// Your settings live in ~/.gh-review/config.json, outside the repo, so each person keeps their own
// repos, checks and actions. Without one, the app runs on config.example.json.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { Action } from './actions';
import type { Auto } from './auto';
import type { RelayAuto } from './relay';
import { relayReviewCheck } from './relayreview';
import { HOME } from './db';
import type { RedPath } from './signal';

export const ROOT = join(import.meta.dir, '..');
export const CONFIG = process.env.GH_REVIEW_CONFIG ?? join(HOME, 'config.json');
export const EXAMPLE = join(ROOT, 'config.example.json');

export interface Check {
  key: string;
  label: string;
  /** A prompt file under prompts/ (or your own path), or a slash command with {url} filled in. Not needed with `command`. */
  prompt?: string;
  /** JSON schema file; when set the check returns JSON instead of markdown. */
  schema?: string;
  /** Off unless you tick it for a run. */
  optional?: boolean;
  /** Shown next to an optional check's checkbox. */
  hint?: string;
  /** Extra system prompt, for slash commands written for an interactive session. */
  note?: string;
  /** Which Claude model runs it, like sonnet. Defaults to the config's `model`, else whatever claude -p uses. */
  model?: string;
  /** Left out on your own PRs, like Signal, which only answers whether to approve. */
  skipOnMine?: boolean;
  /** Run this program in the worktree instead of Claude, like ["my-reviewer", "{url}"]. Its output is the step's result. */
  command?: string[];
  /** The check writes findings you can pick and post, as JSON to the file in $GH_REVIEW_FINDINGS. */
  findings?: boolean;
  /** A file the check needs on this machine, like the skill it runs. Without it the check is skipped. */
  needs?: string;
  /** A file the check needs in the PR's own branch, like a repo command it runs. Without it the check is skipped. */
  needsInPR?: string;
  /** The command posts its own review to GitHub, like a skill run with permission to comment. It gets your real gh
   * and git instead of the read-only ones, so only set it on a command you trust to post. */
  posts?: boolean;
  /** How long it may run before it's stopped. Defaults to 20 minutes, or 45 for an optional check. */
  minutes?: number;
}

/** A remote test box per PR that a label starts and a bot comment reports on, like a preview deploy. */
export interface Session {
  /** What the buttons call it, as in Test on Depot. Defaults to "a test box". */
  name?: string;
  /** The label that starts the box. Removing it stops the box. */
  label: string;
  /** Text in the bot's comment once the box is up, and once it has ended. */
  up: string;
  ended: string;
  /** How to reach a box that's up, run in your checkout, with {number} and {sandbox} filled in. Optional. */
  open?: string[];
  /** Minutes a box lives, for the "minutes left" hint. Optional. */
  ttl?: number;
}

/** The one checkout where Run locally puts a PR, and the command that serves it. */
export interface Local {
  /** A clone kept for this, apart from the one you work in, like "~/src/repo-local". */
  dir: string;
  /** Started in `dir` after the checkout, left running until the slot moves, like ["bin/dev"]. */
  start: string[];
}

/** relay (n8agrin/relay), whose whole pipeline the board's Relay button runs on a PR. */
export interface Relay {
  /** The command, with {url}, {repo} and {number} filled in, like ["~/src/relay/relay", "run", "--repo", "{repo}", "{number}"].
   * Defaults to `relay run` from your PATH. */
  command?: string[];
  /** Start relay by itself on each PR of yours opened after this is turned on, once per PR, like {"repos": ["owner/repo"]}. Off without it. */
  auto?: RelayAuto;
  /** Set to false to keep Check and Taste as the bug hunt on other people's PRs instead of relay's read-only reviewer. */
  review?: boolean;
  /** The Claude model for every relay run started here, like sonnet: `--model` on relay review, $RELAY_MODEL on relay run.
   * Defaults to agent.model in your relay.yaml, else Claude Code's. */
  model?: string;
}

export interface Config {
  /** The Claude model for every review check that doesn't name its own, like sonnet. Defaults to whatever claude -p uses. */
  model?: string;
  /** Where your clone of each repo lives, like {"owner/repo": "~/src/repo"}. Reviews and chats check out worktrees from it. */
  checkouts: Record<string, string>;
  /** A label that means someone already ran a bug pass. */
  reviewedLabel?: string;
  /** The repo a bare PR number means when you import one. Defaults to the first repo under checkouts. */
  defaultRepo?: string;
  /** Areas where a change needs a careful read, like "billing" or "auth and roles". Check and Signal are told about them. */
  danger?: string[];
  /** The app to open GitHub links in, like "Google Chrome". Defaults to your default browser. */
  browser?: string;
  checks: Check[];
  /** The checks Run review on the board runs, by key, like ["bughunt"]. Without it the board runs the usual review. */
  boardReview?: string[];
  /** Paths that make a PR red whatever the AI says. */
  red?: RedPath[];
  /** Per-PR commands bound to Shift plus a key. */
  actions?: Action[];
  /** Test boxes per repo, like {"owner/repo": {"label": "preview", ...}}. Adds Test on Depot to Today. */
  sessions?: Record<string, Session>;
  /** Run locally per repo, like {"owner/repo": {"dir": "~/src/repo-local", "start": ["bin/dev"]}}. One PR at a time. */
  local?: Record<string, Local>;
  /** Review each new request as it arrives, like {"perDay": 20, "atOnce": 2}. Off without it. */
  auto?: Auto;
  /** Puts a Relay button on the board's cards. relay pushes fixes and comments on the PR, so it's off without this. */
  relay?: Relay;
}

export const expand = (p: string) => p.replace(/^~(?=\/|$)/, homedir());

/** Prompt and schema paths are relative to the app unless they start with ~ or /. */
export const appPath = (p: string) => (isAbsolute(expand(p)) ? expand(p) : join(ROOT, p));

/** Which file the settings come from. */
export const configFile = () => (existsSync(CONFIG) ? CONFIG : EXAMPLE);

/** The brief check, which took over from the merge call, Signal, Where you can help and Description vs change. */
export const BRIEF: Check = { key: 'brief', label: 'Brief', prompt: 'prompts/brief.md', schema: 'prompts/brief.schema.json' };
const REPLACED = new Set(['merge', 'signal', 'help', 'description']);

/** An older config's merge, signal, help and description checks become one brief, where the first of them was. */
export function upgradeChecks(checks: Check[]): Check[] {
  if (checks.some((c) => c.key === 'brief') || !checks.some((c) => REPLACED.has(c.key))) return checks.filter((c) => !REPLACED.has(c.key));
  const at = checks.findIndex((c) => REPLACED.has(c.key));
  const rest = checks.filter((c) => !REPLACED.has(c.key));
  return [...rest.slice(0, at), BRIEF, ...rest.slice(at)];
}

// How this works and Narration retold what the file summaries already say, so no run makes them any more.
const RETIRED = new Set(['explain', 'narrate']);
// relay's reviewer is the bug hunt, with a refuter behind every finding. Taste asks a different question, so it stays.
const REPLACED_BY_RELAY = new Set(['check']);

/** With relay in your config, its read-only reviewer takes the place of Check, where Check was. */
export function relayChecks(checks: Check[], relay?: Relay): Check[] {
  const kept = checks.filter((c) => !RETIRED.has(c.key));
  if (!relay || relay.review === false) return kept;
  if (kept.some((c) => c.key === 'relay')) return kept.filter((c) => !REPLACED_BY_RELAY.has(c.key));
  const at = kept.findIndex((c) => REPLACED_BY_RELAY.has(c.key));
  const rest = kept.filter((c) => !REPLACED_BY_RELAY.has(c.key));
  const i = at === -1 ? rest.length : at;
  return [...rest.slice(0, i), relayReviewCheck(relay), ...rest.slice(i)];
}

/** Read on every call, so edits to the file apply without a restart. */
export async function loadConfig(): Promise<Config> {
  const c: Config = await Bun.file(configFile()).json();
  return { ...c, checks: withModel(relayChecks(upgradeChecks(c.checks ?? []), c.relay), c.model) };
}

/** Gives each Claude check without a model of its own the config's `model`. A command check picks its own. */
export const withModel = (checks: Check[], model?: string): Check[] =>
  model ? checks.map((c) => (c.command || c.model ? c : { ...c, model })) : checks;

/** What the pages need from your config. */
export async function pageConfig() {
  const c = await loadConfig();
  return { reviewedLabel: c.reviewedLabel ?? null, boardReview: c.boardReview ?? [], relay: !!c.relay, defaultRepo: c.defaultRepo ?? Object.keys(c.checkouts ?? {}).find((r) => r !== 'owner/repo') ?? null };
}

/** Used when your config doesn't list danger areas. */
export const DANGER = ['auth and permissions', 'billing and payments', 'data migrations and schema', 'the public API'];

/** The line to show when a PR's repo has no clone set up. */
export const noCheckout = (repo: string) => `No local checkout for ${repo}. Add its path under "checkouts" in ${CONFIG.replace(homedir(), '~')}.`;
