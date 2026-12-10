// Which pipeline stage one of your own PRs is in. Everything comes from GitHub plus the review
// runs kept here, so nothing has to be moved by hand: when the PR changes, the stage changes.
import { listReviews, type Review } from './db';
import { loadFindings } from './findings';
import type { MyPR } from './github';
import { loadConfig } from './config';

export type StageKey = 'hunt' | 'waiting' | 'out' | 'blocked' | 'ship';

/** What to do about a PR in its stage. Merging happens on GitHub; the app only opens the page. */
export type Next = 'merge' | 'unblock' | 'hunt' | 'nudge' | 'await';

export interface Stage {
  key: StageKey;
  /** One sentence on why it's here. */
  why: string;
  next: Next;
  /** Open findings from the newest bug pass on this head. */
  findings: number;
  /** A bug pass happened, but on an older head. */
  stalePass: boolean;
  /** relay's risk tier from its relay:risk-* label, when it has one. */
  risk?: Tier;
  /** Approved once, waiting for the second approval relay's high tier needs. */
  secondApproval?: boolean;
  /** relay's pipeline has run on the PR at least once, so the board offers to run it again. */
  relayRan: boolean;
  /** Every reason a Blocked PR is blocked, most urgent first: the board shows the first and lists the rest on hover. Empty outside Blocked. */
  blockers: Blocker[];
}

/** One reason a PR is Blocked; the board shows a badge for each. */
export type Blocker = 'ci' | 'conflict' | 'changes' | 'security' | 'stuck';

/** Most urgent first, with the sentence the card's why opens with. */
const BLOCKERS: { key: Blocker; why: string; holds: (pr: StagePR, relay: Relay) => boolean }[] = [
  { key: 'security', why: 'relay found a security problem', holds: (_, relay) => relay.securityOpen },
  { key: 'ci', why: 'CI is failing', holds: (pr) => pr.ci === 'failure' },
  { key: 'conflict', why: 'It conflicts with its base', holds: (pr) => pr.mergeable === 'CONFLICTING' },
  { key: 'changes', why: 'Changes were requested', holds: (pr) => pr.reviewDecision === 'CHANGES_REQUESTED' },
  { key: 'stuck', why: 'relay review stopped at its round cap, so the approach needs a rethink', holds: (_, relay) => relay.stuck },
];

export type Tier = 'low' | 'medium' | 'high';

/** What relay's labels say about a PR. relay (n8agrin/relay) keeps at most one label per family; its own docs/SPEC.md lists them. */
export interface Relay {
  risk?: Tier;
  reviewing: boolean;
  clean: boolean;
  stuck: boolean;
  securityOpen: boolean;
  needsHuman: boolean;
  e2eFailed: boolean;
  approved: boolean;
  /** Any stage of relay's pipeline has labelled the PR. relay:generated alone doesn't count: generate opens the PR, it isn't a run. */
  ran: boolean;
}

const RISK: Tier[] = ['low', 'medium', 'high'];

/** Reads relay's labels. Two risk labels can only mean one was added by hand, so the riskier one stands. */
export function relayOf(labels: string[]): Relay {
  const has = (l: string) => labels.includes(`relay:${l}`);
  let risk: Tier | undefined;
  for (const t of RISK) if (has(`risk-${t}`)) risk = t;
  return {
    risk,
    reviewing: has('reviewing'),
    clean: has('review-clean'),
    stuck: has('review-stuck'),
    securityOpen: has('security-open'),
    needsHuman: has('needs-human'),
    e2eFailed: has('e2e-fail'),
    // relay:merge-ready is the label's old name.
    approved: has('approved') || has('merge-ready'),
    ran: labels.some((l) => l.startsWith('relay:') && l !== 'relay:generated'),
  };
}

