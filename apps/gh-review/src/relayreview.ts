// relay's reviewer (n8agrin/relay) as the bug hunt on other people's PRs. `relay review --dry-run --json`
// runs its hunter and refuter and prints the receipt it would have posted; it posts nothing, pushes nothing
// and fixes nothing. Its findings replace Check and Taste, so every note on the page has one source.
import type { Check, Relay } from './config';

export type Severity = 'important' | 'nit' | 'pre-existing';
export const SEVERITIES: Severity[] = ['important', 'nit', 'pre-existing'];

export interface RelayFinding {
  id: string;
  sev: Severity;
  /** The finding in one line. */
  title: string;
  /** Why it was flagged: the scenario and what the refuter couldn't disprove. */
  body: string;
  file: string;
  /** "40" or "40-52", at the PR head, as the rest of the page writes lines. */
  lines: string;
  /** Other places with the same problem, as path:line. */
  instances: string[];
}

export interface RelayReview {
  findings: RelayFinding[];
  backend: string;
  headSha: string;
  costUsd: number;
  /** Set when relay skipped the round, with its reason. */
  skipped?: string;
}

/** The check that runs relay's reviewer, from the relay binary your config already names. */
export function relayReviewCheck(relay: Relay): Check {
  const bin = relay.command?.[0] ?? 'relay';
  return {
    key: 'relay',
    label: 'relay review',
    command: [bin, 'review', '--repo', '{repo}', '--dry-run', '--json', '--force', ...(relay.model ? ['--model', relay.model] : []), '{number}'],
    // Your own PRs get relay's whole pipeline from the board, which posts its findings on the PR.
    skipOnMine: true,
    minutes: 30,
  };
}

const str = (x: unknown) => (typeof x === 'string' ? x.trim() : '');

/** Reads what `relay review --json` printed. Throws when it isn't a receipt, so the step shows as failed. */
export function parseRelayReview(out: string): RelayReview {
  let r: any;
  try {
    r = JSON.parse(out);
  } catch {
    throw new Error(`relay review didn't print a receipt: ${out.trim().slice(0, 300) || '(nothing)'}`);
  }
  if (typeof r?.skipped === 'string') return { findings: [], backend: '', headSha: '', costUsd: 0, skipped: r.skipped };
  if (r?.status === 'error') throw new Error(`relay review failed: ${str(r.error) || 'no reason given'}`);
  if (!Array.isArray(r?.findings) && typeof r?.head_sha !== 'string') throw new Error('relay review printed JSON that is not a receipt');
  const findings = (Array.isArray(r.findings) ? r.findings : [])
    // A finding relay already counts as fixed or answered isn't something to send the author.
    .filter((f: any) => str(f?.title) && str(f?.file) && !str(f?.answer) && !str(f?.cleared))
    .map((f: any, i: number): RelayFinding => {
      const line = Number(f.line) || 0;
      const end = Number(f.end_line) || 0;
      return {
        id: str(f.id) || `f${i + 1}`,
        sev: SEVERITIES.includes(f.sev) ? f.sev : 'nit',
        title: str(f.title),
        body: str(f.body),
        file: str(f.file),
        lines: line ? (end > line ? `${line}-${end}` : String(line)) : '',
        instances: (Array.isArray(f.instances) ? f.instances : []).map((x: any) => (str(x?.file) ? `${str(x.file)}${x.line ? `:${x.line}` : ''}` : '')).filter(Boolean),
      };
    })
    .sort((a: RelayFinding, b: RelayFinding) => SEVERITIES.indexOf(a.sev) - SEVERITIES.indexOf(b.sev));
  return { findings, backend: str(r.backend), headSha: str(r.head_sha), costUsd: Number(r.cost_usd) || 0 };
}

/** relay's Important findings in the shape the lane reads Check's, so one that would break users raises the lane. */
export function laneFindings(review: RelayReview) {
  return review.findings.filter((f) => f.sev === 'important').map((f) => ({ file: f.file, lines: f.lines, color: 'red', note: f.title, scenario: f.body }));
}
