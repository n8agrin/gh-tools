// While a board is open, the server takes a cheap look at your open PRs every few seconds (fetchPulse)
// and tells the open pages when one changed, so a card moves within seconds instead of minutes.
// Webhooks would need a public URL on your machine; this needs nothing.
import type { Merged, Pulse, PulsePR } from './github';

export const EVERY_MS = 15_000;
const MAX_WAIT_MS = 5 * 60_000;
/** Below this many GraphQL points left, wait for the hour to refill so the pages' own fetches keep working. */
const FLOOR = 500;

const sig = (p: PulsePR) => `${p.state} ${p.isDraft} ${p.updatedAt} ${p.ci}`;

/** The PRs that changed between two looks: new, gone, or moved on. */
export function changedPRs(prev: PulsePR[], next: PulsePR[]): string[] {
  const before = new Map(prev.map((p) => [p.url, sig(p)]));
  const after = new Map(next.map((p) => [p.url, sig(p)]));
  return [...new Set([...before.keys(), ...after.keys()])].filter((u) => before.get(u) !== after.get(u));
}

/** PRs the look saw merge. The merged search lags a merge by minutes, so these fill the Done lane until it catches up. */
export function mergedFrom(prs: PulsePR[]): Merged[] {
  return prs.filter((p) => p.state === 'MERGED' && p.mergedAt).map((p) => ({ url: p.url, repo: p.repo, number: p.number, title: p.title, mergedAt: p.mergedAt! }));
}

/** Both lists, one entry per PR, the first list's entry winning. Entries older than the merged search's two days drop. */
export function unionMerged(a: Merged[], b: Merged[], now = Date.now()): Merged[] {
  const seen = new Set(a.map((m) => m.url));
  return [...a, ...b.filter((m) => !seen.has(m.url) && now - Date.parse(m.mergedAt) < 2 * 86_400_000)];
}

/** How long to wait before the next look: longer after failures, and until the refill when points run low. */
export function nextWait(o: { failures: number; remaining?: number; resetAt?: string; now?: number }): number {
  if (o.failures) return Math.min(EVERY_MS * 2 ** o.failures, MAX_WAIT_MS);
  if (o.remaining !== undefined && o.remaining < FLOOR && o.resetAt) return Math.min(Math.max(EVERY_MS, Date.parse(o.resetAt) - (o.now ?? Date.now())), 60 * 60_000);
  return EVERY_MS;
}

type Listener = (changed: string[]) => void;

/** Looks only while someone is listening, so a closed board costs nothing. The first look of each stretch is the baseline. */
export class Watcher {
  private listeners = new Set<Listener>();
  private running = false;

  constructor(
    private look: () => Promise<Pulse>,
    private onChange: (changed: string[], pulse: Pulse) => Promise<void>,
    private sleep: (ms: number) => Promise<unknown> = Bun.sleep,
  ) {}

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    if (!this.running) this.loop();
    return () => this.listeners.delete(fn);
  }

  private async loop() {
    this.running = true;
    let prev: PulsePR[] | null = null;
    let failures = 0;
    while (this.listeners.size) {
      let wait: number;
      try {
        const pulse = await this.look();
        failures = 0;
        const changed = prev ? changedPRs(prev, pulse.prs) : [];
        prev = pulse.prs;
        if (changed.length) {
          // The pages still hear about it when the refresh fails; they show the cache's error.
          await this.onChange(changed, pulse).catch((e) => console.error(`board watch refresh: ${(e as Error).message}`));
          for (const fn of this.listeners) fn(changed);
        }
        wait = nextWait({ failures, remaining: pulse.remaining, resetAt: pulse.resetAt });
      } catch (e) {
        failures++;
        wait = nextWait({ failures });
        console.error(`board watch: ${(e as Error).message}`);
      }
      await this.sleep(wait);
    }
    this.running = false;
  }
}