/** Left to right, which is how the board lays them out: the lanes that need you first, then Out for review and Ship at the end. */
export const STAGES: { key: StageKey; label: string; rule: string }[] = [
  { key: 'hunt', label: 'Hunt', rule: 'no bug pass on the current head' },
  { key: 'waiting', label: 'Waiting', rule: 'still on you: nobody asked or assigned, a draft, ready to test, or relay not passed' },
  { key: 'blocked', label: 'Blocked', rule: 'red CI, a conflict, changes requested, or relay stuck or security open' },
  { key: 'out', label: 'Out for review', rule: 'ready, someone asked or assigned, relay passed, CI not red: on others now' },
  { key: 'ship', label: 'Ship', rule: 'approved (twice for relay high risk) or relay approved, nothing in the way' },
];

/** What the review runs kept here say about one PR's bug passes. */
export interface HuntEvidence {
  /** A findings check finished on the PR's current head. */
  passOnHead: boolean;
  /** A findings check finished on an older head. */
  passBefore: boolean;
  /** Findings from the newest pass on the current head. */
  findings: number;
  /** The reviewed label is on the PR: somebody's bug pass, whatever the head. */
  labelled: boolean;
}

/** Why a PR with someone asked is still on you, or '' when it's out for review. relay's labels stay on the PR when
 * the head moves, so a pass carries across a merge from main; a new relay run takes it back while it runs. */
function stillOnYou(pr: StagePR, relay: Relay): string {
  if (pr.isDraft) return 'it is still a draft';
  if (relay.reviewing) return "relay's review loop is running on it";
  if (relay.needsHuman) return 'it is ready for you to test';
  if (relay.e2eFailed) return 'relay e2e failed';
  if (!relay.clean) return relay.ran ? 'relay has not passed yet' : 'relay has not run on it';
  return '';
}

type StagePR = Pick<MyPR, 'isDraft' | 'ci' | 'reviewDecision' | 'mergeable' | 'waitingOn' | 'autoMerge'> & { labels?: string[]; approvals?: number };

const ciWord = (ci: StagePR['ci']) => (ci === 'success' ? 'CI green' : ci === 'pending' ? 'CI still running' : ci === 'failure' ? 'CI red' : 'no CI');

/** The stage, from the PR as GitHub shows it and the bug passes kept here. Pure, so the rules are easy to test. */
export function stageOf(pr: StagePR, ev: HuntEvidence): Stage {
  const relay = relayOf(pr.labels ?? []);
  const base = { findings: ev.passOnHead ? ev.findings : 0, stalePass: !ev.passOnHead && !ev.labelled && !relay.clean && ev.passBefore, relayRan: relay.ran, blockers: [] as Blocker[], ...(relay.risk ? { risk: relay.risk } : {}) };
  // relay's clean review counts as a bug pass, like the reviewed label.
  const passed = ev.labelled || ev.passOnHead || relay.clean;
  const blockers = BLOCKERS.filter((b) => b.holds(pr, relay));
  if (blockers.length) {
    const [first, ...rest] = blockers.map((b) => b.why);
    const also = rest.length ? `, and ${rest.map((w) => (/^[A-Z][a-z]/.test(w) ? w.charAt(0).toLowerCase() + w.slice(1) : w)).join(', and ')}` : '';
    return { ...base, key: 'blocked', next: 'unblock', blockers: blockers.map((b) => b.key), why: `${first}${also}. Nothing moves until that's sorted.` };
  }
  // With auto-merge on, GitHub merges it by itself, so the card doesn't ask you to.
  const ship = (why: string): Stage => (pr.autoMerge ? { ...base, key: 'ship', next: 'await', why: `${why} Auto-merge is on, so GitHub merges it once it can.` } : { ...base, key: 'ship', next: 'merge', why: `${why} It can merge now.` });
  if (!pr.isDraft && relay.approved) return ship(`relay is done and the approvals are in on the head, ${ciWord(pr.ci)}.`);
  if (!pr.isDraft && pr.reviewDecision === 'APPROVED') {
    // GitHub's approval may be one person's; relay's high tier needs two on the head.
    if (relay.risk === 'high' && (pr.approvals ?? 0) < 2) {
      const why = 'Approved, but relay rates it high risk, which needs a second approval.';
      const still = stillOnYou(pr, relay);
      if (pr.waitingOn.length && !still) return { ...base, key: 'out', next: 'await', secondApproval: true, why: `${why} Waiting on ${pr.waitingOn.join(', ')}.` };
      return { ...base, key: 'waiting', next: 'nudge', secondApproval: true, why: `${why}${pr.waitingOn.length ? ` Waiting on ${pr.waitingOn.join(', ')}, but ${still}.` : ''}` };
    }
    return ship(`Approved, ${ciWord(pr.ci)}${passed ? ', bug pass done' : ''}.`);
  }
  // Out for review: ready, someone else asked or assigned, and relay passed with nothing left for you to test.
  if (pr.waitingOn.length && !stillOnYou(pr, relay)) return { ...base, key: 'out', next: 'await', why: `relay passed. Waiting on ${pr.waitingOn.join(', ')}.` };
  if (relay.reviewing) return { ...base, key: 'hunt', next: 'hunt', why: "relay's review loop is running on it." };
  if (!passed) return { ...base, key: 'hunt', next: 'hunt', why: ev.passBefore ? 'The last bug pass was on an older head.' : 'No bug pass yet.' };
  // Findings don't hold a PR back here: they're on the PR for Claude's auto fix, so the count just rides on the card.
  const open = base.findings ? ` ${base.findings === 1 ? '1 finding' : `${base.findings} findings`} from the bug pass on this head.` : '';
  const test = relay.needsHuman ? 'Ready for you to test. ' : '';
  if (pr.waitingOn.length) return { ...base, key: 'waiting', next: 'nudge', why: `Waiting on ${pr.waitingOn.join(', ')}, but ${stillOnYou(pr, relay)}.${open}` };
  if (pr.isDraft) return { ...base, key: 'waiting', next: 'nudge', why: `${test}Draft, ${ciWord(pr.ci)}.${open}` };
  return { ...base, key: 'waiting', next: 'nudge', why: `${test}Bug pass done, nobody asked to review it yet.${open}` };
}

/** Steps that count as a bug pass: checks that write findings, and the toolkit's own Check. */
export function huntEvidence(pr: Pick<MyPR, 'headSha' | 'labels'>, reviews: Review[], findingsKeys: string[], reviewedLabel: string | null, findingsOf: (reviewId: number, key: string) => number): HuntEvidence {
  const keys = new Set([...findingsKeys, 'check']);
  const ev: HuntEvidence = { passOnHead: false, passBefore: false, findings: 0, labelled: !!reviewedLabel && pr.labels.includes(reviewedLabel) };
  // Newest first, so the first pass on the current head is the one whose findings count.
  for (const r of reviews) {
    const done = r.steps.filter((s) => keys.has(s.key) && s.status === 'done');
    if (!done.length) continue;
    if (r.headSha !== pr.headSha) {
      ev.passBefore = true;
      continue;
    }
    if (ev.passOnHead) continue;
    ev.passOnHead = true;
    ev.findings = done.reduce((n, s) => n + findingsOf(r.id, s.key), 0);
  }
  return ev;
}

/** How many findings one finished step left. Check keeps them in its output; findings checks write a file. */
function countFindings(review: Review, key: string): number {
  if (key === 'check') {
    const step = review.steps.find((s) => s.key === key);
    try {
      const out = JSON.parse(step?.output ?? '');
      return Array.isArray(out.findings) ? out.findings.length : 0;
    } catch {
      return 0;
    }
  }
  return loadFindings(review.id, key)?.findings.length ?? 0;
}

/** A stage per PR url, for the board. */
export async function stagesFor(prs: MyPR[]): Promise<Record<string, Stage>> {
  const config = await loadConfig();
  const findingsKeys = config.checks.filter((c) => c.findings).map((c) => c.key);
  const out: Record<string, Stage> = {};
  for (const pr of prs) {
    const reviews = listReviews(pr.url);
    const ev = huntEvidence(pr, reviews, findingsKeys, config.reviewedLabel ?? null, (id, key) => countFindings(reviews.find((r) => r.id === id)!, key));
    out[pr.url] = stageOf(pr, ev);
  }
  return out;
}
